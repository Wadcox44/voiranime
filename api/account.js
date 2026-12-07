// api/account.js — compte Pi gratuit : connexion (corps vide) et bibliothèque personnelle (actions listées
// dans _library.js). Aucune donnée d'abonnement modifiée.
// uid et pseudo viennent exclusivement de GET /v2/me (api/_auth.js), jamais du navigateur.

import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { requireService } from './_env.js';
import { requirePiUser } from './_auth.js';
import { applyCors } from './_http.js';
import { checkRateLimit } from './_rateLimit.js';
import { parseRequest, handleLibrary } from './_library.js';
import { parseProfileRequest, handleProfile, cleanAvatarId } from './_profile.js';

const SEEN_INTERVAL_MS = 12 * 3600 * 1000;  // au plus une mise à jour de lastSeenAt par période
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 30;                  // connexions, par IP et par instance, avant tout appel externe
const MAX_LIBRARY = 120;                    // bibliothèque, par IP puis par compte
const MAX_CREATE_PER_HOUR = 20;             // créations de compte par IP et par heure (réseaux mobiles partagés) ; refus en cas de doute
const hits = new Map();

const clientIp = (req) => req.headers?.['x-real-ip'] || req.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';

function tooMany(key, max) {
  const now = Date.now();
  const entry = hits.get(key);
  if (!entry || now - entry.start > WINDOW_MS) {
    if (hits.size >= 1000) hits.clear();
    hits.set(key, { start: now, count: 1 });
    return false;
  }
  return ++entry.count > max;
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
  let request = null;
  if (!emptyBody(body)) {
    request = parseRequest(body) || parseProfileRequest(body);
    if (!request) return res.status(400).json({ error: 'BAD_REQUEST' });
  }
  const ip = clientIp(req);
  if (request ? tooMany(`lib:${ip}`, MAX_LIBRARY) : tooMany(ip, MAX_PER_WINDOW)) {
    return res.status(429).json({ error: 'TOO_MANY_REQUESTS' });
  }
  if (!requireService(res, 'data')) return;

  const me = await requirePiUser(req, res, { allowSandbox: true });
  if (!me) return;
  if (!me.username) return res.status(401).json({ error: 'UNAUTHORIZED' });

  if (request) {
    if (tooMany(`uid:${me.uid}`, MAX_LIBRARY)) return res.status(429).json({ error: 'TOO_MANY_REQUESTS' });
    try {
      const result = request.action === 'setAvatar'
        ? await handleProfile(getFirestore(), me.uid, request)
        : await handleLibrary(getFirestore(), me.uid, request);
      return res.status(result.status).json(result.body);
    } catch {
      console.error('[account] Bibliothèque indisponible');
      return res.status(503).json({ error: 'LIBRARY_UNAVAILABLE' });
    }
  }

  let data = null;
  try {
    const db = getFirestore();
    const ref = db.collection('users').doc(me.uid);
    let doc = await ref.get();

    // Création de compte : limite supplémentaire, refus en cas de doute
    if (!doc.exists && await checkRateLimit(req, 'account-create', MAX_CREATE_PER_HOUR, 3600, { failClosed: true })) {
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
      doc = await ref.get();   // valeurs réelles après création / mise à jour
    }
    data = doc.exists ? doc.data() : null;
  } catch {
    console.error('[account] Base de données indisponible');
    return res.status(503).json({ error: 'ACCOUNT_UNAVAILABLE' });
  }

  // firstSeenAt : date réelle de création du compte (serveur), jamais inventée ; avatarId : liste fermée uniquement
  const first = data?.firstSeenAt?.toMillis?.();
  return res.status(200).json({
    username: me.username,
    firstSeenAt: Number.isFinite(first) ? first : null,
    avatarId: cleanAvatarId(data?.avatarId),
  });
}
