// api/_audience.js — mesure d'audience AGRÉGÉE, sans donnée personnelle. Préfixe "_" : pas une fonction Vercel.
// Appelé depuis api/admin.js (action publique « hit ») : aucune fonction supplémentaire (limite Vercel Hobby).
//
// Principes (RGPD / exemption de mesure d'audience) :
//  - aucun identifiant de visiteur, aucune adresse IP, aucun user-agent, aucun cookie n'est stocké ;
//  - seuls des COMPTEURS sont incrémentés dans stats_daily/{AAAA-MM-JJ}_{0..2} (3 fragments contre la contention) ;
//  - le navigateur indique seulement s'il s'agit de sa première visite du jour / de la semaine / du mois (drapeaux) ;
//  - aucune lecture Firestore par requête (sauf l'interrupteur config/analytics, mémorisé 5 min par instance) : 1 écriture par événement ;
//  - limite par IP en mémoire (l'IP n'est jamais conservée au-delà de la minute, ni écrite) ; échec = silence, jamais d'erreur visible.
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { envName } from './_env.js';

const SHARDS = 3;
// Plafond quotidien d'événements (M28) : Firestore Spark limite les écritures à 20 000 par jour pour TOUT le site ;
// un envoi anonyme ne doit jamais pouvoir les épuiser. Modifiable via config/analytics { dailyCap }.
const DEFAULT_DAILY_CAP = 8000;
const USAGE_TTL_MS = 60000;
const PAGES = new Set(['index', 'catalogue', 'anime', 'news', 'favorites', 'history', 'ratings', 'profile', 'soutenir', 'contact', 'engagement', 'visited', 'watching', 'duel']);
const SOURCES = new Set(['pinet', 'pibrowser', 'web']);
const PLATFORMS = new Set(['crunchyroll', 'netflix', 'adn']);
const TYPES = new Set(['visit', 'end', 'view', 'search', 'fav', 'click', 'login']);
const MAX_BODY_KEYS = 14;
const PER_IP_PER_MIN = 40;
const GLOBAL_PER_MIN = 600;           // plafond d'écritures par instance et par minute (protège le quota gratuit)
const hits = new Map();
let globalWin = { start: 0, n: 0 };
let flag = { at: 0, enabled: false, cap: DEFAULT_DAILY_CAP };
let usage = { day: '', at: 0, total: 0 };

const day = (d = new Date()) => d.toISOString().slice(0, 10);

function limited(req) {
  const now = Date.now();
  if (now - globalWin.start >= 60000) globalWin = { start: now, n: 0 };
  if (++globalWin.n > GLOBAL_PER_MIN) return true;
  const ip = String(req.headers?.['x-real-ip'] || req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  if (!ip) return false;
  let h = hits.get(ip);
  if (!h || now - h.start >= 60000) { if (hits.size >= 2000) hits.clear(); hits.set(ip, h = { start: now, n: 0 }); }
  return ++h.n > PER_IP_PER_MIN;
}

// Terme de recherche : minuscules, lettres/chiffres/espaces, 2 à 30 caractères, sans motif de donnée personnelle
export function cleanTerm(v) {
  if (typeof v !== 'string') return null;
  let s = v.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
  if (/@|https?:|www\./.test(s) || /\d{5,}/.test(s)) return null;      // e-mail, lien, long numéro
  s = s.replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30).trim();
  return s.length >= 2 ? s.replace(/ /g, '_') : null;
}

// Valide et convertit un événement en incréments ; null = refusé
export function buildIncrements(b) {
  if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length > MAX_BODY_KEYS) return null;
  if (!TYPES.has(b.t)) return null;
  const inc = {};
  const add = (path, n = 1) => { inc[path] = (inc[path] || 0) + n; };
  const src = SOURCES.has(b.src) ? b.src : 'web';
  const page = PAGES.has(b.page) ? b.page : null;
  const bool = (x) => x === true;

  if (b.t === 'visit') {
    add('visits'); add(`src.${src}`);
    if (page) add(`landing.${page}`);
    if (bool(b.nd)) { add('dau'); add(`dau_src.${src}`); if (bool(b.ret)) add('dau_ret'); else add('dau_new'); }
    if (bool(b.nw)) add('wau');
    if (bool(b.nm)) add('mau');
  } else if (b.t === 'end') {
    const dur = Number.isInteger(b.dur) ? Math.min(Math.max(b.dur, 0), 3600) : 0;
    const pv = Number.isInteger(b.pv) ? Math.min(Math.max(b.pv, 0), 100) : 0;
    if (!dur && !pv) return null;
    add('dur_sum', dur); add('pv', pv); add('sessions_ended');
    if (dur >= 10) add('dur_ge10'); if (dur >= 60) add('dur_ge60'); if (dur >= 300) add('dur_ge300');
    if (pv <= 1) add('bounce');
  } else if (b.t === 'view') {
    if (!/^\d{1,7}$/.test(String(b.id ?? ''))) return null;
    add(`av.${b.id}`);
  } else if (b.t === 'search') {
    const term = cleanTerm(b.q); if (!term) return null;
    add(`sq.${term}`); add('searches');
  } else if (b.t === 'fav') {
    if (!/^\d{1,7}$/.test(String(b.id ?? ''))) return null;
    add(`fv.${b.id}`, b.on === true ? 1 : -1);
  } else if (b.t === 'click') {
    if (!PLATFORMS.has(b.p)) return null;
    add(`cl.${b.p}`);
  } else if (b.t === 'login') {
    add('login'); if (bool(b.nd)) add('dau_login');
  }
  return inc;
}

// Les champs « a.b » deviennent des objets imbriqués fusionnés (set merge) : le chemin reste sûr même pour des clés libres déjà nettoyées
function nest(inc) {
  const out = {};
  for (const [path, n] of Object.entries(inc)) {
    const parts = path.split('.'); let o = out;
    parts.forEach((p, i) => { if (i === parts.length - 1) o[p] = FieldValue.increment(n); else o = (o[p] = o[p] || {}); });
  }
  return out;
}

// Ouverture : production = FERMÉE tant que config/analytics { enabled: true } n'existe pas (collecte activée par le propriétaire) ;
// développement = ouverte sauf { enabled: false }. Illisible = valeur précédente (fermée au démarrage en production).
async function settings(db) {
  const now = Date.now();
  if (now - flag.at < 300000) return flag;
  const prod = envName() === 'production';
  flag = { ...flag, at: now, enabled: flag.at ? flag.enabled : !prod };
  try {
    const d = await db.collection('config').doc('analytics').get();
    const c = d.exists ? d.data() : {};
    const cap = Number.isInteger(c.dailyCap) && c.dailyCap >= 0 && c.dailyCap <= 15000 ? c.dailyCap : DEFAULT_DAILY_CAP;
    flag = { at: now, enabled: prod ? c.enabled === true : c.enabled !== false, cap };
  } catch { /* conserve la valeur */ }
  return flag;
}

// Total du jour (compteur _n des 3 fragments), relu au plus une fois par minute et par instance
async function underCap(db, cap) {
  const now = Date.now(), d = day();
  if (usage.day !== d || now - usage.at >= USAGE_TTL_MS) {
    try {
      const snaps = await db.getAll(...Array.from({ length: SHARDS }, (_, i) => db.collection('stats_daily').doc(`${d}_${i}`)));
      usage = { day: d, at: now, total: snaps.reduce((t, x) => t + (x.exists && Number.isFinite(x.data()._n) ? x.data()._n : 0), 0) };
    } catch { usage = { day: d, at: now, total: usage.day === d ? usage.total : cap }; }   // illisible : on ne dépasse jamais le plafond connu
  }
  return usage.total < cap;
}

export async function recordHit(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Forbidden' });
  if (limited(req)) { res.setHeader('Retry-After', '60'); return res.status(429).json({ error: 'Too many requests' }); }
  const { action, ...body } = req.body || {};
  const inc = buildIncrements(body);
  if (!inc) return res.status(400).json({ error: 'Invalid event' });
  try {
    const db = getFirestore();
    const cfg = await settings(db);
    if (!cfg.enabled || !(await underCap(db, cfg.cap))) return res.status(204).end();
    const shard = Math.floor(Math.random() * SHARDS);
    usage.total += 1;
    await db.collection('stats_daily').doc(`${day()}_${shard}`).set({ ...nest(inc), _n: FieldValue.increment(1) }, { merge: true });
  } catch (e) {
    console.error('[audience]', e?.code || 'error');   // jamais de détail ni de contenu de l'événement
    return res.status(204).end();                         // la mesure ne doit jamais gêner la navigation
  }
  return res.status(204).end();
}
