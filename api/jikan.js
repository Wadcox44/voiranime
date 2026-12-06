// api/jikan.js — route interne de compatibilité (nom conservé) vers le fournisseur de données anime.
// Usage : /api/jikan?path=<chemin encodé>, ex. encodeURIComponent('/anime/1/full')
// Données publiques uniquement : aucune donnée utilisateur n'est lue ni mise en cache.

import { applyCors } from './_http.js';
import { providerGet, normalizePath, ProviderError, isStale } from './_animeProvider.js';

// Garde anti-abus en mémoire (par instance, non persistée) : la route ne sert que VoirAnime.
const hits = new Map();
const PER_IP_PER_MIN = 90;

function tooMany(req) {
  const ip = String(req.headers?.['x-real-ip'] || req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  if (!ip) return false;
  const now = Date.now();
  let h = hits.get(ip);
  if (!h || now - h.start >= 60000) {
    if (hits.size >= 1000) hits.clear();
    hits.set(ip, h = { start: now, n: 0 });
  }
  return ++h.n > PER_IP_PER_MIN;
}

// Fraîcheur au CDN selon la route (données publiques, non personnalisées). La clé est l'URL
// complète, donc chaque filtre et chaque page ont leur entrée. Les erreurs restent en no-store.
function cdnSeconds(key) {
  const [path, query = ''] = key.split('?');
  if (path === '/anime') return 600;                                   // recherches et filtres
  if (path === '/seasons/now' || query.includes('filter=airing')) return 1800;
  return 3600;                                                         // classements, fiches
}

export default async function handler(req, res) {
  if (applyCors(req, res, 'GET')) return;
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  res.setHeader('Cache-Control', 'no-store');
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return res.status(403).json({ error: 'Forbidden' });
  if (tooMany(req)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Too many requests' });
  }
  const path = req.query.path; // borné et validé par normalizePath
  if (typeof path !== 'string' || !path) return res.status(400).json({ error: 'Missing path' });
  const route = normalizePath(path);
  if (!route) return res.status(400).json({ error: 'Invalid path' });

  try {
    const data = await providerGet(path, { stale: true });
    // Personnages : jamais au CDN, le classement du titre est revérifié à chaque demande
    if (!isStale(data) && !/\/characters(\?|$)/.test(route.key)) res.setHeader('Cache-Control', `public, max-age=0, s-maxage=${cdnSeconds(route.key)}, stale-while-revalidate=3600`);
    return res.json(data);
  } catch (e) {
    const status = e instanceof ProviderError ? e.status : 502;
    console.error('[anime-provider]', status, e.message);
    if (status === 429) res.setHeader('Retry-After', String(e.retryAfter || 2));
    // Messages distincts mais sans détail interne (un contenu exclu ou non classé reste un simple 404)
    if (status === 404) return res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
    if (status === 429) return res.status(429).json({ error: 'Too many requests', code: 'RATE_LIMITED' });
    return res.status(502).json({ error: 'Upstream error', code: 'UPSTREAM' });
  }
}
