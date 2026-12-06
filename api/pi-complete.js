// api/pi-complete.js — finalisation d'un don volontaire en Pi, et reprise d'un don interrompu.
// POST { paymentId, txid } avec Authorization: Bearer <jeton Pi>. Aucun Premium, aucun droit accordé.

import { openRequest, readPayment, completePayment, paymentProblem, isCompleted, record, approvedByUs, fail, unreadable, refusal } from './_donation.js';

export default async function handler(req, res) {
  const request = await openRequest(req, res, ['paymentId', 'txid'], { finalize: true });
  if (!request) return;
  const { ctx, user, body: { paymentId, txid } } = request;
  const who = { ctx, user, paymentId };

  const { status, payment } = await readPayment(ctx, paymentId);
  if (!payment) return unreadable(res, status);
  const problem = paymentProblem(payment, who);
  if (problem) return refusal(res, problem);

  if (payment.status.developer_approved !== true) return fail(res, 409, 'NOT_APPROVED');
  // Même fermé, seul un don déjà approuvé par nous peut être terminé (jamais un nouveau)
  try { if (!(await approvedByUs(who))) return fail(res, 409, 'NOT_APPROVED'); }
  catch { return fail(res, 503, 'STORAGE_UNAVAILABLE'); }
  if (!payment.transaction) return fail(res, 409, 'NOT_VERIFIED');
  if (payment.transaction.txid !== txid) return fail(res, 409, 'TXID_MISMATCH');
  // Vérification blockchain attestée par Pi
  if (payment.transaction.verified !== true || payment.status.transaction_verified !== true) {
    return fail(res, 409, 'NOT_VERIFIED');
  }

  const done = payment.status.developer_completed === true;
  try {
    // Réserve le txid avant la finalisation (anti-rejeu)
    await record(who, payment, done ? 'completed' : 'completing', txid);
  } catch (e) {
    return e.message === 'CONFLICT' ? fail(res, 409, 'CONFLICT') : fail(res, 503, 'STORAGE_UNAVAILABLE');
  }

  if (!done) {
    let result = (await completePayment(ctx, paymentId, txid)).payment;
    if (!isCompleted(result, who, payment.amount, txid)) result = (await readPayment(ctx, paymentId)).payment;
    if (!isCompleted(result, who, payment.amount, txid)) return fail(res, 503, 'PI_UNAVAILABLE');
    // Le don est terminé chez Pi : un échec d'écriture ne doit pas le présenter comme perdu
    try { await record(who, payment, 'completed', txid); } catch { console.error('[donation] Statut final non enregistré'); }
  }
  return res.status(200).json({ ok: true, status: 'completed' });
}
