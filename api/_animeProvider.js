// api/_animeProvider.js — seul point d'accès serveur au fournisseur de données anime (Tenrai v1,
// schéma compatible Jikan v4). Préfixe "_" : pas une fonction Vercel.
// Hôte fixe, routes et paramètres en liste blanche, délai/taille/reprises bornés.
// Cache, dédoublonnage et cadence sont en mémoire, propres à chaque instance. Un cache partagé
// facultatif (_sharedCache.js) peut éviter des appels ; il ne partage pas la cadence.

import { sharedGet, sharedSet, active as sharedActive } from './_sharedCache.js';
import { AVATAR_IDS } from './_avatar-data.js';

const BASE = 'https://api.tenrai.org/v1';

const TIMEOUT_MS = 4000;
const MAX_BYTES = 3 * 1024 * 1024;
const TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 300;
const MIN_GAP_MS = 300;        // < 4 req/s par instance
const MAX_QUEUE = 20;          // attente cumulée en file bornée à ~6 s
const MAX_PENDING = 30;
const MAX_PER_MIN = 110;       // sous les 120/min du fournisseur, par instance
const MAX_RETRY_WAIT_MS = 3000;

export class ProviderError extends Error {
  constructor(status, message, retryAfter) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/* ── Validation et normalisation du chemin ── */
const int = (max) => (v) => /^[1-9]\d{0,6}$/.test(v) && Number(v) <= max;
const oneOf = (...list) => (v) => list.includes(v);
const date = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v);

const PAGING = { page: int(1000), limit: int(25) };
const TYPE = oneOf('tv', 'movie', 'ova', 'ona', 'special');
const SFW = oneOf('true');

const ROUTES = [
  { re: /^\/anime$/, list: true, params: {
    ...PAGING, sfw: SFW, type: TYPE,
    q: (v) => v.length <= 100 && !/[\u0000-\u001f]/.test(v),
    genres: (v) => /^\d{1,3}(,\d{1,3}){0,4}$/.test(v),
    rating: oneOf('g', 'pg', 'pg13', 'r17'), // 'r' = R+, exclu
    status: oneOf('airing', 'complete', 'upcoming'),
    min_score: (v) => /^([1-9]|10)$/.test(v),
    order_by: oneOf('score', 'title', 'start_date', 'rank', 'members', 'popularity'),
    sort: oneOf('asc', 'desc'),
    start_date: date, end_date: date,
  } },
  { re: /^\/top\/anime$/, list: true, params: {
    ...PAGING, sfw: SFW, type: TYPE,
    filter: oneOf('airing', 'upcoming', 'bypopularity', 'favorite'),
    // acceptés pour les appels existants (fallback « Pour toi »)
    order_by: oneOf('score'), sort: oneOf('desc'),
  } },
  { re: /^\/seasons\/now$/, list: true, params: { ...PAGING, sfw: SFW } },
  { re: /^\/anime\/[1-9]\d{0,6}(\/(full|recommendations))?$/, sfw: true, params: {} },
  { re: /^\/anime\/[1-9]\d{0,6}\/characters$/, params: {} },
  // Images de personnages : seulement les avatars du catalogue (data/avatars.json → api/_avatar-data.js ; un identifiant libre
  // permettrait d'atteindre un personnage d'un titre exclu).
  { re: new RegExp('^/characters/(' + AVATAR_IDS.join('|') + ')/pictures$'), params: {} },
];

// Retourne { key, list } ou null. La clé est canonique (paramètres triés, sfw imposé sur les listes).
export function normalizePath(path) {
  if (typeof path !== 'string' || !path || path.length > 1000) return null;
  if (/\.\.|%2e|%2f|%5c|[\\#\s]/i.test(path.split('?')[0])) return null;
  const clean = '/' + path.replace(/^\/+/, '');
  const cut = clean.indexOf('?');
  const pathname = cut < 0 ? clean : clean.slice(0, cut);
  const route = ROUTES.find((r) => r.re.test(pathname));
  if (!route) return null;

  const out = new Map();
  for (const [name, value] of new URLSearchParams(cut < 0 ? '' : clean.slice(cut + 1))) {
    if (!Object.hasOwn(route.params, name)) return null;
    if (value === '') continue;
    if (out.has(name) || !route.params[name](value)) return null;
    out.set(name, value);
  }
  if (route.list || route.sfw) out.set('sfw', 'true');
  const query = new URLSearchParams([...out].sort(([a], [b]) => (a < b ? -1 : 1))).toString();
  return { key: query ? `${pathname}?${query}` : pathname, list: !!route.list };
}

/* ── Nettoyage des données externes avant affichage ── */
const URL_KEY = /(^url$|_url$)/;
const YT_ID = /^[A-Za-z0-9_-]{11}$/;

export function safeUrl(v) {
  if (typeof v !== 'string' || /[\s"'<>`\\]/.test(v)) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && !u.username && !u.password ? v : null;
  } catch { return null; }
}

// Neutralise < > " (l'interface insère certains champs en HTML), sans toucher aux apostrophes.
export function safeText(v) {
  return v.replace(/</g, '‹').replace(/>/g, '›')
    .replace(/(^|[\s(\[:])"/g, '$1“').replace(/"/g, '”');
}

export function sanitize(value, key = '', depth = 0) {
  if (depth > 12) return null;
  if (typeof value === 'string') return URL_KEY.test(key) ? safeUrl(value) : safeText(value);
  if (key === 'mal_id') return Number.isInteger(value) && value > 0 ? value : null;
  if (key === 'score' || key === 'scored') return typeof value === 'number' ? value : null;
  if (Array.isArray(value)) return value.map((v) => sanitize(v, key, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__') continue;
    out[k] = sanitize(v, k, depth + 1);
  }
  if (key === 'trailer') {
    const fromEmbed = /\/embed\/([A-Za-z0-9_-]{11})(?:[?&]|$)/.exec(out.embed_url || '')?.[1];
    out.youtube_id = YT_ID.test(out.youtube_id || '') ? out.youtube_id : fromEmbed || null;
  }
  return out;
}

// Filet local quand la classification est présente, en plus de sfw=true côté fournisseur.
// Les recommandations n'ont pas de classification : elles dépendent du filtre du fournisseur.
export function isExplicit(a) {
  if (/^(rx|r\+)/i.test(a?.rating || '')) return true;
  return [...(a?.genres || []), ...(a?.explicit_genres || [])]
    .some((g) => g?.name === 'Hentai' || g?.name === 'Erotica');
}

/* ── Réseau ── */
const cache = new Map();
const inFlight = new Map();
let queue = Promise.resolve();
let queued = 0;
let lastStart = 0;
let blockedUntil = 0;
let recent = [];               // départs de la dernière minute

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Espace les départs ; refuse au-delà d'une file bornée.
async function slot() {
  if (queued >= MAX_QUEUE) throw new ProviderError(429, 'busy', 2);
  const now = Date.now();
  recent = recent.filter((t) => now - t < 60000);
  if (recent.length >= MAX_PER_MIN) {
    throw new ProviderError(429, 'minute cap', Math.ceil((recent[0] + 60000 - now) / 1000));
  }
  recent.push(now);
  queued++;
  const turn = queue.then(async () => {
    const wait = Math.max(lastStart + MIN_GAP_MS, blockedUntil) - Date.now();
    if (wait > 0) await sleep(wait);
    lastStart = Date.now();
  });
  queue = turn.catch(() => {});
  try { await turn; } finally { queued--; }
}

function retryAfterSeconds(res) {
  const raw = res.headers?.get?.('retry-after');
  const n = Number(raw);
  if (raw && Number.isFinite(n)) return Math.min(Math.max(n, 1), 300);
  const at = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(at) ? Math.min(Math.max(Math.ceil((at - Date.now()) / 1000), 1), 300) : 2;
}

async function readJson(res) {
  if (Number(res.headers?.get?.('content-length')) > MAX_BYTES) throw new ProviderError(502, 'too large');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX_BYTES) throw new ProviderError(502, 'too large');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!data || typeof data !== 'object' || data.data === undefined) throw new ProviderError(502, 'bad shape');
  return data;
}

async function request(key) {
  for (let attempt = 0; ; attempt++) {
    if (blockedUntil - Date.now() > MAX_RETRY_WAIT_MS) {
      throw new ProviderError(429, 'rate limited', Math.ceil((blockedUntil - Date.now()) / 1000));
    }
    await slot();
    let res;
    try {
      res = await fetch(BASE + key, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
        headers: { Accept: 'application/json' },
      });
      if (res.ok) return await readJson(res);
    } catch (e) {
      if (e instanceof ProviderError) throw e;
      if (attempt >= 1) throw new ProviderError(502, 'network');
      await sleep(500);
      continue;
    }
    await res.body?.cancel?.().catch(() => {});
    if (res.status === 404) throw new ProviderError(404, 'not found');
    if (res.status === 429) {
      const seconds = retryAfterSeconds(res);
      blockedUntil = Date.now() + seconds * 1000;
      if (attempt >= 1 || seconds * 1000 > MAX_RETRY_WAIT_MS) throw new ProviderError(429, 'rate limited', seconds);
      continue;
    }
    if (res.status < 500 || attempt >= 1) throw new ProviderError(502, `status ${res.status}`);
    await sleep(500);
  }
}

// Personnages et recommandations n'ont pas de classification : le titre parent est vérifié
// d'abord. Titre exclu, introuvable ou vérification impossible : rien n'est servi.
// Personnages : refusés aussi tant que le titre n'a pas de classification (fiche, elle, accessible).
const CHILD = /^\/anime\/(\d+)\/(characters|recommendations)(\?|$)/;

async function checkParent(id, options, needsRating) {
  const parent = await providerGet(`/anime/${id}/full`, options);
  if (parent?.data?.mal_id !== Number(id)) throw new ProviderError(502, 'unverified');
  // Personnages et illustrations : seulement si la classification du titre est connue
  if (needsRating && !(typeof parent.data.rating === 'string' && parent.data.rating.trim())) {
    throw new ProviderError(404, 'unclassified');
  }
  return parent;
}

// Réponses tirées d'une copie ancienne parce que le fournisseur a échoué : à ne pas mettre en cache
const staleData = new WeakSet();
export const isStale = (data) => staleData.has(data);
const markStale = (data) => { const copy = { ...data }; staleData.add(copy); return copy; };

// Nettoyage et filtre, appliqués aussi à ce qui revient du cache partagé
function clean(raw, list) {
  const data = sanitize(raw);
  if (list && Array.isArray(data.data)) data.data = data.data.filter((a) => !isExplicit(a));
  else if (isExplicit(data.data)) return null;
  return data;
}

function remember(key, data, ts) {
  cache.delete(key);
  cache.set(key, { data, ts });
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return data;
}

const FICHE = /^\/anime\/(\d+)(\/full)?\?/;
// Seules les données d'un titre précis peuvent servir de secours : une liste ou des
// recommandations anciennes pourraient contenir un titre reclassé depuis.
const BACKUP = /^\/anime\/\d+((\/full)?\?|\/characters$)/;

function valid(value, key, list) {
  if (value === null) return true;
  const data = value?.data;
  if (list) return Array.isArray(data);
  const fiche = FICHE.exec(key);
  if (fiche) return data?.mal_id === Number(fiche[1]);
  return !!data && typeof data === 'object';
}

// Titre exclu ou retiré : remplacer toutes les copies partagées de ce titre
async function forget(id) {
  if (!sharedActive()) return;
  const keys = [`/anime/${id}?sfw=true`, `/anime/${id}/full?sfw=true`, `/anime/${id}/characters`, `/anime/${id}/recommendations?sfw=true`];
  for (const k of keys) remember(k, null, Date.now());
  await Promise.all(keys.map((k) => sharedSet(k, null)));
}

// Cache partagé facultatif, puis fournisseur
async function load(key, list) {
  let shared = await sharedGet(key);
  if (shared && !valid(shared.value, key, list)) shared = null;
  const copy = shared && (shared.value === null ? null : clean(shared.value, list));
  if (shared && Date.now() - shared.ts < TTL_MS) return remember(key, copy, shared.ts);
  try {
    const data = clean(await request(key), list);
    const fiche = FICHE.exec(key);
    if (data === null && fiche) await forget(fiche[1]);
    else await sharedSet(key, data);
    return remember(key, data, Date.now());
  } catch (e) {
    const fiche = FICHE.exec(key);
    if (e.status === 404 && fiche) await forget(fiche[1]);
    if (copy && BACKUP.test(key) && (e.status === 429 || e.status === 502)) e.stale = copy;
    throw e;
  }
}

// stale : accepter une copie ancienne (6 h au plus) si le fournisseur répond 429 ou en erreur
export async function providerGet(path, options = {}) {
  const route = normalizePath(path);
  if (!route) throw new ProviderError(400, 'invalid path');
  const { key, list } = route;
  const child = CHILD.exec(key);
  if (!child) return read(key, list, options);
  const parent = await checkParent(child[1], options, child[2] === 'characters');
  const data = await read(key, list, options);
  return isStale(parent) && !isStale(data) ? markStale(data) : data;
}

async function read(key, list, options) {
  // Un contenu exclu est mémorisé (data null) pour ne pas rappeler le fournisseur.
  const guard = (data) => {
    if (data === null) throw new ProviderError(404, 'excluded');
    return data;
  };

  const hit = cache.get(key);
  if (hit && Date.now() - hit.ts < TTL_MS) return guard(hit.data);
  const fallback = (e) => {
    if (options.stale && e.stale) return markStale(e.stale);
    throw e;
  };
  if (inFlight.has(key)) return inFlight.get(key).then(guard, fallback);
  if (inFlight.size >= MAX_PENDING) throw new ProviderError(429, 'busy', 2);

  const task = load(key, list).finally(() => inFlight.delete(key));

  inFlight.set(key, task);
  return task.then(guard, fallback);
}
