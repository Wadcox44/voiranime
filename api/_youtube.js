/**
 * ARCHIVÉ (désactivé du déploiement, décembre 2026) : le préfixe "_" fait que Vercel n'en fait plus une fonction.
 * Aucun code du site ne l'appelle ; les bandes-annonces utilisent trailer.youtube_id du fournisseur.
 * Pour le réactiver : le renommer en api/youtube.js (attention à la limite de 12 fonctions).
 *
 * /api/youtube.js — Proxy YouTube Data API v3
 * 
 * Cache la clé YouTube côté serveur.
 * Le frontend appelle /api/youtube?q=titre+anime+trailer
 * au lieu d'appeler Google directement.
 * 
 * Variables d'environnement requises :
 *   YOUTUBE_API_KEY — clé YouTube Data API v3
 */

import { applyCors } from './_http.js';

const YT_SEARCH = 'https://www.googleapis.com/youtube/v3/search';

// Chaque recherche coûte du quota : deux essais au maximum
const SUFFIXES = ['official trailer', 'trailer'];
const MAX_TITLE = 150;
const TIMEOUT_MS = 5000;
const CACHE = new Map();           // par instance
const CACHE_TTL = 60 * 60 * 1000;
const MAX_ENTRIES = 500;
const MAX_SEARCHES_PER_HOUR = 60;  // par instance, indicatif (pas un quota global)
let windowStart = 0, searches = 0;

function fail(res, status, error) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json({ error });
}

function reply(res, status, body) {
  res.setHeader('Cache-Control', 's-maxage=3600, stale-while-revalidate=86400');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (applyCors(req, res, 'GET')) return;
  if (req.method !== 'GET') return fail(res, 405, 'Method not allowed');

  const apiKey = process.env.YOUTUBE_API_KEY;
  if (!apiKey) return fail(res, 503, 'YouTube unavailable');

  const title = typeof req.query?.title === 'string' ? req.query.title.trim().replace(/\s+/g, ' ') : '';
  if (!title) return fail(res, 400, 'Missing title parameter');
  if (title.length > MAX_TITLE) return fail(res, 400, 'Title too long');

  const key = title.toLowerCase();
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.ts < CACHE_TTL) return reply(res, hit.status, hit.body);

  let status = 404, body = { error: 'No video found' };
  for (const suffix of SUFFIXES) {
    if (Date.now() - windowStart > CACHE_TTL) { windowStart = Date.now(); searches = 0; }
    if (++searches > MAX_SEARCHES_PER_HOUR) return fail(res, 429, 'YouTube quota exceeded');
    try {
      const q   = encodeURIComponent(`${title} anime ${suffix}`);
      const url = `${YT_SEARCH}?part=snippet&q=${q}&type=video&maxResults=1&key=${apiKey}`;
      const ytRes = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (ytRes.status === 403 || ytRes.status === 429) return fail(res, 429, 'YouTube quota exceeded');
      if (!ytRes.ok) return fail(res, 502, 'YouTube unavailable');
      const video = (await ytRes.json()).items?.[0];
      if (video?.id?.videoId) {
        status = 200;
        body = { videoId: video.id.videoId, title: video.snippet?.title, suffix };
        break;
      }
    } catch {
      // Ne pas journaliser l'erreur brute : l'URL contient la clé
      console.error('[youtube] requête amont impossible');
      return fail(res, 502, 'YouTube unavailable');
    }
  }

  if (CACHE.size >= MAX_ENTRIES) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, { ts: Date.now(), status, body });
  return reply(res, status, body);
}
