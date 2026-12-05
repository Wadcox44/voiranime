// api/_sharedCache.js — cache partagé FACULTATIF (Vercel Runtime Cache) pour le catalogue public.
// Préfixe "_" : pas une fonction Vercel. Désactivé tant que CATALOG_SHARED_CACHE n'est pas "true".
// Aucune donnée de compte ni texte de recherche. Toute panne ou lenteur est ignorée.

import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const TIMEOUT_MS = 300;
const MAX_ITEM = 2 * 1024 * 1024;      // limite du service
export const KEEP_SECONDS = 6 * 3600;  // au-delà d'1 h, servi seulement si le fournisseur échoue
const BREAK_AFTER = 3, BREAK_MS = 60000;

let client, failures = 0, openUntil = 0;
export const sharedStats = { reads: 0, hits: 0, writes: 0, readUnits: 0, writeUnits: 0, errors: 0 };

export const active = () => process.env.CATALOG_SHARED_CACHE === 'true'
  && ['preview', 'production'].includes(process.env.VERCEL_ENV)
  && Date.now() >= openUntil;

const units = (text) => Math.max(1, Math.ceil(text.length / 8192));
// Le paquet place la clé telle quelle dans l'URL du service : ni "/" ni "?" ni "&".
// Les entrées survivent aux déploiements : changer "va1" si le format change.
const name = (key) => `va1-${process.env.VERCEL_ENV}-${createHash('sha256').update(key).digest('hex')}`;

// Recherches libres : jamais partagées (texte saisi par la personne)
export const shareable = (key) => !/[?&]q=/.test(key);

async function store() {
  // hachage fait ici en SHA-256 (celui du paquet, 32 bits, n'exclut pas les collisions)
  client ??= import('@vercel/functions').then((m) => m.getCache({ keyHashFunction: (k) => k }));
  return client;
}

async function guarded(operation) {
  let timer;
  try {
    const result = await Promise.race([
      store().then(operation),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS); }),
    ]);
    failures = 0;
    return result;
  } catch (e) {
    sharedStats.errors++;
    if (++failures >= BREAK_AFTER) { openUntil = Date.now() + BREAK_MS; failures = 0; }
    console.warn('[shared-cache]', e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Retourne { value, ts } ou null
export async function sharedGet(key) {
  if (!active() || !shareable(key)) return null;
  sharedStats.reads++;
  const raw = await guarded((c) => c.get(name(key)));
  if (typeof raw !== 'string') { sharedStats.readUnits++; return null; }
  sharedStats.readUnits += units(raw);
  try {
    const item = JSON.parse(gunzipSync(Buffer.from(raw, 'base64'), { maxOutputLength: 4 * MAX_ITEM }));
    const age = Date.now() - item.ts;
    if (item.k !== key || !(age > -60000 && age < KEEP_SECONDS * 1000)) return null;
    sharedStats.hits++;
    return { value: item.v, ts: item.ts };
  } catch {
    return null;
  }
}

export async function sharedSet(key, value) {
  if (!active() || !shareable(key)) return;
  const raw = gzipSync(JSON.stringify({ k: key, ts: Date.now(), v: value })).toString('base64');
  if (raw.length > MAX_ITEM) return;
  sharedStats.writes++;
  sharedStats.writeUnits += units(raw);
  await guarded((c) => c.set(name(key), raw, { ttl: KEEP_SECONDS, name: 'catalogue' }));
}
