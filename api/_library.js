// api/_library.js — bibliothèque personnelle (favoris, statuts, notes, historique). Préfixe "_" : pas une fonction Vercel.
// Un document borné par compte : users/{uid}/library/main. uid fourni par le serveur uniquement.
// Ne lit ni ne modifie jamais abonnement, plan ou droits.

import { FieldValue } from 'firebase-admin/firestore';
import { safeText, safeUrl } from './_animeProvider.js';

export const LIMIT = 500;          // animés distincts par compte (bêta)
export const HISTORY_LIMIT = 50;   // visites récentes conservées
const MAX_BYTES = 700 * 1024;      // marge sous la limite Firestore de 1 Mio
const VISIT_REPEAT_MS = 10 * 60 * 1000;
const STATUSES = ['watching', 'completed', 'planToWatch'];

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (obj, keys) => Object.keys(obj).every((k) => keys.includes(k));
const validId = (v) => Number.isInteger(v) && v > 0 && v <= 10_000_000;
const int = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : 0);

function cleanMeta(meta) {
  if (!isObject(meta)) return {};
  const out = {};
  if (typeof meta.title === 'string' && meta.title) out.t = safeText(meta.title.slice(0, 200));
  if (typeof meta.img === 'string' && meta.img.length <= 500 && safeUrl(meta.img)) out.i = meta.img;
  if (int(meta.episodes, 100000)) out.e = meta.episodes;
  if (int(meta.duration, 1000)) out.d = meta.duration;
  if (Array.isArray(meta.genres)) {
    // Les pages enregistrent des identifiants de genre (nombres) ou des noms
    const g = meta.genres.filter((x) => (typeof x === 'string' && x) || (Number.isInteger(x) && x > 0)).slice(0, 8)
      .map((x) => (typeof x === 'string' ? safeText(x.slice(0, 30)) : x));
    if (g.length) out.g = g;
  }
  return out;
}

// Requête strictement validée, ou null
export function parseRequest(body) {
  if (!isObject(body)) return null;
  if (body.action === 'library' || body.action === 'clearHistory') {
    return only(body, ['action']) ? { action: body.action } : null;
  }
  if (body.action !== 'update' || !only(body, ['action', 'id', 'fav', 'status', 'rating', 'visit', 'meta'])) return null;
  const { id, fav, status, rating, visit, meta } = body;
  if (!validId(id)) return null;
  if (fav !== undefined && typeof fav !== 'boolean') return null;
  if (visit !== undefined && typeof visit !== 'boolean') return null;
  if (status !== undefined && status !== null && !STATUSES.includes(status)) return null;
  if (rating !== undefined && rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 10)) return null;
  if ([fav, status, rating, visit].every((v) => v === undefined)) return null;
  if (meta !== undefined && (!isObject(meta) || JSON.stringify(meta).length > 2000)) return null;
  return { action: 'update', id, fav, status, rating, visit, meta: cleanMeta(meta) };
}

const used = (item) => !!(item.f || item.s || item.r || item.h);

function trimHistory(items) {
  const visited = Object.keys(items).filter((k) => items[k].h).sort((a, b) => items[b].h - items[a].h);
  const removed = [];
  for (const k of visited.slice(HISTORY_LIMIT)) {
    delete items[k].h;
    if (!used(items[k])) { delete items[k]; removed.push(Number(k)); }
  }
  return removed;
}

// Applique une modification ; retourne { changed, removed } ou { full: true }
function apply(items, op, now) {
  const key = String(op.id);
  const current = items[key];
  const adds = op.fav === true || op.status || op.rating || op.visit === true;
  const removed = [];
  if (!current) {
    if (!adds) return { changed: false, removed };
    if (Object.keys(items).length >= LIMIT) {
      // Une simple visite peut céder sa place à une plus récente, jamais un favori, statut ou note
      const oldest = Object.keys(items).filter((k) => !items[k].f && !items[k].s && !items[k].r)
        .sort((a, b) => (items[a].h || 0) - (items[b].h || 0))[0];
      if (!oldest) return op.fav === true || op.status || op.rating ? { full: true } : { changed: false, removed };
      delete items[oldest];
      removed.push(Number(oldest));
    }
  }
  const item = { ...current, ...op.meta };
  if (op.fav === true) item.f = current?.f || now;
  if (op.fav === false) delete item.f;
  if (op.status === null) { delete item.s; delete item.sa; }
  else if (op.status && op.status !== current?.s) { item.s = op.status; item.sa = now; }
  if (op.rating === null) delete item.r;
  else if (op.rating) item.r = op.rating;
  if (op.visit === false) delete item.h;
  if (op.visit === true && !(current?.h && now - current.h < VISIT_REPEAT_MS)) item.h = now;

  if (!used(item)) { delete items[key]; removed.push(op.id); return { changed: !!current, removed }; }
  const changed = JSON.stringify(item) !== JSON.stringify(current);
  items[key] = item;
  removed.push(...trimHistory(items));
  return { changed: changed || removed.length > 0, removed };
}

// Anciens favoris serveur (users/{uid}/favorites) : repris à la création, jamais modifiés
async function legacyItems(userRef) {
  const items = {};
  const snap = await userRef.collection('favorites').limit(LIMIT).get();
  for (const doc of snap.docs) {
    const data = doc.data() || {};
    const id = Number(data.animeId ?? doc.id);
    if (!validId(id)) continue;
    items[id] = { ...cleanMeta({ title: data.title, img: data.img }), f: data.addedAt?.toMillis?.() || Date.now() };
  }
  return items;
}

const parse = (doc) => JSON.parse(doc.data().json);

// Retourne { status, body }
export async function handleLibrary(db, uid, request) {
  const userRef = db.collection('users').doc(uid);
  const ref = userRef.collection('library').doc('main');
  const first = await ref.get();
  const legacy = first.exists ? null : await legacyItems(userRef);
  const limits = { limit: LIMIT, historyLimit: HISTORY_LIMIT };

  if (request.action === 'library' && (first.exists || !Object.keys(legacy).length)) {
    return { status: 200, body: { items: first.exists ? parse(first) : {}, ...limits } };
  }

  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    const items = doc.exists ? parse(doc) : { ...legacy };
    const write = () => {
      const json = JSON.stringify(items);
      if (Buffer.byteLength(json) > MAX_BYTES) return false;
      tx.set(ref, { v: 1, json, count: Object.keys(items).length, updatedAt: FieldValue.serverTimestamp() });
      return true;
    };
    const full = { status: 409, body: { error: 'LIBRARY_FULL', ...limits } };

    if (request.action === 'library') {
      if (!doc.exists && !write()) return full;
      return { status: 200, body: { items, ...limits } };
    }
    if (request.action === 'clearHistory') {
      for (const k of Object.keys(items)) { delete items[k].h; if (!used(items[k])) delete items[k]; }
      if (!write()) return full;
      return { status: 200, body: { items, ...limits } };
    }
    const result = apply(items, request, Date.now());
    if (result.full) return full;
    if ((result.changed || !doc.exists) && !write()) return full;
    return { status: 200, body: { id: request.id, item: items[request.id] || null, removed: result.removed } };
  });
}
