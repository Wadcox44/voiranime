// api/_audience.js — mesure d'audience AGRÉGÉE, sans donnée personnelle. Préfixe "_" : pas une fonction Vercel.
// Appelé depuis api/admin.js (action publique « hit ») : aucune fonction supplémentaire (limite Vercel Hobby).
//
// Principes (RGPD / exemption de mesure d'audience) :
//  - aucun identifiant de visiteur, aucune adresse IP, aucun user-agent, aucun cookie n'est stocké ;
//  - seuls des COMPTEURS sont incrémentés dans stats_daily/{AAAA-MM-JJ}_{0..2} (3 fragments contre la contention) ;
//  - le navigateur indique seulement s'il s'agit de sa première visite du jour / de la semaine / du mois (drapeaux) ;
//  - 1 écriture par événement + 1 lecture et 1 écriture par lot de 50 (réservation atomique du plafond) ; configuration mémorisée 5 min par instance ;
//  - limite par IP en mémoire (l'IP n'est jamais conservée au-delà de la minute, ni écrite) ; échec = silence, jamais d'erreur visible.
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const SHARDS = 3;
// Plafond quotidien d'événements (M28) : Firestore Spark limite les écritures à 20 000 par jour pour TOUT le site ;
// un envoi anonyme ne doit jamais pouvoir les épuiser. Modifiable via config/analytics { dailyCap }.
// Plafond STRICT des ÉCRITURES D'ÉVÉNEMENTS : chaque fragment du jour a sa part (cap / 3). Une instance RÉSERVE un lot borné
// (LOT événements) par transaction atomique sur le compteur _n du fragment, puis le consomme en mémoire : la somme des lots
// réservés ne dépasse jamais la part (un lot non consommé est perdu : le plafond ne peut qu'être sous-utilisé, jamais dépassé).
// Lectures : 1 par lot (et non par événement) ; un fragment complet est mémorisé « plein » en mémoire jusqu'au prochain
// rafraîchissement de la configuration : les événements refusés ne lisent plus Firestore. Les lectures ne sont PAS plafonnées
// globalement (voir 27-securite-claude.md) : limites résiduelles documentées.
const DEFAULT_DAILY_CAP = 8000;
const LOT = 50;
const CONFIG_TTL_MS = 300000, CONFIG_ERROR_TTL_MS = 60000;
const PAGES = new Set(['index', 'catalogue', 'anime', 'news', 'favorites', 'history', 'ratings', 'profile', 'soutenir', 'contact', 'engagement', 'visited', 'watching', 'duel']);
const SOURCES = new Set(['pinet', 'pibrowser', 'web']);
const PLATFORMS = new Set(['crunchyroll', 'netflix', 'adn']);
const TYPES = new Set(['visit', 'end', 'view', 'search', 'fav', 'click', 'login']);
const MAX_BODY_KEYS = 14;
const PER_IP_PER_MIN = 40;
const GLOBAL_PER_MIN = 600;           // plafond d'écritures par instance et par minute (protège le quota gratuit)
const hits = new Map();
let globalWin = { start: 0, n: 0 };
let flag = { at: 0, ttl: 0, enabled: false, cap: DEFAULT_DAILY_CAP };
let flagPending = null;                 // un seul rafraîchissement de configuration à la fois par instance
const lots = new Map();                 // `${jour}_${fragment}` -> { remaining } (réservation en cours)
const full = new Map();                 // `${jour}_${fragment}` -> true (part épuisée, valable jusqu'au prochain rafraîchissement)
const failUntil = new Map();            // `${jour}_${fragment}` -> instant de réessai après un ÉCHEC de réservation (≠ part pleine)
const FAIL_RETRY_MS = 30000;
let gen = 0;                             // génération de configuration : une réservation lancée avant un changement ne crédite plus rien
const reserving = new Map();            // `${jour}_${fragment}` -> promesse de réservation en cours

const day = (d = new Date(Date.now())) => d.toISOString().slice(0, 10);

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

// Ouverture : FERMÉE partout (production comme développement) tant que config/analytics { enabled: true } n'existe pas.
// Erreur de lecture = FERMÉ (réessai au bout de 60 s, jamais de valeur périmée reconduite). Rafraîchissements non concurrents.
// Un changement de plafond ou de fermeture invalide les réservations et les fragments « pleins » de cette instance.
async function settings(db) {
  const now = Date.now();
  if (now - flag.at < flag.ttl) return flag;
  if (flagPending) return flagPending;
  flagPending = (async () => {
    let next;
    try {
      const d = await db.collection('config').doc('analytics').get();
      const c = d.exists ? d.data() : {};
      const cap = Number.isInteger(c.dailyCap) && c.dailyCap >= 0 && c.dailyCap <= 15000 ? c.dailyCap : DEFAULT_DAILY_CAP;
      next = { at: Date.now(), ttl: CONFIG_TTL_MS, enabled: c.enabled === true, cap };
    } catch { next = { at: Date.now(), ttl: CONFIG_ERROR_TTL_MS, enabled: false, cap: flag.cap }; }
    if (!next.enabled || next.cap !== flag.cap) { lots.clear(); gen++; }
    full.clear(); failUntil.clear();                                           // la part ou le plafond a pu changer
    flag = next;
    return flag;
  })().finally(() => { flagPending = null; });
  return flagPending;
}

// Réserve un lot sur le fragment (transaction atomique : lire _n, écrire _n + lot) ; renvoie le lot accordé, 0 = plafond atteint, -1 = ÉCHEC (panne/contention : on réessaiera, ce n'est pas « plein »)
async function reserveLot(db, key, ref, share) {
  try {
    return await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const n = snap.exists && Number.isFinite(snap.data()._n) ? snap.data()._n : 0;
      const grant = Math.min(LOT, share - n);
      if (grant <= 0) return 0;
      tx.set(ref, { _n: FieldValue.increment(grant) }, { merge: true });
      return grant;
    }, { maxAttempts: 2 });
  } catch { return -1; }
}

// Une unité du plafond pour cet événement ? Lot local d'abord ; sinon un seul appel de réservation par fragment à la fois
// (la réservation crédite le lot UNE fois ; les requêtes simultanées l'attendent puis se servent dans le lot)
async function takeUnit(db, d, shard, share) {
  const key = `${d}_${shard}`;
  const g1 = gen;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (g1 !== gen) return false;                                     // configuration changée (fermeture, plafond) pendant l'attente : on n'écrit pas
    if (share <= 0 || full.get(key)) return false;
    if ((failUntil.get(key) || 0) > Date.now()) return false;          // échec récent : refus silencieux (fail-closed) sans nouvelle lecture
    const lot = lots.get(key);
    if (lot && lot.remaining > 0) { lot.remaining -= 1; return true; }
    let p = reserving.get(key);
    if (!p) {
      const g0 = gen;
      p = reserveLot(db, key, db.collection('stats_daily').doc(key), share).then((grant) => {
        if (g0 !== gen) return;                                     // configuration changée entre-temps : unités perdues (conservateur), jamais re-créditées
        if (grant > 0) { for (const k of [...lots.keys()]) if (!k.startsWith(d)) lots.delete(k); for (const k of [...full.keys()]) if (!k.startsWith(d)) full.delete(k);
          lots.set(key, { remaining: (lots.get(key)?.remaining || 0) + grant }); }
        else if (grant === 0) full.set(key, true);
        else failUntil.set(key, Date.now() + FAIL_RETRY_MS);
      }).finally(() => reserving.delete(key));
      reserving.set(key, p);
    }
    await p;
  }
  return false;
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
    if (!cfg.enabled) return res.status(204).end();
    const shard = Math.floor(Math.random() * SHARDS), d = day();
    if (!(await takeUnit(db, d, shard, Math.floor(cfg.cap / SHARDS)))) return res.status(204).end();
    await db.collection('stats_daily').doc(`${d}_${shard}`).set(nest(inc), { merge: true });
  } catch (e) {
    console.error('[audience]', e?.code || 'error');   // jamais de détail ni de contenu de l'événement
    return res.status(204).end();                         // la mesure ne doit jamais gêner la navigation
  }
  return res.status(204).end();
}

// Test uniquement : clés mémorisées par cette instance (aucune donnée, aucun secret) — vérifie la purge des anciennes dates
export function __state() { return { keys: [...lots.keys(), ...full.keys(), ...failUntil.keys()] }; }
