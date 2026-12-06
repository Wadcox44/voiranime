// api/_donation.js — règles communes des dons volontaires en Pi (U2A). Préfixe "_" : pas une fonction Vercel.
// Aucun abonnement ni droit : tout est revérifié auprès de Pi avant d'approuver ou de terminer. Tout doute = refus.

import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { donationContext, donationSwitchOpen, requireService, originAllowed } from './_env.js';
import { requirePiUser } from './_auth.js';
import { checkRateLimit } from './_rateLimit.js';
import { applyCors } from './_http.js';

const PI_API = 'https://api.minepi.com/v2';
const TIMEOUT_MS = 8000;
export const MIN_AMOUNT = 0.01;
export const MAX_AMOUNT = 1000000;        // mêmes bornes dans soutenir.html
const ID = /^[A-Za-z0-9_-]{1,128}$/;
export const isId = (v) => typeof v === 'string' && ID.test(v);

export function fail(res, status, error) {
  res.status(status).json({ error });
  return null;
}

// Contrôles communs. Retourne { ctx, user, body } ou null (réponse déjà envoyée).
// finalize : terminer un don déjà approuvé par nous (dons en cours lors d'une fermeture). Création et
// approbation de nouveaux dons exigent que l'interrupteur soit ouvert ; la finalisation, non.
export async function openRequest(req, res, fields, { finalize = false } = {}) {
  res.setHeader('Cache-Control', 'no-store');
  if (applyCors(req, res, 'POST')) return null;
  if (req.method !== 'POST') return fail(res, 405, 'METHOD_NOT_ALLOWED');

  const ctx = donationContext(req, { finalize });
  if (!ctx) return fail(res, 503, 'SERVICE_DISABLED');
  if (!requireService(res, 'data')) return null;
  if (!finalize && !(await donationSwitchOpen())) return fail(res, 503, 'DONATIONS_PAUSED');
  if (!originAllowed(req.headers?.origin)) return fail(res, 403, 'FORBIDDEN');
  if (!/^application\/json\b/i.test(req.headers?.['content-type'] || '')) return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE');
  if (await checkRateLimit(req, 'donation', 30, 300, { failClosed: true })) return fail(res, 429, 'RATE_LIMITED');

  const user = await requirePiUser(req, res, { allowSandbox: ctx.sandbox });
  if (!user) return null;

  let body;
  try { body = req.body; } catch { return fail(res, 400, 'BAD_REQUEST'); }
  const keys = body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : [];
  if (keys.length !== fields.length || !fields.every((f) => isId(body?.[f]))) return fail(res, 400, 'BAD_REQUEST');
  return { ctx, user, body };
}

async function piCall(ctx, path, body) {
  try {
    const r = await fetch(`${PI_API}/payments/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Key ${ctx.apiKey}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) {
      console.error('[donation] Pi', r.status);   // jamais le corps, la clé ou le jeton
      return { status: r.status, payment: null };
    }
    return { status: r.status, payment: await r.json() };
  } catch {
    console.error('[donation] Pi injoignable');
    return { status: 0, payment: null };
  }
}

export const readPayment = (ctx, id) => piCall(ctx, id);
export const approvePayment = (ctx, id) => piCall(ctx, `${id}/approve`, null);
export const completePayment = (ctx, id, txid) => piCall(ctx, `${id}/complete`, { txid });

const validAmount = (a) => typeof a === 'number' && Number.isFinite(a)
  && a >= MIN_AMOUNT && a <= MAX_AMOUNT && Math.round(a * 100) / 100 === a;   // exact en centièmes, sans tolérance

// Champs du PaymentDTO officiel. Retourne le code de refus, ou null si le don est conforme.
export function paymentProblem(p, { ctx, user, paymentId }) {
  if (!p || p.identifier !== paymentId) return 'PAYMENT_MISMATCH';
  if (p.user_uid !== user.uid) return 'NOT_YOUR_PAYMENT';
  if (p.network !== ctx.network) return 'WRONG_NETWORK';
  if (p.direction !== 'user_to_app') return 'WRONG_DIRECTION';
  if (p.to_address !== ctx.wallet) return 'WRONG_DESTINATION';
  const m = p.metadata;
  if (m && typeof m === 'object' && (m.type === 'subscription' || m.type === 'premium' || 'plan' in m || 'piUserId' in m)) return 'LEGACY_PAYMENT_BLOCKED';
  if (!m || typeof m !== 'object' || Object.keys(m).length !== 2
      || m.app !== 'voiranime' || m.type !== 'donation') return 'NOT_A_DONATION';
  if (!validAmount(p.amount)) return 'INVALID_AMOUNT';
  if (p.memo !== `Don VoirAnime (${p.amount} Pi)`) return 'NOT_A_DONATION';
  if (!p.status || p.status.cancelled !== false || p.status.user_cancelled !== false) return 'PAYMENT_CANCELLED';
  return null;
}

// État attendu chez Pi après une action : même don, même montant, et drapeaux confirmés
export function isApproved(p, who, amount) {
  return !paymentProblem(p, who) && p.amount === amount && p.status.developer_approved === true;
}
export function isCompleted(p, who, amount, txid) {
  return isApproved(p, who, amount) && p.transaction?.txid === txid && p.transaction.verified === true
    && p.status.transaction_verified === true && p.status.developer_completed === true;
}

// Réponse pour un paiement illisible : 404 explicite, sinon indisponibilité (à réessayer)
export const unreadable = (res, status) => (status === 404
  ? fail(res, 404, 'PAYMENT_NOT_FOUND') : fail(res, 503, 'PI_UNAVAILABLE'));

export const refusal = (res, code) => fail(res, code === 'NOT_YOUR_PAYMENT' ? 403 : 409, code);

// Un don ne peut être finalisé que si nous l'avons nous-mêmes approuvé (trace écrite avant l'approbation)
export async function approvedByUs({ user, paymentId }) {
  const doc = await getFirestore().collection('donations').doc(paymentId).get();
  const d = doc.exists ? doc.data() : null;
  // 'approving' suffit : la trace est écrite AVANT notre appel d'approbation à Pi ; si la réponse de Pi (ou l'écriture
  // « approved ») s'est perdue, le don reste à 'approving' alors que Pi l'a bien approuvé. pi-complete exige en plus
  // que Pi atteste developer_approved (seule notre clé peut l'obtenir), donc aucun don étranger ne passe.
  return !!d && d.uid === user.uid && RANK[d.status] >= RANK.approving;
}

// Journal minimal (sans nom ni jeton). Transaction : un paiement garde son propriétaire,
// un txid ne sert qu'à un seul paiement et un paiement n'a qu'un txid, un statut ne recule jamais.
// Lève 'CONFLICT' en cas de rejeu.
const RANK = { approving: 1, approved: 2, completing: 3, completed: 4 };
export async function record({ ctx, user, paymentId }, payment, status, txid) {
  const db = getFirestore();
  const ref = db.collection('donations').doc(paymentId);
  const txRef = txid ? db.collection('donation_txids').doc(txid) : null;
  await db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const used = txRef ? await tx.get(txRef) : null;
    const old = doc.exists ? doc.data() : null;
    if (old && old.uid !== user.uid) throw new Error('CONFLICT');
    if (used?.exists && used.data().paymentId !== paymentId) throw new Error('CONFLICT');
    if (txid && old?.txid && old.txid !== txid) throw new Error('CONFLICT');
    if (txRef && !used.exists) tx.set(txRef, { paymentId, createdAt: FieldValue.serverTimestamp() });
    if ((RANK[old?.status] || 0) >= RANK[status]) return;
    tx.set(ref, {
      uid: user.uid,
      amount: payment.amount,
      network: ctx.network,
      status,
      ...(txid ? { txid } : {}),
      createdAt: old?.createdAt || FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: true });
  });
}
