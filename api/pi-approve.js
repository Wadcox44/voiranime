// api/pi-approve.js — approbation d'un don volontaire en Pi (aucun abonnement, aucun droit).
// POST { paymentId } avec Authorization: Bearer <jeton Pi>

import { openRequest, readPayment, approvePayment, paymentProblem, isApproved, isCompleted, record, fail, unreadable, refusal } from './_donation.js';

export default async function handler(req, res) {
  const request = await openRequest(req, res, ['paymentId']);
  if (!request) return;
  const { ctx, user, body: { paymentId } } = request;
  const who = { ctx, user, paymentId };

  const { status, payment } = await readPayment(ctx, paymentId);
  if (!payment) return unreadable(res, status);
  const problem = paymentProblem(payment, who);
  if (problem) return refusal(res, problem);
  if (payment.status.developer_completed === true) {
    return isCompleted(payment, who, payment.amount, payment.transaction?.txid)
      ? res.status(200).json({ ok: true, status: 'completed' }) : fail(res, 409, 'NOT_VERIFIED');
  }

  const approved = payment.status.developer_approved === true;
  try {
    // Trace écrite AVANT l'approbation : sans elle, rien n'est approuvé
    await record(who, payment, approved ? 'approved' : 'approving');
  } catch (e) {
    return e.message === 'CONFLICT' ? fail(res, 409, 'CONFLICT') : fail(res, 503, 'STORAGE_UNAVAILABLE');
  }

  if (!approved) {
    let result = (await approvePayment(ctx, paymentId)).payment;
    // Réponse perdue ou double appel : relire l'état réel
    if (!isApproved(result, who, payment.amount)) result = (await readPayment(ctx, paymentId)).payment;
    if (!isApproved(result, who, payment.amount)) return fail(res, 503, 'PI_UNAVAILABLE');
    try { await record(who, payment, 'approved'); } catch { console.error('[donation] Statut approuvé non enregistré'); }
  }
  return res.status(200).json({ ok: true, status: 'approved' });
}
