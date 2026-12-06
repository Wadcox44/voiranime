// api/_a2u.js — dispositif TEMPORAIRE de test App-to-User (A2U) sur Pi TESTNET. Préfixe "_" : pas une fonction Vercel.
// Objectif : 5 portefeuilles distincts (7 destinataires autorisés au plus) pour l'application Testnet associée.
// Suppression complète : FEATURES.a2u = false (api/_env.js), ou retirer ce fichier, la route a2u_* d'admin.js et a2u.html.
//
// Garde-fous : Preview dev uniquement (piSandboxEnabled), PI_A2U_ENABLED=true ET Firestore config/a2u.enabled=true,
// identité Pi vérifiée par le serveur (liste blanche de pseudos Pi), clés Testnet seulement (PI_APP_* jamais lues),
// graine du portefeuille jamais journalisée ni renvoyée. Montant fixe, un seul paiement à la fois.
//
// Machine d'états par destinataire (a2u_tests/<uid>). L'état Firestore décide, jamais un verrou à durée :
//   registered → ready → creating → created → signed → confirmed → completed        (failed = terminal)
// La transaction signée (XDR + hash + maxTime) est enregistrée AVANT l'envoi. Après une réponse perdue, on
// interroge Horizon par hash et on ne renvoie QUE le même XDR. Une transaction incertaine n'est jamais recréée :
// seul le dépassement avéré de maxTime (+ marge) sans transaction sur le registre permet d'annuler et de recommencer.

import { createHash, timingSafeEqual } from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { Keypair, TransactionBuilder, Account, Operation, Asset, Memo, Transaction } from 'stellar-base';
import { envName, piSandboxEnabled, serviceAllowed, FEATURES } from './_env.js';
import { requirePiUser } from './_auth.js';
import { checkRateLimit } from './_rateLimit.js';

const PI_API = 'https://api.minepi.com/v2';
const HORIZON = 'https://api.testnet.minepi.com';
const PASSPHRASE = 'Pi Testnet';
const NETWORK = 'Pi Testnet';
const TIMEOUT_MS = 3000;
export const AMOUNT = 0.01;               // Pi Testnet, constante (aucun montant fourni par le client)
export const AMOUNT_STROOPS = '0.0100000';
export const TARGET = 5;                  // portefeuilles distincts à valider
export const MAX_APPROVED = 7;            // testeurs approuvés au plus (deux de secours)
const MAX_ROWS = 20;                      // inscriptions enregistrées au plus (en attente comprises)
const CONSENT_VERSION = 1;
const MAX_ATTEMPTS = 3;
const MAX_CREATE_TRIES = 6;               // refus nets de Pi consécutifs tolérés (aucun paiement créé à chaque fois)
const TX_WINDOW_S = 180;                  // validité de la transaction (maxTime)
const TX_MARGIN_MS = 90000;               // marge après maxTime avant de conclure à l'absence de transaction
const CREATE_MARGIN_MS = 60000;           // attente avant de conclure qu'une création perdue n'a rien créé
const MAX_FEE_STROOPS = 1000000;          // 0,1 Pi : au-delà, refus
const DEFAULT_FEE = 100000;
const RESERVE_PI = 2;                     // marge de réserve du portefeuille
const ADDRESS = /^G[A-Z2-7]{55}$/;
const PID = /^[A-Za-z0-9_-]{1,64}$/;
const UIDRE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;
const TERMINAL = new Set(['completed', 'failed', 'revoked']);
const LIST_LIMIT = 100;                   // une liste Pi aussi longue peut être tronquée : incertitude, arrêt manuel
// Échecs qui exigent une décision humaine (aucune nouvelle transaction tant qu'ils existent)
const BLOCKING = new Set(['LEDGER_MISMATCH', 'XDR_INVALID', 'ATTRIBUTION', 'CREATE_UNCERTAIN', 'PAYMENT_STATE_UNEXPECTED', 'CANCEL_UNCONFIRMED']);

const now = () => Date.now();
const log = (evt, f = {}) => console.log('[a2u]', JSON.stringify({ evt, ...f }));   // jamais de secret ici

// ── Contexte : tout doute = fermé ─────────────────────────────────────────
// Contrôles AVANT authentification : aucun détail n'est donné à un appelant anonyme.
function preCheck(req) {
  if (FEATURES.a2u === false) return 'FEATURE';
  if (envName() !== 'development') return 'ENV';
  if (!piSandboxEnabled(req)) return 'SANDBOX';
  return null;
}
const REQUIRED = ['PI_A2U_ENABLED', 'PI_TESTNET_API_KEY', 'PI_TESTNET_WALLET', 'PI_A2U_WALLET_SEED'];
// Contrôles APRÈS authentification Pi : { ctx } ou { stage, missing? } (noms de variables seulement, jamais de valeurs)
export function a2uCheck(req) {
  if (process.env.PI_A2U_ENABLED !== 'true') return { stage: 'A2U_FLAG' };
  const missing = REQUIRED.filter((n) => !process.env[n]);
  if (missing.length) return { stage: 'VARS', missing };
  if (!serviceAllowed('a2u')) return { stage: 'FIREBASE' };
  const apiKey = process.env.PI_TESTNET_API_KEY, wallet = process.env.PI_TESTNET_WALLET;
  if (!ADDRESS.test(wallet)) return { stage: 'WALLET_FORMAT' };
  let keypair;
  try { keypair = Keypair.fromSecret(process.env.PI_A2U_WALLET_SEED); } catch { return { stage: 'SEED_FORMAT' }; }
  if (keypair.publicKey() !== wallet) return { stage: 'SEED_MISMATCH' };   // la graine doit correspondre au portefeuille Testnet déclaré
  return { ctx: { apiKey, wallet, keypair } };
}

// ── Réseau ────────────────────────────────────────────────────────────────
// Retourne { status, body } ; { status: 0 } si réponse perdue / délai (résultat INCERTAIN).
async function call(url, { method = 'GET', headers = {}, body } = {}) {
  try {
    const r = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    let json = null;
    try { json = await r.json(); } catch { /* corps vide */ }
    return { status: r.status, body: json };
  } catch {
    return { status: 0, body: null };
  }
}
const pi = (ctx, path, method = 'GET', payload) => call(PI_API + path, {
  method,
  headers: { Authorization: `Key ${ctx.apiKey}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) },
  body: payload ? JSON.stringify(payload) : undefined,
});
const horizon = (path, opts) => call(HORIZON + path, opts);

// ── Firestore ─────────────────────────────────────────────────────────────
const tests = (db) => db.collection('a2u_tests');
const activeRef = (db) => db.collection('a2u_meta').doc('active');

// config/a2u : { enabled, adminUids:[uid…] (préféré), admins:[pseudo…] (repli si adminUids vide), opensAt, closesAt (ms ou ISO), invite? }
async function loadConfig(db) {
  const d = await db.collection('config').doc('a2u').get();
  const c = d.exists ? d.data() : null;
  if (!c) return { stage: 'CONFIG_ABSENT' };
  if (c.enabled !== true) return { stage: 'CONFIG_DISABLED' };
  const list = (v, f) => Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x).map(f) : [];
  const adminUids = list(c.adminUids, (x) => x.trim()).filter((x) => UIDRE.test(x));
  const admins = list(c.admins, (x) => x.trim().toLowerCase());
  if (!adminUids.length && !admins.length) return { stage: 'CONFIG_NO_ADMIN' };     // sans administrateur : fermé
  const ts = (v) => (typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN);
  const invite = typeof c.invite === 'string' && c.invite.length >= 8 && c.invite.length <= 64 ? c.invite : null;
  return { cfg: { adminUids, admins, opensAt: ts(c.opensAt), closesAt: ts(c.closesAt), invite } };
}
const windowOpen = (cfg) => Number.isFinite(cfg.opensAt) && Number.isFinite(cfg.closesAt) && now() >= cfg.opensAt && now() < cfg.closesAt;
const sameSecret = (a, b) => typeof a === 'string' && typeof b === 'string'
  && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const approvalsRef = (db) => db.collection('a2u_meta').doc('approvals');   // { uids: [approuvés] } — source du "7"

// Approbation / révocation transactionnelles. Révocation impossible une fois l'envoi commencé.
async function approve(db, id) {
  return db.runTransaction(async (tx) => {
    const ref = tests(db).doc(id);
    const [d, ap] = await Promise.all([tx.get(ref), tx.get(approvalsRef(db))]);
    if (!d.exists) return 'UNKNOWN';
    const uids = ap.exists ? ap.data().uids || [] : [];
    if (d.data().state === 'registered' && uids.includes(id)) return 'OK';                // idempotent
    if (d.data().state !== 'pending') return 'BAD_STATE';
    if (uids.length >= MAX_APPROVED) return 'LIMIT';
    tx.set(approvalsRef(db), { uids: [...uids, id], updatedAt: now() });
    tx.update(ref, { state: 'registered', approved: true, approvedAt: now(), updatedAt: now() });
    return 'OK';
  });
}
async function revoke(db, id) {
  return db.runTransaction(async (tx) => {
    const ref = tests(db).doc(id);
    const [d, ap] = await Promise.all([tx.get(ref), tx.get(approvalsRef(db))]);
    if (!d.exists) return 'UNKNOWN';
    if (d.data().state === 'revoked') return 'OK';
    if (!['pending', 'registered'].includes(d.data().state)) return 'ALREADY_STARTED';
    const uids = ap.exists ? ap.data().uids || [] : [];
    tx.set(approvalsRef(db), { uids: uids.filter((u) => u !== id), updatedAt: now() });
    tx.update(ref, { state: 'revoked', approved: false, revokedAt: now(), updatedAt: now() });
    return 'OK';
  });
}

// Passage d'état conditionnel (jamais deux fois la même étape)
async function move(db, ref, from, patch) {
  return db.runTransaction(async (tx) => {
    const d = await tx.get(ref);
    if (!d.exists || d.data().state !== from) return false;
    tx.update(ref, { ...patch, updatedAt: now() });
    return true;
  });
}
const progressRef = (db) => db.collection('a2u_meta').doc('progress');   // { done: [adresses vérifiées] } — source du "5"

// Réservation + passage registered→ready dans UNE transaction : un seul actif, jamais au-delà de 5, jamais un destinataire déjà passé
async function claimReady(db, id, patch) {
  return db.runTransaction(async (tx) => {
    const ref = tests(db).doc(id);
    const [d, a, pr] = await Promise.all([tx.get(ref), tx.get(activeRef(db)), tx.get(progressRef(db))]);
    if (!d.exists || d.data().state !== 'registered' || d.data().approved !== true) return 'STALE';
    if ((pr.exists ? pr.data().done || [] : []).length >= TARGET) return 'TARGET_REACHED';
    if (a.exists && a.data().uid && a.data().uid !== id) return 'ANOTHER_ACTIVE';
    tx.set(activeRef(db), { uid: id, updatedAt: now() });
    tx.update(ref, { ...patch, state: 'ready', updatedAt: now() });
    return 'OK';
  });
}
// Transition terminale ATOMIQUE : état du destinataire + libération de SA réservation seulement + comptage (adresses vérifiées)
async function finish(db, id, from, patch, { addr = null } = {}) {
  return db.runTransaction(async (tx) => {
    const ref = tests(db).doc(id);
    const [d, a, pr] = await Promise.all([tx.get(ref), tx.get(activeRef(db)), tx.get(progressRef(db))]);
    if (!d.exists || d.data().state !== from) return false;
    const done = pr.exists ? pr.data().done || [] : [];
    let out = patch;
    if (addr) {
      if (done.includes(addr)) out = { state: 'failed', lastError: 'DUPLICATE_WALLET' };
      else tx.set(progressRef(db), { done: [...done, addr], updatedAt: now() });
    }
    tx.update(ref, { ...out, updatedAt: now() });
    if (a.exists && a.data().uid === id) tx.set(activeRef(db), { uid: null, updatedAt: now() });
    return true;
  });
}
// Réservation orpheline : libérée seulement si elle désigne toujours ce destinataire ET qu'il est terminé
async function releaseOrphan(db, id) {
  return db.runTransaction(async (tx) => {
    const [d, a] = await Promise.all([tx.get(tests(db).doc(id)), tx.get(activeRef(db))]);
    if (a.exists && a.data().uid === id && (!d.exists || TERMINAL.has(d.data().state))) tx.set(activeRef(db), { uid: null, updatedAt: now() });
  });
}
async function allTests(db) {
  const snap = await tests(db).limit(20).get();
  return snap.docs.map((x) => ({ id: x.id, ...x.data() }));
}
async function doneList(db) {
  const d = await progressRef(db).get();
  return d.exists && Array.isArray(d.data().done) ? d.data().done : [];
}

// ── Étapes ────────────────────────────────────────────────────────────────
function fail(code, retryable = true) { return { ok: false, code, retryable }; }

// Solde et frais Horizon (avant tout envoi)
async function preflight(ctx, remaining) {
  const [acc, fees] = await Promise.all([horizon(`/accounts/${ctx.wallet}`), horizon('/fee_stats')]);
  if (acc.status !== 200) return fail(acc.status === 404 ? 'WALLET_NOT_FUNDED' : 'HORIZON_UNAVAILABLE');
  const native = (acc.body?.balances || []).find((b) => b.asset_type === 'native');
  const balance = Number(native?.balance);
  const fee = Number(fees.body?.last_ledger_base_fee) || DEFAULT_FEE;
  if (!Number.isFinite(balance)) return fail('HORIZON_UNAVAILABLE');
  if (fee > MAX_FEE_STROOPS) return fail('FEE_TOO_HIGH');
  const need = remaining * (AMOUNT + fee / 1e7) + RESERVE_PI;
  if (balance < need) return fail('BALANCE_TOO_LOW', false);
  return { ok: true, balance, fee, need };
}

// Conformité d'un paiement Pi. completed=false : tel que créé ; completed=true : terminé ET vérifié par Pi.
function validPayment(ctx, dto, uid, { completed = false, row = null } = {}) {
  const base = dto && typeof dto === 'object'
    && PID.test(dto.identifier || '') && dto.identifier.length <= 28            // mémo texte Stellar ≤ 28 octets
    && dto.user_uid === uid && Number(dto.amount) === AMOUNT
    && dto.direction === 'app_to_user' && dto.network === NETWORK
    && dto.from_address === ctx.wallet && ADDRESS.test(dto.to_address || '') && dto.to_address !== ctx.wallet
    && dto.status && !dto.status.cancelled && !dto.status.user_cancelled;
  if (!base) return false;
  if (!completed) return !dto.status.developer_completed;
  return !!row && dto.identifier === row.paymentId && dto.to_address === row.toAddress
    && dto.status.developer_completed === true && dto.transaction?.verified === true && dto.transaction?.txid === row.txid;
}

// Annulation CONFIRMÉE : seule la relecture de l'état Pi (cancelled=true) prouve qu'elle a eu lieu
async function cancelPayment(ctx, id) {
  if (!PID.test(id || '')) return false;
  await pi(ctx, `/payments/${id}/cancel`, 'POST', {});
  const g = await pi(ctx, `/payments/${id}`);
  return g.status === 200 && g.body?.identifier === id && g.body?.status?.cancelled === true;
}

// Paiement non conforme / doublon : annulation tentée, résultat enregistré ; arrêt (bloquant si annulation non confirmée)
async function reject(db, ctx, row, from, dto, code) {
  const ok = await cancelPayment(ctx, dto?.identifier);
  await finish(db, row.id, from, { state: 'failed', lastError: ok ? code : 'CANCEL_UNCONFIRMED', cancelOk: ok, paymentId: dto?.identifier || null });
  return { state: 'failed', error: ok ? code : 'CANCEL_UNCONFIRMED', more: false };
}

// Message d'erreur Pi réduit et assaini (jamais une clé, graine ou jeton) pour le diagnostic de l'administrateur
function piDetail(ctx, body) {
  let t = String(body?.error_message || body?.message || body?.error || '').slice(0, 160);
  for (const secret of [ctx.apiKey, process.env.PI_A2U_WALLET_SEED]) if (secret) t = t.split(secret).join('[masqué]');
  return t.replace(/[^\p{L}\p{N} .,:;_'()\/-]/gu, ' ').trim() || null;
}

const wrongStale = (st) => ({ state: st, more: true });   // instantané périmé : on relit au prochain appel

// Une étape pour un destinataire. Retourne { state, more }.
async function stepOne(db, ctx, row) {
  const ref = tests(db).doc(row.id);
  const st = row.state;

  if (st === 'registered') {                                  // solde/frais, puis réservation atomique
    if (row.approved !== true) return { error: 'NOT_APPROVED', more: false };
    const done = await doneList(db);
    const pf = await preflight(ctx, Math.max(1, TARGET - done.length));
    if (!pf.ok) return { error: pf.code, more: false };
    const c = await claimReady(db, row.id, { balance: pf.balance, fee: pf.fee, lastError: null });
    if (c === 'OK') return { state: 'ready', more: true };
    return { error: c, more: false };
  }

  if (st === 'ready') {                                       // création du paiement A2U (persistée AVANT l'appel)
    const nonce = `${row.id.slice(0, 8)}-${now().toString(36)}`;
    if (!(await move(db, ref, 'ready', { state: 'creating', nonce, creatingAt: now(), createUncertain: false, createTries: (row.createTries || 0) + 1 }))) return wrongStale('creating');
    const r = await pi(ctx, '/payments', 'POST', {
      payment: { amount: AMOUNT, memo: 'Test A2U Testnet', metadata: { kind: 'a2u-test', nonce }, uid: row.id },
    });
    if (r.status === 200) {
      if (validPayment(ctx, r.body, row.id)) return adopt(db, ctx, { ...row, state: 'creating' }, r.body);
      return reject(db, ctx, { ...row, state: 'creating' }, 'creating', r.body, 'ATTRIBUTION');
    }
    const uncertain = r.status === 0 || r.status >= 500;     // 4xx = refus net de Pi ; sinon un paiement a peut-être été créé
    const detail = piDetail(ctx, r.body);
    // Le testeur n'a pas accordé l'accès à l'adresse du portefeuille : refus net, il doit se reconnecter (scope wallet_address)
    const code = uncertain ? 'CREATE_UNCERTAIN' : (r.status === 401 && /wallet_address/i.test(detail || '')) ? 'WALLET_SCOPE' : `CREATE_${r.status}`;
    await ref.update({ lastError: code, lastDetail: detail, createUncertain: uncertain, ...(code === 'WALLET_SCOPE' ? { createTries: Math.max(0, (row.createTries || 1) - 1) } : {}) });   // refus d'autorisation : ne consomme pas les essais
    return { state: 'creating', error: code, more: false };
  }

  if (st === 'creating') {                                    // création perdue ou refusée : retrouver le paiement, jamais en doubler
    const list = await pi(ctx, '/payments/incomplete_server_payments');
    const arr = list.body?.incomplete_server_payments;
    if (list.status === 401 || list.status === 403) return { state: st, error: 'PI_KEY_REFUSED', more: false };   // clé API refusée : rien n'a été créé, corriger la clé puis reprendre
    if (list.status !== 200 || !Array.isArray(arr)) return { state: st, error: 'PI_UNAVAILABLE', more: false };
    if (arr.length >= LIST_LIMIT) return { state: st, error: 'PI_LIST_TRUNCATED', more: false };
    const found = arr.find((p) => p?.user_uid === row.id && p?.metadata?.nonce === row.nonce);
    if (found) {
      if (!validPayment(ctx, found, row.id)) return reject(db, ctx, row, 'creating', found, 'ATTRIBUTION');
      return adopt(db, ctx, row, found);
    }
    if (now() - (row.creatingAt || 0) < CREATE_MARGIN_MS) return { state: st, error: 'WAIT', more: false };
    // Absence dans la liste ≠ preuve d'absence si la création était incertaine : arrêt manuel, jamais de recréation
    if (row.createUncertain === true) {
      await finish(db, row.id, 'creating', { state: 'failed', lastError: 'CREATE_UNCERTAIN' });
      return { state: 'failed', error: 'CREATE_UNCERTAIN', more: false };
    }
    if ((row.createTries || 0) >= MAX_CREATE_TRIES) {
      await finish(db, row.id, 'creating', { state: 'failed', lastError: row.lastError || 'CREATE_FAILED' });
      return { state: 'failed', error: 'CREATE_FAILED', more: false };
    }
    await move(db, ref, 'creating', { state: 'ready' });      // refus net de Pi : rien n'existe, nouvelle création sûre
    return { state: 'ready', more: true };
  }

  if (st === 'created') {                                     // construction + signature, persistées AVANT envoi
    const acc = await horizon(`/accounts/${ctx.wallet}`);
    if (acc.status !== 200 || typeof acc.body?.sequence !== 'string') return { state: st, error: 'HORIZON_UNAVAILABLE', more: false };
    const fees = await horizon('/fee_stats');
    const fee = Math.min(Number(fees.body?.last_ledger_base_fee) || DEFAULT_FEE, MAX_FEE_STROOPS);
    const maxTime = Math.floor(now() / 1000) + TX_WINDOW_S;
    const tx = new TransactionBuilder(new Account(ctx.wallet, acc.body.sequence), {
      fee: String(fee), networkPassphrase: PASSPHRASE, timebounds: { minTime: 0, maxTime },
    })
      .addOperation(Operation.payment({ destination: row.toAddress, asset: Asset.native(), amount: AMOUNT_STROOPS }))
      .addMemo(Memo.text(row.paymentId))
      .build();
    tx.sign(ctx.keypair);
    const hash = tx.hash().toString('hex');
    // Si un autre appel a signé en même temps, un seul XDR est conservé ; l'autre n'est jamais envoyée
    if (!(await move(db, ref, 'created', { state: 'signed', xdr: tx.toXDR(), hash, maxTime, signedAt: now() }))) return wrongStale('signed');
    log('signed', { id: row.paymentId, hash });
    return { state: 'signed', more: true };
  }

  if (st === 'signed') return stepSigned(db, ctx, ref, row);

  if (st === 'confirmed') return stepComplete(db, ctx, ref, row);
  return { state: st, more: false };
}

// Paiement conforme reçu : doublon d'adresse refusé, sinon enregistré
async function adopt(db, ctx, row, dto) {
  const rows = await allTests(db), done = await doneList(db);
  const dup = done.includes(dto.to_address)
    || rows.some((r) => r.id !== row.id && r.toAddress === dto.to_address && ['created', 'signed', 'confirmed'].includes(r.state));
  if (dup) return reject(db, ctx, row, 'creating', dto, 'DUPLICATE_WALLET');
  await move(db, tests(db).doc(row.id), 'creating', { state: 'created', paymentId: dto.identifier, toAddress: dto.to_address, lastError: null });
  log('created', { id: dto.identifier });
  return { state: 'created', more: true };
}

// Conformité d'une transaction trouvée sur le registre : 'ok' | 'absent' | 'mismatch' | 'unknown'
async function ledgerMatches(ctx, row) {
  const t = await horizon(`/transactions/${row.hash}`);
  if (t.status === 404) return 'absent';
  if (t.status !== 200 || t.body?.hash !== row.hash) return 'unknown';
  if (t.body.successful !== true || t.body.source_account !== ctx.wallet || t.body.memo !== row.paymentId) return 'mismatch';
  const ops = await horizon(`/transactions/${row.hash}/operations`);
  const recs = ops.body?._embedded?.records;
  if (ops.status !== 200 || !Array.isArray(recs)) return 'unknown';
  const p = recs.length === 1 && recs[0];
  return p && p.type === 'payment' && p.to === row.toAddress && p.from === ctx.wallet
    && p.asset_type === 'native' && Number(p.amount) === AMOUNT ? 'ok' : 'mismatch';
}

async function stepSigned(db, ctx, ref, row) {
  // 1) Le registre fait foi : si la transaction y est, ne rien renvoyer
  const seen = await ledgerMatches(ctx, row);
  if (seen === 'ok') {
    await move(db, ref, 'signed', { state: 'confirmed', txid: row.hash });
    return { state: 'confirmed', more: true };
  }
  if (seen === 'mismatch') {                                  // anomalie : arrêt manuel, rien n'est recréé
    await finish(db, row.id, 'signed', { state: 'failed', lastError: 'LEDGER_MISMATCH' });
    return { state: 'failed', error: 'LEDGER_MISMATCH', more: false };
  }
  if (seen === 'unknown') return { state: 'signed', error: 'HORIZON_UNAVAILABLE', more: false };

  // 2) Absente : renvoyer le MÊME XDR tant que la transaction peut encore être acceptée
  const nowMs = now();
  if (nowMs < row.maxTime * 1000) {
    let xdrOk = false;
    try { xdrOk = new Transaction(row.xdr, PASSPHRASE).hash().toString('hex') === row.hash; } catch { /* XDR altéré */ }
    if (!xdrOk || !HASH.test(row.hash)) {
      await finish(db, row.id, 'signed', { state: 'failed', lastError: 'XDR_INVALID' });
      return { state: 'failed', error: 'XDR_INVALID', more: false };
    }
    const r = await horizon('/transactions', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'tx=' + encodeURIComponent(row.xdr),
    });
    // Un 200 ne suffit pas : on relit le registre (source, destination, mémo, montant, successful=true) avant de confirmer
    if (r.status === 200 && r.body?.hash === row.hash && r.body?.successful === true && (await ledgerMatches(ctx, row)) === 'ok') {
      await move(db, ref, 'signed', { state: 'confirmed', txid: row.hash });
      return { state: 'confirmed', more: true };
    }
    await ref.update({ lastError: r.status === 0 ? 'SUBMIT_UNCERTAIN' : `SUBMIT_${r.status}`, submitTries: (row.submitTries || 0) + 1 });
    return { state: 'signed', error: r.status === 0 ? 'SUBMIT_UNCERTAIN' : 'SUBMIT_REFUSED', more: false };
  }

  // 3) maxTime dépassé : attendre la marge, puis (registre consulté : absente) vérifier l'état Pi, annuler CONFIRMÉ, recommencer
  if (nowMs < row.maxTime * 1000 + TX_MARGIN_MS) return { state: 'signed', error: 'WAIT', more: false };
  const g = await pi(ctx, `/payments/${row.paymentId}`);
  if (g.status !== 200 || g.body?.identifier !== row.paymentId) return { state: 'signed', error: 'PI_UNAVAILABLE', more: false };
  if (g.body.status?.developer_completed || g.body.transaction?.txid) {               // Pi voit une transaction que nous ne voyons pas
    await finish(db, row.id, 'signed', { state: 'failed', lastError: 'PAYMENT_STATE_UNEXPECTED' });
    return { state: 'failed', error: 'PAYMENT_STATE_UNEXPECTED', more: false };
  }
  if (!g.body.status?.cancelled && !(await cancelPayment(ctx, row.paymentId))) return { state: 'signed', error: 'CANCEL_PENDING', more: false };
  const attempts = (row.attempts || 0) + 1;
  const next = attempts >= MAX_ATTEMPTS ? { state: 'failed', lastError: 'TX_EXPIRED' } : { state: 'ready', createTries: 0 };
  const clear = { ...next, attempts, paymentId: null, toAddress: null, xdr: null, hash: null, maxTime: null, txid: null, nonce: null };
  if (next.state === 'failed') await finish(db, row.id, 'signed', clear); else await move(db, ref, 'signed', clear);
  log('expired', { attempts });
  return { state: next.state, error: 'TX_EXPIRED', more: next.state === 'ready' };
}

// Déclarer la fin à Pi. Ne compte QUE si Pi confirme : terminé + vérifié + bon txid + paiement conforme.
async function stepComplete(db, ctx, ref, row) {
  let g = await pi(ctx, `/payments/${row.paymentId}`);                 // déjà terminé (réponse précédente perdue) ?
  let dto = g.status === 200 ? g.body : null;
  if (!dto?.status?.developer_completed) {
    const r = await pi(ctx, `/payments/${row.paymentId}/complete`, 'POST', { txid: row.txid });
    dto = r.status === 200 ? r.body : null;
    if (!dto?.status?.developer_completed) {                           // réponse perdue ou refus : relecture
      g = await pi(ctx, `/payments/${row.paymentId}`);
      dto = g.status === 200 ? g.body : null;
    }
  }
  if (!dto?.status?.developer_completed) {
    await ref.update({ lastError: 'COMPLETE_PENDING' });
    return { state: 'confirmed', error: 'COMPLETE_PENDING', more: false };
  }
  if (!validPayment(ctx, dto, row.id, { completed: true, row })) {     // terminé mais non vérifié / incohérent : jamais compté
    await ref.update({ lastError: 'NOT_VERIFIED' });
    return { state: 'confirmed', error: 'NOT_VERIFIED', more: false };
  }
  await finish(db, row.id, 'confirmed', { state: 'completed', completedAt: now(), verified: true, lastError: null }, { addr: row.toAddress });
  log('completed', { id: row.paymentId, txid: row.txid });
  return { state: 'completed', more: false };
}

// ── Action HTTP ───────────────────────────────────────────────────────────
const short = (a) => (a ? `${a.slice(0, 5)}…${a.slice(-4)}` : null);
const publicRow = (r) => ({ id: r.id, approved: r.approved === true, username: r.username, state: r.state, attempts: r.attempts || 0, wallet: short(r.toAddress), txid: r.txid ? `${r.txid.slice(0, 8)}…` : null, error: r.lastError || null, detail: r.lastDetail || null });

function reply(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

// Fermeture : journal serveur (étape seulement, aucune valeur) ; l'étape n'est donnée qu'à un utilisateur Pi authentifié
function closed(res, stage, extra = {}) {
  console.log('[a2u]', JSON.stringify({ evt: 'closed', stage, ...extra }));
  return reply(res, 503, { error: 'A2U_DISABLED', ...(stage ? { stage, ...extra } : {}) });
}

export async function a2uAction(req, res, action) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  const pre = preCheck(req);
  if (pre) { console.log('[a2u]', JSON.stringify({ evt: 'closed', stage: pre })); return reply(res, 503, { error: 'A2U_DISABLED' }); }   // anonyme : rien de plus
  if (await checkRateLimit(req, 'a2u', 90, 60, { failClosed: true })) return reply(res, 429, { error: 'RATE_LIMITED' });

  const user = await requirePiUser(req, res, { allowSandbox: true });
  if (!user) return;                                          // réponse d'erreur déjà envoyée
  const chk = a2uCheck(req);
  if (!chk.ctx) return closed(res, chk.stage, chk.missing ? { missing: chk.missing } : {});
  const ctx = chk.ctx;
  const db = getFirestore();
  let loaded;
  try { loaded = await loadConfig(db); } catch { return closed(res, 'FIRESTORE'); }
  if (!loaded.cfg) return closed(res, loaded.stage);          // interrupteur Firestore fermé / document absent
  const cfg = loaded.cfg;

  const name = user.username.toLowerCase();
  const isAdmin = cfg.adminUids.length ? cfg.adminUids.includes(user.uid) : cfg.admins.includes(name);   // UID vérifié préféré
  const role = isAdmin ? 'admin' : 'participant';
  const body_ = req.body || {};
  const target = typeof body_.uid === 'string' && UIDRE.test(body_.uid) ? body_.uid : null;

  try {
    if (action === 'a2u_join') {                              // inscription volontaire : consentement + lien commun ; aucun envoi
      if (await checkRateLimit(req, 'a2ujoin', 10, 3600, { failClosed: true }) || await checkRateLimit(req, 'a2ujoing', 60, 3600, { failClosed: true, global: true })) return reply(res, 429, { error: 'RATE_LIMITED' });
      const mine = await tests(db).doc(user.uid).get();
      if (!mine.exists) {                                     // nouvelle inscription : fenêtre, invitation, consentement, plafond
        if (!windowOpen(cfg)) return reply(res, 200, { role, state: 'closed', reason: 'WINDOW' });
        if ((await doneList(db)).length >= TARGET) return reply(res, 200, { role, state: 'closed', reason: 'FULL' });
        if (body_.consent !== true) return reply(res, 400, { error: 'CONSENT_REQUIRED' });
        if (cfg.invite && !sameSecret(body_.invite, cfg.invite)) return reply(res, 403, { error: 'INVITE_INVALID' });
        if ((await allTests(db)).length >= MAX_ROWS) return reply(res, 200, { role, state: 'closed', reason: 'FULL' });
      }
      await db.runTransaction(async (tx) => {
        const ref = tests(db).doc(user.uid);
        if (!(await tx.get(ref)).exists) tx.create(ref, { username: name, state: 'pending', approved: false, attempts: 0, consentAt: now(), consentVersion: CONSENT_VERSION, order: now(), createdAt: now(), updatedAt: now() });
      });
    }

    if (action === 'a2u_selftest') {                          // admin : la clé API Testnet est-elle acceptée par Pi ? (lecture seule, aucun paiement)
      if (!isAdmin) return reply(res, 403, { error: 'NOT_ALLOWED' });
      const r = await pi(ctx, '/payments/incomplete_server_payments');
      const k = ctx.apiKey;
      return reply(res, 200, { role, selftest: { piStatus: r.status, ok: r.status === 200, detail: piDetail(ctx, r.body), keyLength: k.length, keyHasWhitespace: k !== k.trim() || /\s/.test(k) } });
    }

    if (action === 'a2u_approve' || action === 'a2u_revoke') {   // admin uniquement, transactionnel
      if (!isAdmin) return reply(res, 403, { error: 'NOT_ALLOWED' });
      if (!target) return reply(res, 400, { error: 'UID_REQUIRED' });
      const out = await (action === 'a2u_approve' ? approve(db, target) : revoke(db, target));
      if (out !== 'OK') return reply(res, 409, { error: out });
      log(action === 'a2u_approve' ? 'approved' : 'revoked', { uid: target.slice(0, 6) });
    }

    if (action === 'a2u_advance') {                           // admin : une étape pour UN testeur choisi (ou reprise de l'actif)
      if (!isAdmin) return reply(res, 403, { error: 'NOT_ALLOWED' });
      const rows = await allTests(db);
      // Anomalie : arrêt complet, aucune nouvelle transaction avant décision humaine
      if (rows.some((r) => r.state === 'failed' && (BLOCKING.has(r.lastError) || r.cancelOk === false))) return reply(res, 200, { role, blocked: true, reason: 'ANOMALY' });
      const a = await activeRef(db).get();
      const activeId = a.exists ? a.data().uid : null;
      let row = activeId && rows.find((r) => r.id === activeId && !TERMINAL.has(r.state));
      if (activeId && !row) await releaseOrphan(db, activeId);   // conditionnel : ne touche jamais une réservation plus récente
      if (row && target && target !== row.id) return reply(res, 409, { error: 'ANOTHER_ACTIVE' });
      if (!row) {
        if ((await doneList(db)).length >= TARGET) return reply(res, 200, { role, done: true, reason: 'TARGET_REACHED' });
        if (!target) return reply(res, 400, { error: 'UID_REQUIRED' });                // jamais de choix automatique
        row = rows.find((r) => r.id === target);
        if (!row || row.state !== 'registered' || row.approved !== true) return reply(res, 409, { error: 'NOT_APPROVED' });   // jamais un inconnu
      }
      const fresh = await tests(db).doc(row.id).get();           // instantané frais : jamais d'étape sur un état périmé
      if (!fresh.exists) return reply(res, 200, { role, idle: true });
      const out = await stepOne(db, ctx, { id: row.id, ...fresh.data() });
      return reply(res, 200, { role, step: { id: row.id, username: row.username, ...out } });
    }

    // a2u_status (et fin de join / approve / revoke)
    const rows = await allTests(db), done = await doneList(db);
    const me = rows.find((r) => r.id === user.uid);
    const body = { role, state: me?.state || 'none', needsReauth: me?.lastError === 'WALLET_SCOPE' && !me?.paymentId, open: windowOpen(cfg), canJoin: !me && windowOpen(cfg) && rows.length < MAX_ROWS, done: done.length >= TARGET };
    if (isAdmin) {
      body.target = TARGET;
      body.maxApproved = MAX_APPROVED;
      body.validated = done.length;
      body.blocked = rows.some((r) => r.state === 'failed' && (BLOCKING.has(r.lastError) || r.cancelOk === false));
      body.rows = rows.sort((x, y) => (x.order || 0) - (y.order || 0)).map(publicRow);
    }
    return reply(res, 200, body);
  } catch (e) {
    console.error('[a2u] erreur interne', e?.name || 'Error');   // message non journalisé (pourrait citer des données)
    return reply(res, 500, { error: 'A2U_ERROR' });
  }
}
