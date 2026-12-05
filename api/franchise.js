/**
 * api/franchise.js — Vercel Serverless Function (ESM)
 */

import { requireService } from './_env.js';
import { getFirestore } from 'firebase-admin/firestore';
import { applyCors } from './_http.js';
import { providerGet, sanitize, isExplicit } from './_animeProvider.js';


let db; // initialisé après validation de l'environnement
const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;

const TYPE_MAP          = { TV:'seasons', Movie:'movies', OVA:'ova', Special:'special', ONA:'seasons' };
const MAIN_RELATIONS    = new Set(['prequel','sequel','side_story','alternative_version','full_story','summary','other']);
const SPINOFF_RELATIONS = new Set(['spin_off','character']);
const MAX_PER_CAT = 8, MAX_SPINOFFS = 5;
const BUDGET_MS = 7000; // au-delà : résultat partiel plutôt que dépasser la durée de la fonction

// Applique le filtre aussi aux franchises mises en cache avant ce filtre.
function filterFranchise(f) {
  const out = sanitize(f);
  for (const k of ['seasons','movies','ova','special','spinOff']) out[k] = (out[k] || []).filter(a => !isExplicit(a));
  return out;
}

const byYear = (a, b) => {
  const ya = a.aired?.from ? new Date(a.aired.from).getFullYear() : 9999;
  const yb = b.aired?.from ? new Date(b.aired.from).getFullYear() : 9999;
  return ya - yb;
};

function dedupe(arr) {
  const seen = new Set();
  return arr.filter(a => { if (seen.has(a.mal_id)) return false; seen.add(a.mal_id); return true; });
}

async function buildFranchise(rootId) {
  const result   = { main: null, seasons: [], movies: [], ova: [], special: [], spinOff: [] };
  const started  = Date.now();
  let partial    = false; // échec temporaire : ne pas mettre en cache 7 jours
  const visited  = new Set([rootId]);
  const toFetch  = [rootId];
  const spinoffs = new Set();

  const rootData = await providerGet(`/anime/${rootId}/full`);
  const root     = rootData.data;
  if (!root) return { franchise: result, partial: true };

  for (const rel of root.relations || []) {
    const relKey = rel.relation.toLowerCase().replace(/ /g, '_');
    for (const entry of rel.entry || []) {
      if (entry.type !== 'anime' || visited.has(entry.mal_id)) continue;
      visited.add(entry.mal_id);
      if (SPINOFF_RELATIONS.has(relKey)) spinoffs.add(entry.mal_id);
      else toFetch.push(entry.mal_id);
    }
  }

  const allAnimes = [root];
  for (const mid of toFetch.slice(1, MAX_PER_CAT * 3 + 1)) {
    if (Date.now() - started > BUDGET_MS) { partial = true; break; }
    try {
      const d = await providerGet(`/anime/${mid}/full`);
      if (d.data) {
        allAnimes.push(d.data);
        for (const rel of d.data.relations || []) {
          const relKey = rel.relation.toLowerCase().replace(/ /g, '_');
          for (const entry of rel.entry || []) {
            if (entry.type !== 'anime' || visited.has(entry.mal_id)) continue;
            visited.add(entry.mal_id);
            if (['prequel','sequel'].includes(relKey)) toFetch.push(entry.mal_id);
          }
        }
      }
    } catch (e) { if (e.status !== 404) partial = true; }
  }

  allAnimes.sort(byYear);
  result.main = allAnimes.find(a => a.type === 'TV') || allAnimes[0];

  for (const anime of allAnimes) {
    if (anime.mal_id === result.main.mal_id) continue;
    result[TYPE_MAP[anime.type] || 'seasons'].push(anime);
  }

  for (const sid of [...spinoffs].slice(0, MAX_SPINOFFS)) {
    if (Date.now() - started > BUDGET_MS) { partial = true; break; }
    try { const d = await providerGet(`/anime/${sid}/full`); if (d.data) result.spinOff.push(d.data); } catch (e) { if (e.status !== 404) partial = true; }
  }

  result.seasons = dedupe(result.seasons).sort(byYear).slice(0, MAX_PER_CAT);
  result.movies  = dedupe(result.movies).sort(byYear).slice(0, MAX_PER_CAT);
  result.ova     = dedupe(result.ova).sort(byYear).slice(0, MAX_PER_CAT);
  result.special = dedupe(result.special).sort(byYear).slice(0, MAX_PER_CAT);
  result.spinOff = dedupe(result.spinOff).sort(byYear).slice(0, MAX_SPINOFFS);

  return { franchise: result, partial };
}

// Mémoire par instance (en plus du cache Firestore) et regroupement des demandes simultanées.
const MEMORY_TTL = 60 * 60 * 1000;
const MEMORY_MAX = 200;
const memory = new Map();
const pending = new Map();
// Résultat complet seulement : public et identique pour tous les visiteurs
const CDN_CACHE = 'public, max-age=0, s-maxage=3600, stale-while-revalidate=3600';

function remember(id, franchise) {
  memory.delete(id);
  memory.set(id, { franchise, ts: Date.now() });
  if (memory.size > MEMORY_MAX) memory.delete(memory.keys().next().value);
}

function send(res, franchise, source) {
  res.setHeader('X-Cache', source);
  if (isExplicit(franchise.main)) return res.status(404).json({ error: 'not found' });
  res.setHeader('Cache-Control', CDN_CACHE);
  return res.status(200).json(filterFranchise(franchise));
}

// Cache Firestore (7 jours), sinon construction auprès du fournisseur
async function lookup(id) {
  try {
    const snap = await db.collection('franchise_cache').doc(String(id)).get();
    if (snap.exists) {
      const { franchise, cachedAt } = snap.data();
      if (Date.now() - cachedAt.toMillis() < CACHE_TTL) return { franchise, source: 'HIT' };
    }
  } catch (e) { console.warn('Cache read:', e.message); }

  const { franchise, partial } = await buildFranchise(id);
  try {
    if (!partial)
    await db.collection('franchise_cache').doc(String(id)).set({
      franchise, cachedAt: new Date(), animeId: id,
    });
  } catch (e) { console.warn('Cache write:', e.message); }
  return { franchise, partial, source: 'MISS' };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (applyCors(req, res, 'GET')) return;

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const raw = req.query?.id;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,6}$/.test(raw)) return res.status(400).json({ error: 'id invalide' });
  const id = Number(raw);

  if (!requireService(res, 'data')) return;
  db = getFirestore();

  const hit = memory.get(id);
  if (hit && Date.now() - hit.ts < MEMORY_TTL) return send(res, hit.franchise, 'MEMORY');

  try {
    let task = pending.get(id);
    if (!task) {
      task = lookup(id).finally(() => pending.delete(id));
      pending.set(id, task);
    }
    const { franchise, partial, source } = await task;
    if (partial) {   // résultat incomplet : jamais mis en cache
      res.setHeader('X-Cache', source);
      return res.status(200).json(franchise);
    }
    remember(id, franchise);
    return send(res, franchise, source);
  } catch (e) {
    console.error('Build error:', e.message);
    if (e.status === 404) return res.status(404).json({ error: 'not found' });
    return res.status(502).json({ error: 'upstream error' });
  }
}
