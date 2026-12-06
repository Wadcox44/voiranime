// api/_rateLimit.js
// Helper rate limiting partagé — basé sur Firestore
// Commence par _ pour ne pas être compté comme fonction Vercel
//
// Usage dans un handler :
//   import { checkRateLimit } from './_rateLimit.js';
//   const limited = await checkRateLimit(req, 'premium', 30, 60);
//   if (limited) return res.status(429).json({ error: 'Too many requests' });
//
// checkRateLimit(req, namespace, maxRequests, windowSeconds)
//   namespace    : identifiant du groupe de limite (ex: 'premium', 'features')
//   maxRequests  : nombre max de requêtes autorisées dans la fenêtre
//   windowSeconds: durée de la fenêtre en secondes

import { createHmac } from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';

// IP fournie par la plateforme ; jamais stockée ni journalisée telle quelle
function getIP(req) {
  return (
    req.headers['x-real-ip'] ||
    req.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
    req.socket?.remoteAddress ||
    'unknown'
  );
}

// Empreinte à clé : non réversible sans le secret serveur
function hashIP(ip) {
  return createHmac('sha256', `ratelimit:${process.env.FIREBASE_PRIVATE_KEY || ''}`)
    .update(ip).digest('hex').slice(0, 32);
}

// failClosed : en cas d'erreur, refuser (écritures et opérations sensibles)
export async function checkRateLimit(req, namespace = 'default', maxRequests = 30, windowSeconds = 60, { failClosed = false, global = false } = {}) {
  try {
    const db       = getFirestore();
    const windowMs = windowSeconds * 1000;
    const docRef   = db.collection('_ratelimits').doc(`${namespace}_${global ? 'all' : hashIP(getIP(req))}`); // global : compteur commun à tous les visiteurs

    // Transaction : 1 lecture + 1 écriture ; aucune écriture une fois la limite atteinte
    return await db.runTransaction(async (tx) => {
      const now  = Date.now();
      const doc  = await tx.get(docRef);
      const data = doc.exists ? doc.data() : null;
      const fresh = !data || now - (data.windowStart || 0) > windowMs;

      if (!fresh && data.count >= maxRequests) return true;

      const windowStart = fresh ? now : data.windowStart;
      tx.set(docRef, {
        count: fresh ? 1 : data.count + 1,
        windowStart,
        expireAt: new Date(windowStart + 24 * 3600 * 1000), // pour une politique TTL Firestore
      });
      return false;
    }).then(async (limited) => {
      if (!limited) await maybeClean();
      return limited;
    });
  } catch (e) {
    console.error('[rate-limit] Error:', e.message);
    return failClosed;
  }
}

// Nettoyage opportuniste et borné des compteurs expirés (aucun cron, pas de TTL payant) :
// au plus une passe toutes les 2 minutes par instance, une requête sur dix, 40 documents,
// abandon après 1,5 s. Une erreur ou une lenteur ne change jamais la réponse à la personne.
const CLEAN_EVERY_MS = 2 * 60 * 1000;
const CLEAN_ODDS = 10;
const CLEAN_BATCH = 40;
const CLEAN_MAX_MS = 1500;
let lastClean = 0;

async function maybeClean() {
  if (Math.floor(Math.random() * CLEAN_ODDS) !== 0 || Date.now() - lastClean < CLEAN_EVERY_MS) return;
  lastClean = Date.now();
  let timer;
  try {
    await Promise.race([
      cleanRateLimits(CLEAN_BATCH),
      new Promise((resolve) => { timer = setTimeout(resolve, CLEAN_MAX_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Supprime au plus `max` compteurs dont la fenêtre date de plus de 24 h ; retourne le nombre supprimé
export async function cleanRateLimits(max = 500) {
  try {
    const db      = getFirestore();
    const cutoff  = Date.now() - 24 * 3600 * 1000; // entrées > 24h
    const snap    = await db.collection('_ratelimits')
      .where('windowStart', '<', cutoff)
      .limit(Math.min(Math.max(Math.floor(max) || 0, 1), 500))
      .get();
    if (snap.empty) return 0;
    const batch = db.batch();
    snap.docs.forEach(doc => batch.delete(doc.ref));
    await batch.commit();
    return snap.size;
  } catch(e) {
    console.error('[rate-limit] Clean error:', e.message);
    return 0;
  }
}
