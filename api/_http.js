// api/_http.js — CORS limité à l'origine exacte de l'application. Préfixe "_" : pas une fonction Vercel.
// Les requêtes de même origine (avec ou sans en-tête Origin) ne dépendent pas de ces en-têtes.
// CORS n'est PAS une authentification.

import { appOrigin } from './_env.js';

// Retourne true si la requête est terminée (preflight)
export function applyCors(req, res, methods = 'GET') {
  const origin = req.headers?.origin;
  const allowed = !!origin && origin === appOrigin();
  res.setHeader('Vary', 'Origin');
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', `${methods}, OPTIONS`);
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  }
  if (req.method !== 'OPTIONS') return false;
  res.status(!origin || allowed ? 204 : 403).end();
  return true;
}
