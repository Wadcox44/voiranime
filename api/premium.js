// api/premium.js
// Gestion centralisée des abonnements Premium VoirAnime
// POST { action: 'activate'|'status'|'cancel'|'register', piUserId, ...params }
//
// activate : { piUserId, plan, paymentId, txid }           → active/renouvelle Premium
// status   : { piUserId }                                  → retourne statut Premium complet
// cancel   : { piUserId, reason, otherService? }           → désactive à expiration + raison
// register : { piUserId, piUsername }                      → crée doc free si nouveau visiteur

import { requireService, PAYMENTS } from './_env.js';
import { getFirestore, Timestamp, FieldValue } from 'firebase-admin/firestore';
import { getUser, requirePremium, registerUser } from './_userHelper.js';
import { checkRateLimit }                   from './_rateLimit.js';
import { applyCors } from './_http.js';
import { requirePiUser } from './_auth.js';


let db; // initialisé après validation de l'environnement

/* ── Plans disponibles ─────────────────────────────────────────────────────
   Pour ajouter un plan : ajouter une entrée ici — le reste s'adapte auto
   Prix alignés sur l'UI client (profile.html PREM_PLANS) — Offre de lancement
──────────────────────────────────────────────────────────────────────────── */
const PLANS = {
  monthly: {
    label:       'Monthly',
    amount:      2.49,
    durationMs:  30 * 24 * 3600 * 1000,   // 30 jours
    durationDays: 30,
  },
  annual: {
    label:       'Annual',
    amount:      24.99,
    durationMs:  365 * 24 * 3600 * 1000,  // 365 jours
    durationDays: 365,
  },
};

/* ── Helper : lire + calculer statut ── */

/* ── Actions ── */

// Activer ou renouveler un abonnement après paiement Pi confirmé
// Appelé par api/pi-complete.js
async function actionActivate(piUserId, { plan, paymentId, txid, piUsername }) {
  if (!piUserId || !plan || !paymentId) {
    return [400, { error: 'piUserId, plan and paymentId required' }];
  }

  const planDef = PLANS[plan];
  if (!planDef) {
    return [400, { error: `Unknown plan: ${plan}. Valid: ${Object.keys(PLANS).join('|')}` }];
  }

  // Vérifier que ce paymentId n'a pas déjà été utilisé (anti-replay)
  const subRef = db.collection('subscriptions').doc(paymentId);
  const subDoc = await subRef.get();
  if (subDoc.exists && subDoc.data().status === 'active') {
    return [200, { ok: true, alreadyActivated: true }];
  }

  const now      = Date.now();
  const { ref, data } = await getUser(piUserId);

  // Si déjà Premium actif → prolonger depuis expiresAt (pas depuis maintenant)
  const currentExpiry = (data.isPremium && data.expiresAt?.toMillis() > now)
    ? data.expiresAt.toMillis()
    : now;
  const newExpiry = currentExpiry + planDef.durationMs;
  const expiresAt = Timestamp.fromMillis(newExpiry);

  // Écriture atomique : user + subscription
  const batch = db.batch();

  batch.set(ref, {
    isPremium:   true,
    plan,
    expiresAt,
    piUsername:  piUsername || data.piUsername || '',
    activatedAt: data.activatedAt || Timestamp.fromMillis(now),
    renewedAt:   Timestamp.fromMillis(now),
    willCancel:  false,
  }, { merge: true });

  batch.set(subRef, {
    piUserId,
    plan,
    amount:      planDef.amount,
    paymentId,
    txid:        txid || '',
    activatedAt: Timestamp.fromMillis(now),
    expiresAt,
    status:      'active',
  });

  await batch.commit();

  return [200, {
    ok:         true,
    isPremium:  true,
    plan,
    expiresAt:  newExpiry,
    daysLeft:   planDef.durationDays,
    message:    `Premium ${planDef.label} activated — valid for ${planDef.durationDays} days`,
  }];
}

// Retourner le statut Premium complet
async function actionStatus(piUserId) {
  if (!piUserId) return [400, { error: 'piUserId required' }];

  const { isPremium, subscriptionStatus, expiresAt, daysLeft, willRenew, data } = await getUser(piUserId);

  return [200, {
    ok: true,
    isPremium,
    subscriptionStatus, // 'active' | 'expired' | 'none'
    plan:      data.plan || null,
    expiresAt,
    daysLeft,
    willRenew,
    piUsername: data.piUsername || '',
    features: {
      favoritesLimit:     isPremium ? null  : 20,
      statsEnabled:       isPremium,
      reorderEnabled:     isPremium,
      earlyAccess:        isPremium,
      profileBadge:       isPremium,
      notificationTypes:  isPremium ? ['new_episode','recommendation','trending','similar'] : ['new_episode'],
    },
  }];
}

// Marquer pour annulation à expiration + enregistrer la raison
async function actionCancel(piUserId, { reason, otherService } = {}) {
  const guard = await requirePremium(piUserId, 'subscription_cancel');
  if (guard) return [guard.status, { ...guard.body, error: 'No active subscription to cancel' }];

  const { ref } = await getUser(piUserId);

  // Raisons valides côté serveur (whitelist)
  const VALID_REASONS = [
    'too_expensive',
    'not_using_enough',
    'features_not_interesting',
    'technical_issue',
    'other_service',
    'other',
  ];

  const cancelData = {
    willCancel:    true,
    cancelledAt:   FieldValue.serverTimestamp(),
    cancelReason:  VALID_REASONS.includes(reason) ? reason : 'not_specified',
  };
  if (reason === 'other_service' && otherService) {
    cancelData.cancelOtherService = String(otherService).slice(0, 100); // limite 100 chars
  }

  await ref.update(cancelData);

  return [200, {
    ok:      true,
    message: 'Subscription will not renew. Access remains until expiration.',
  }];
}

// Enregistrer un visiteur Pi comme utilisateur free (si nouveau)
// Appelé par main.js au chargement de chaque page, silencieusement
async function actionRegister(piUserId, { piUsername } = {}) {
  if (!piUserId) return [400, { error: 'piUserId required' }];
  await registerUser(piUserId, piUsername);
  return [200, { ok: true }];
}

/* ── Handler ── */
export default async function handler(req, res) {
  if (applyCors(req, res, 'GET, POST')) return;
  if (!requireService(res, 'premium')) return;
  db = getFirestore();

  // GET rapide pour status : identité issue du jeton, jamais de la requête
  if (req.method === 'GET') {
    if (await checkRateLimit(req, 'premium', 60, 60, { failClosed: true })) return res.status(429).json({ error: 'Too many requests', retryAfter: 60 });
    const user = await requirePiUser(req, res);
    if (!user) return;
    const [status, body] = await actionStatus(user.uid).catch(e => {
      console.error('[premium GET]', e.message);
      return [500, { error: 'Server error' }];
    });
    return res.status(status).json(body);
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { action, piUserId: _ignored, piUsername: _ignoredName, ...params } = req.body || {};
  if (!action) return res.status(400).json({ error: 'action required: activate|status|cancel|register' });

  if (await checkRateLimit(req, 'premium-write', 30, 60, { failClosed: true })) return res.status(429).json({ error: 'Too many requests', retryAfter: 60 });
  const user = await requirePiUser(req, res);
  if (!user) return;
  const piUserId = user.uid;
  params.piUsername = user.username;

  try {
    let status, body;
    if      (action === 'activate' && !PAYMENTS.subscriptions) return res.status(503).json({ error: 'SERVICE_DISABLED', service: 'subscriptions' });
    else if (action === 'activate') [status, body] = await actionActivate(piUserId, params);
    else if (action === 'status')   [status, body] = await actionStatus(piUserId);
    else if (action === 'cancel')   [status, body] = await actionCancel(piUserId, params);
    else if (action === 'register') [status, body] = await actionRegister(piUserId, params);
    else return res.status(400).json({ error: `Unknown action: ${action}` });

    return res.status(status).json(body);
  } catch (e) {
    console.error('[premium]', e);
    return res.status(500).json({ error: 'Server error' });
  }
}
