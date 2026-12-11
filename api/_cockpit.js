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
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { requirePiUser } from './_auth.js';
import { checkRateLimit } from './_rateLimit.js';
import { envName, piSandboxEnabled, donationSwitchOpen } from './_env.js';

export const COCKPIT_ACTIONS = /^cockpit_(reset_(prepare|apply)|whoami|overview)$/;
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

// Configuration : administrateur reconnu par UID (jamais le pseudo). Lecture du tableau de bord = admin seul ; la remise à zéro exige en plus l'interrupteur.
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
function adminConfig(snap, adminUid) {
  const c = snap.exists ? snap.data() : null;
  if (!c) return null;
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && UID.test(x)).slice(0, MAX_LIST) : []);
  if (!list(c.adminUids).includes(adminUid)) return null;
  const since = typeof c.audienceSince === 'string' && DAY_RE.test(c.audienceSince) && !Number.isNaN(Date.parse(c.audienceSince)) ? c.audienceSince : null;
  return { resetEnabled: c.resetEnabled === true, targets: list(c.resettableUids), since };
}
function loadConfig(snap, adminUid) {
  const c = adminConfig(snap, adminUid);
  return c && c.resetEnabled ? { targets: c.targets } : null;
}

const pendingRef = (db, adminUid) => db.collection('admin_pending').doc(bind('admin', adminUid));

export async function cockpitAction(req, res, action) {
  if (req.method !== 'POST') return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (await checkRateLimit(req, 'cockpit', 30, 3600, { failClosed: true })) return reply(res, 429, { error: 'TOO_MANY_REQUESTS' });
  const me = await requirePiUser(req, res, { allowSandbox: true });
  if (!me) return;
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  if (action === 'cockpit_whoami' || action === 'cockpit_overview') return readOnly(req, res, action, me, body);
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

// ── Lecture seule : identité + tableau de bord ─────────────────────────────────────────────
const RANGES = new Set([7, 30]);
const COUNT_KEYS = ['visits', 'dau', 'dau_new', 'dau_ret', 'wau', 'mau', 'pv', 'sessions_ended', 'dur_sum', 'bounce', 'searches', 'login', 'dau_login', 'dur_ge10', 'dur_ge60', 'dur_ge300'];
const GROUPS = ['src', 'landing', 'av', 'fv', 'sq', 'cl'];
const DASH_TTL_MS = 60 * 1000;
const dashCache = new Map();
const num = (v) => (Number.isFinite(v) ? v : 0);
const ok = async (fn) => { try { return { ok: true, ...(await fn()) }; } catch { return { ok: false }; } };
const top = (o, n = 10) => Object.entries(o || {}).filter(([, v]) => num(v) > 0).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, n: v }));
const countOf = async (q) => num((await q.count().get()).data().count);
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);

async function readOnly(req, res, action, me, body) {
  const extra = action === 'cockpit_overview' ? ['days'] : [];
  if (Object.keys(body).some((k) => k !== 'action' && !extra.includes(k))) return reply(res, 400, { error: 'BAD_REQUEST' });
  try {
    const db = getFirestore();
    const cfg = adminConfig(await db.collection('config').doc('cockpit').get(), me.uid);
    if (action === 'cockpit_whoami') {
      // Chacun ne reçoit que SON identifiant, pour pouvoir le déclarer dans config/cockpit.adminUids (jamais celui d'un autre)
      return reply(res, 200, { admin: !!cfg, uid: me.uid, resetEnabled: !!cfg?.resetEnabled, resettable: cfg ? cfg.targets.length : 0, audienceSince: cfg?.since ?? null });
    }
    if (!cfg) return denied(res);
    const days = body.days === undefined ? 7 : body.days;
    if (!RANGES.has(days)) return reply(res, 400, { error: 'BAD_REQUEST' });
    const key = `${days}|${cfg.since || ''}`;
    const hit = dashCache.get(key);
    if (hit && Date.now() - hit.at < DASH_TTL_MS) return reply(res, 200, { ...hit.body, cached: true });
    const now = Date.now();
    const since = (ms) => Timestamp.fromMillis(now - ms);
    const D = 86400000;

    const accounts = await ok(async () => {
      const U = db.collection('users');
      const [total, new24h, new7d, new30d, active24h, active7d] = await Promise.all([
        countOf(U), countOf(U.where('firstSeenAt', '>=', since(D))), countOf(U.where('firstSeenAt', '>=', since(7 * D))), countOf(U.where('firstSeenAt', '>=', since(30 * D))),
        countOf(U.where('lastSeenAt', '>=', since(D))), countOf(U.where('lastSeenAt', '>=', since(7 * D)))]);
      return { total, new24h, new7d, new30d, active24h, active7d };
    });

    const audience = await ok(async () => {
      const list = [];
      for (let i = days - 1; i >= 0; i--) { const d = dayStr(now - i * D); if (!cfg.since || d >= cfg.since) list.push(d); }
      const snaps = await Promise.all(list.flatMap((d) => [0, 1, 2].map(async (s) => ({ d, doc: await db.collection('stats_daily').doc(`${d}_${s}`).get() }))));
      const per = new Map(list.map((d) => [d, {}])); const sums = {}; const groups = Object.fromEntries(GROUPS.map((g) => [g, {}]));
      const add = (o, k, v) => { o[k] = num(o[k]) + num(v); };
      let docs = 0;
      for (const { d, doc } of snaps) {
        if (!doc.exists) continue; docs++;
        const x = doc.data(); const day = per.get(d);
        for (const k of COUNT_KEYS) if (num(x[k])) { add(day, k, x[k]); add(sums, k, x[k]); }
        for (const g of GROUPS) if (x[g] && typeof x[g] === 'object') for (const [k, v] of Object.entries(x[g])) add(groups[g], k, v);
      }
      const ended = num(sums.sessions_ended);
      // État EFFECTIF de la collecte, lu dans la configuration (et non déduit de la présence de données) : fermée tant que enabled !== true
      let collection = { enabled: null, dailyCap: null };
      try { const c = (await db.collection('config').doc('analytics').get()); const v = c.exists ? c.data() : {};
        collection = { enabled: v.enabled === true, dailyCap: Number.isInteger(v.dailyCap) && v.dailyCap >= 0 && v.dailyCap <= 15000 ? v.dailyCap : 8000 }; } catch { /* état inconnu */ }
      return {
        collecting: docs > 0, collection, since: cfg.since,
        series: list.map((d) => ({ day: d, visits: num(per.get(d).visits), dau: num(per.get(d).dau), logins: num(per.get(d).login) })),
        totals: { visits: num(sums.visits), dau: num(sums.dau), dauNew: num(sums.dau_new), dauReturning: num(sums.dau_ret), logins: num(sums.login), searches: num(sums.searches),
          avgDurationSec: ended ? Math.round(num(sums.dur_sum) / ended) : null, pagesPerSession: ended ? Math.round((num(sums.pv) / ended) * 10) / 10 : null, bounceRate: ended ? Math.round((num(sums.bounce) / ended) * 100) : null },
        sources: top(groups.src), landing: top(groups.landing), topViews: top(groups.av), topFavorites: top(groups.fv), topSearches: top(groups.sq), clicks: top(groups.cl),
      };
    });

    const contacts = await ok(async () => {
      const C = db.collection('contacts');
      const [total, last7d, recent] = await Promise.all([countOf(C), countOf(C.where('sentAt', '>=', since(7 * D))), C.orderBy('sentAt', 'desc').limit(10).get()]);
      // Métadonnées seulement (le message n'est jamais conservé) : suivi = savoir qu'un message est arrivé, la réponse se fait par la boîte de réception
      return { total, last7d, recent: recent.docs.map((d) => { const v = d.data(); return { at: tm(v.sentAt), subject: typeof v.subject === 'string' ? v.subject.slice(0, 60) : null, priority: typeof v.priority === 'string' ? v.priority.slice(0, 20) : null }; }) };
    });

    const donations = await ok(async () => ({ open: await donationSwitchOpen(), received: await countOf(db.collection('donations')) }));

    const technical = { ok: true, environment: envName(), piSandbox: piSandboxEnabled(req), commit: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || null,
      firestore: accounts.ok || audience.ok || contacts.ok, resetEnabled: cfg.resetEnabled, resettable: cfg.targets.length, audienceSince: cfg.since };
    const out = { generatedAt: now, days, accounts, audience, contacts, donations, technical };
    if (dashCache.size > 8) dashCache.clear();
    dashCache.set(key, { at: now, body: out });
    return reply(res, 200, out);
  } catch {
    console.error('[cockpit] lecture indisponible');
    return reply(res, 503, { error: 'COCKPIT_UNAVAILABLE' });
  }
}
