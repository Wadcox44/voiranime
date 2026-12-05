// api/_auth.js — identité Pi vérifiée côté serveur. Préfixe "_" : pas une fonction Vercel.
// Seule source de vérité : GET /v2/me avec le jeton du visiteur. Tout doute = refus.
// Le jeton n'est jamais journalisé, stocké ni mis en cache.

import { envName, appOrigin, piSandboxEnabled } from './_env.js';

const PI_ME = 'https://api.minepi.com/v2/me';
const TIMEOUT_MS = 5000;

function deny(res, status, error) {
  res.setHeader('Cache-Control', 'no-store');
  res.status(status).json({ error });
  return null;
}

// Retourne { uid, username } ou null (la réponse d'erreur est alors déjà envoyée)
// allowSandbox : réservé à /api/account et aux dons en Sandbox ; les autres routes restent en production uniquement.
export async function requirePiUser(req, res, { allowSandbox = false } = {}) {
  // Hors production : seulement le test Sandbox activé, depuis l'origine DEV exacte
  const sandbox = allowSandbox && piSandboxEnabled(req) && req.headers.origin === appOrigin();
  if (envName() !== 'production' && !sandbox) return deny(res, 503, 'AUTH_DISABLED');

  const match = /^Bearer ([A-Za-z0-9._~+\/=-]{10,2048})$/.exec(req.headers?.authorization || '');
  if (!match) return deny(res, 401, 'UNAUTHORIZED');

  let response, me;
  try {
    response = await fetch(PI_ME, {
      headers: { Authorization: `Bearer ${match[1]}` },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return deny(res, 401, 'UNAUTHORIZED');
    if (!response.ok) return deny(res, 503, 'AUTH_UNAVAILABLE');
    me = await response.json();
  } catch {
    return deny(res, 503, 'AUTH_UNAVAILABLE');
  }

  const uid = me?.uid;
  if (typeof uid !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return deny(res, 401, 'UNAUTHORIZED');

  const until = me.credentials?.valid_until?.timestamp; // secondes
  if (typeof until === 'number' && until * 1000 <= Date.now()) return deny(res, 401, 'UNAUTHORIZED');

  res.setHeader('Cache-Control', 'no-store');
  return { uid, username: typeof me.username === 'string' ? me.username.slice(0, 64) : '' };
}
