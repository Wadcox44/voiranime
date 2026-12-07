// api/_cockpit.js — cockpit administrateur : remise à zéro INDIVIDUELLE de la bibliothèque d'un compte de test.
// Chargé à la demande par api/admin.js (aucune fonction Vercel supplémentaire). Préfixe "_" : pas une fonction.
// Garde-fous, tous obligatoires :
//   - identité Pi vérifiée côté serveur (jamais le secret admin) ET présente dans config/cockpit.adminUids (UID, pas pseudo) ;
//   - interrupteur config/cockpit.resetEnabled === true (absent ou autre valeur = fermé) ;
//   - cible dans la liste STRICTE config/cockpit.resettableUids (comptes de test ; jamais un compte quelconque) ;
//   - deux temps : « prepare » (aperçu + code de confirmation à usage unique, 2 min) puis « apply » (confirmation explicite) ;
//   - transaction : compte, pseudo, liste et document complet vérifiés au moment d'écrire ; rien d'autre n'est modifié ;
//   - journal minimal admin_audit (empreintes, compteurs ; ni pseudo, ni UID, ni contenu) ; sauvegarde à un seul emplacement.
// Ne touche jamais : abonnement, dons, firstSeenAt, avatar, compte, anciens favoris, autres comptes.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { requirePiUser } from './_auth.js';
import { checkRateLimit } from './_rateLimit.js';

export const COCKPIT_ACTIONS = /^cockpit_reset_(prepare|apply)$/;
const UID = /^[A-Za-z0-9_-]{6,128}$/;
const PSEUDO = /^[A-Za-z0-9_.\- ]{1,64}$/;
const CONFIRM = 'REMETTRE_A_ZERO';
const TTL_MS = 120 * 1000;
const MAX_LIST = 10;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const bind = (kind, id) => sha(`va-cockpit\0${kind}\0${id}`).slice(0, 16);
const tm = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : v ?? null);
const fp = (d) => sha(JSON.stringify(Object.keys(d).sort().map((k) => [k, tm(d[k])])));   // document complet, pas seulement json
const reply = (res, status, body) => { res.setHeader('Cache-Control', 'no-store'); return res.status(status).json(body); };
const denied = (res) => reply(res, 403, { error: 'NOT_ALLOWED' });   // même réponse pour tout refus d'autorisation : rien à énumérer

function counts(json) {
  let items; try { items = JSON.parse(json); } catch { return null; }
  if (!items || typeof items !== 'object' || Array.isArray(items)) return null;
  const l = Object.values(items);
  return { animes: l.length, favs: l.filter((i) => i && i.f).length, statuts: l.filter((i) => i && i.s).length, notes: l.filter((i) => i && i.r).length, visites: l.filter((i) => i && i.h).length };
}

function loadConfig(snap, adminUid) {
  const c = snap.exists ? snap.data() : null;
  if (!c || c.resetEnabled !== true) return null;
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && UID.test(x)).slice(0, MAX_LIST) : []);
  const admins = list(c.adminUids), targets = list(c.resettableUids);
  if (!admins.includes(adminUid)) return null;
  return { targets };
}

const pendingRef = (db, adminUid) => db.collection('admin_pending').doc(bind('admin', adminUid));

export async function cockpitAction(req, res, action) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (await checkRateLimit(req, 'cockpit', 30, 3600, { failClosed: true })) return reply(res, 429, { error: 'TOO_MANY_REQUESTS' });
  const me = await requirePiUser(req, res, { allowSandbox: true });
  if (!me) return;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const allowed = action === 'cockpit_reset_prepare' ? ['action', 'pseudo'] : ['action', 'pseudo', 'confirm', 'code'];
  if (Object.keys(body).some((k) => !allowed.includes(k))) return reply(res, 400, { error: 'BAD_REQUEST' });
  if (typeof body.pseudo !== 'string' || !PSEUDO.test(body.pseudo)) return reply(res, 400, { error: 'BAD_REQUEST' });

  try {
    const db = getFirestore();
    const cfg = loadConfig(await db.collection('config').doc('cockpit').get(), me.uid);
    if (!cfg) return denied(res);

    // Cible : pseudo exact, un seul compte, présent dans la liste stricte
    const found = await db.collection('users').where('piUsername', '==', body.pseudo).limit(2).get();
    if (found.docs.length === 0) return reply(res, 404, { error: 'TARGET_NOT_FOUND' });
    if (found.docs.length > 1) return reply(res, 409, { error: 'TARGET_AMBIGUOUS' });
    const targetUid = found.docs[0].id;
    if (!cfg.targets.includes(targetUid)) return reply(res, 403, { error: 'NOT_RESETTABLE' });
    const userRef = db.collection('users').doc(targetUid);
    const mainRef = userRef.collection('library').doc('main');

    if (action === 'cockpit_reset_prepare') {
      const lib = await mainRef.get();
      if (!lib.exists) return reply(res, 409, { error: 'NO_LIBRARY' });          // rien à remettre à zéro, rien à créer
      const c = counts(lib.data().json);
      if (!c) return reply(res, 409, { error: 'LIBRARY_UNREADABLE' });
      const code = randomBytes(6).toString('hex');
      await pendingRef(db, me.uid).set({ target: bind('target', targetUid), libFp: fp(lib.data()), codeHash: sha(code), expiresAt: Date.now() + TTL_MS });
      return reply(res, 200, { pseudo: body.pseudo, counts: c, code, expiresInSec: TTL_MS / 1000, confirm: CONFIRM,
        warning: 'Fermer toutes les sessions de ce compte avant de confirmer. Le compte, l\'ancienneté, l\'avatar, les dons et les anciens favoris ne sont pas modifiés.' });
    }

    // apply
    if (body.confirm !== CONFIRM || typeof body.code !== 'string' || !/^[0-9a-f]{12}$/.test(body.code)) return reply(res, 400, { error: 'CONFIRMATION_REQUIRED' });
    const result = await db.runTransaction(async (tx) => {
      const [pend, user, lib, conf] = await Promise.all([tx.get(pendingRef(db, me.uid)), tx.get(userRef), tx.get(mainRef), tx.get(db.collection('config').doc('cockpit'))]);
      if (!loadConfig(conf, me.uid)?.targets.includes(targetUid)) return { status: 403, body: { error: 'NOT_ALLOWED' } };   // droits relus au moment d'écrire
      const p = pend.exists ? pend.data() : null;
      if (!p || p.expiresAt < Date.now()) return { status: 409, body: { error: 'CODE_EXPIRED' } };
      const a = Buffer.from(sha(body.code)), b = Buffer.from(String(p.codeHash));
      if (a.length !== b.length || !timingSafeEqual(a, b) || p.target !== bind('target', targetUid)) return { status: 409, body: { error: 'CODE_INVALID' } };
      if (!user.exists || user.data().piUsername !== body.pseudo) return { status: 409, body: { error: 'TARGET_CHANGED' } };
      if (!lib.exists || fp(lib.data()) !== p.libFp) return { status: 409, body: { error: 'LIBRARY_CHANGED' } };       // nouvelle écriture depuis l'aperçu : recommencer
      const before = counts(lib.data().json);
      if (!before) return { status: 409, body: { error: 'LIBRARY_UNREADABLE' } };
      tx.delete(pendingRef(db, me.uid));                                                                              // usage unique
      tx.set(userRef.collection('library').doc('backup_reset'), { v: 1, json: lib.data().json, count: lib.data().count ?? before.animes, at: FieldValue.serverTimestamp() });   // un seul emplacement, relu par personne d'autre
      tx.set(mainRef, { v: 1, json: '{}', count: 0, updatedAt: FieldValue.serverTimestamp(), resetAt: FieldValue.serverTimestamp() });   // le document RESTE (sinon réimportation des anciens favoris)
      tx.set(db.collection('admin_audit').doc(), { at: FieldValue.serverTimestamp(), action: 'library_reset', admin: bind('admin', me.uid), target: bind('target', targetUid), before, ok: true });
      return { status: 200, body: { ok: true, before } };
    });
    return reply(res, result.status, result.body);
  } catch {
    console.error('[cockpit] indisponible');
    return reply(res, 503, { error: 'COCKPIT_UNAVAILABLE' });
  }
}
