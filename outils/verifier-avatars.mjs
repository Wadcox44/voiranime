#!/usr/bin/env node
// Vérifie chaque personnage de data/avatars.json auprès de Jikan (MyAnimeList) : le nom attendu correspond-il à l'identifiant ?
// Usage : node outils/verifier-avatars.mjs            → rapport (aucune écriture)
//         node outils/verifier-avatars.mjs --retirer  → retire du catalogue les personnages introuvables ou dont le nom ne correspond pas, puis relancer scripts/avatars-build.mjs
// Réseau requis (api.jikan.moe) ; ~1 requête/seconde pour respecter la limite gratuite. Aucun secret, aucune écriture hors data/avatars.json.
import fs from 'node:fs';
const file = new URL('../data/avatars.json', import.meta.url);
const data = JSON.parse(fs.readFileSync(file, 'utf8'));
const norm = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let ko = 0, ok = 0;
for (const s of data.series) {
  for (const c of [...s.chars]) {
    const [id, expected] = c;
    let verdict = '', real = '';
    for (let t = 0; t < 3 && !verdict; t++) {
      try {
        const r = await fetch('https://api.jikan.moe/v4/characters/' + id);
        if (r.status === 429) { await sleep(2500); continue; }
        if (r.status === 404) { verdict = 'INTROUVABLE'; break; }
        if (!r.ok) { await sleep(1500); continue; }
        const j = (await r.json()).data;
        real = j?.name || '';
        const a = new Set(norm(expected)), b = new Set(norm(real));
        verdict = [...a].some((w) => b.has(w)) && j?.images?.jpg?.image_url ? 'OK' : 'NOM DIFFERENT';
      } catch { await sleep(1500); }
    }
    if (!verdict) verdict = 'INJOIGNABLE';
    if (verdict === 'OK') ok++; else ko++;
    console.log(`${verdict.padEnd(13)} ${s.name} #${id} attendu « ${expected} » — Jikan : « ${real} »`);
    if (process.argv.includes('--retirer') && (verdict === 'INTROUVABLE' || verdict === 'NOM DIFFERENT')) s.chars.splice(s.chars.findIndex((x) => x[0] === id), 1);
    await sleep(1100);
  }
}
console.log(`\n${ok} conformes, ${ko} à examiner.`);
if (process.argv.includes('--retirer')) {
  data.series = data.series.filter((s) => s.chars.length);
  fs.writeFileSync(file, JSON.stringify(data, null, 1) + '\n');
  console.log('data/avatars.json mis à jour : lancer ensuite  node scripts/avatars-build.mjs');
}
