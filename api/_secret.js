// api/_secret.js — comparaison d'un secret serveur reçu en en-tête. Préfixe "_" : pas une fonction Vercel.
// Secret absent côté serveur = refus. Jamais de secret en query string ou dans le corps.

import { createHash, timingSafeEqual } from 'node:crypto';

const digest = (v) => createHash('sha256').update(v).digest();

export function bearerMatches(req, secret) {
  const header = req.headers?.authorization;
  if (!secret || typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}
