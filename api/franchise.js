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

export default async function handler(req, res) {
  if (applyCors(req, res, 'GET')) return;

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const raw = req.query?.id;
  if (typeof raw !== 'string' || !/^[1-9]\d{0,6}$/.test(raw)) return res.status(400).json({ error: 'id invalide' });
  const id = Number(raw);

  if (!requireService(res, 'data')) return;
  db = getFirestore();

  try {
    const snap = await db.collection('franchise_cache').doc(String(id)).get();
    if (snap.exists) {
      const { franchise, cachedAt } = snap.data();
      if (Date.now() - cachedAt.toMillis() < CACHE_TTL) {
        res.setHeader('X-Cache', 'HIT');
        if (isExplicit(franchise.main)) return res.status(404).json({ error: 'not found' });
        return res.status(200).json(filterFranchise(franchise));
      }
    }
  } catch (e) { console.warn('Cache read:', e.message); }

  try {
    const { franchise, partial } = await buildFranchise(id);
    try {
      if (!partial)
      await db.collection('franchise_cache').doc(String(id)).set({
        franchise, cachedAt: new Date(), animeId: id,
      });
    } catch (e) { console.warn('Cache write:', e.message); }
    res.setHeader('X-Cache', 'MISS');
    return res.status(200).json(franchise);
  } catch (e) {
    console.error('Build error:', e.message);
    if (e.status === 404) return res.status(404).json({ error: 'not found' });
    return res.status(502).json({ error: 'upstream error' });
  }
}
