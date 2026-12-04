// api/account.js — compte Pi gratuit : création à la première connexion, aucune donnée d'abonnement modifiée.
// uid et pseudo viennent exclusivement de GET /v2/me (api/_auth.js), jamais du navigateur.

import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { requireService } from './_env.js';
import { requirePiUser } from './_auth.js';
import { applyCors } from './_http.js';
import { checkRateLimit } from './_rateLimit.js';

const SEEN_INTERVAL_MS = 12 * 3600 * 1000;  // au plus une mise à jour de lastSeenAt par période
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;                  // par IP et par instance, avant tout appel externe
const hits = new Map();

function tooMany(req) {
  const ip = req.headers?.['x-real-ip'] || req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.start > WINDOW_MS) {
    if (hits.size >= 1000) hits.clear();
    hits.set(ip, { start: now, count: 1 });
    return false;
  }
  return ++entry.count > MAX_PER_WINDOW;
}

function emptyBody(body) {
  if (body === undefined || body === null || body === '') return true;
  const value = Buffer.isBuffer(body) ? body.toString() : body;
  if (value === '' || value === '{}') return true;
  return typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 0;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (applyCors(req, res, 'POST')) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  }
  let body;
  try { body = req.body; } catch { return res.status(400).json({ error: 'BAD_REQUEST' }); }
  if (!emptyBody(body)) return res.status(400).json({ error: 'BAD_REQUEST' });
  if (tooMany(req)) return res.status(429).json({ error: 'TOO_MANY_REQUESTS' });
  if (!requireService(res, 'data')) return;

  const me = await requirePiUser(req, res, { allowSandbox: true });
  if (!me) return;
  if (!me.username) return res.status(401).json({ error: 'UNAUTHORIZED' });

  try {
    const db = getFirestore();
    const ref = db.collection('users').doc(me.uid);
    let doc = await ref.get();

    // Création de compte : limite supplémentaire, refus en cas de doute
    if (!doc.exists && await checkRateLimit(req, 'account-create', 5, 3600, { failClosed: true })) {
      return res.status(429).json({ error: 'TOO_MANY_REQUESTS' });
    }

    const stale = (data) => data.piUsername !== me.username
      || !(data.lastSeenAt?.toMillis?.() > Date.now() - SEEN_INTERVAL_MS);

    if (!doc.exists || stale(doc.data())) {
      await db.runTransaction(async (tx) => {
        const current = await tx.get(ref);
        if (!current.exists) {
          tx.create(ref, {
            isPremium: false,
            plan: null,
            piUsername: me.username,
            firstSeenAt: FieldValue.serverTimestamp(),
            lastSeenAt: FieldValue.serverTimestamp(),
          });
        } else if (stale(current.data())) {
          tx.update(ref, { piUsername: me.username, lastSeenAt: FieldValue.serverTimestamp() });
        }
      });
    }
  } catch {
    console.error('[account] Base de données indisponible');
    return res.status(503).json({ error: 'ACCOUNT_UNAVAILABLE' });
  }

  return res.status(200).json({ username: me.username });
}
