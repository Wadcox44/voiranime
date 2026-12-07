#!/usr/bin/env node
// Contrôle complet du catalogue d'avatars auprès de Jikan : pour chaque identifiant, nom réel, image et séries.
// Sortie JSON sur stdout (aucune écriture, aucun secret). Lancé par .github/workflows/avatars-verify.yml ou à la main : node outils/avatars-resolve.mjs
import fs from 'node:fs';
const data = JSON.parse(fs.readFileSync(new URL('../data/avatars.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ids = new Map();
for (const s of data.series) for (const [id, name] of s.chars) ids.set(id, { id, expected: name, series: s.name });
for (const id of data.legacy) if (!ids.has(id)) ids.set(id, { id, expected: '(ancien avatar)', series: '(legacy)' });
const out = [];
for (const it of ids.values()) {
  let rec = { ...it, status: 'INJOIGNABLE' };
  for (let t = 0; t < 4; t++) {
    try {
      const r = await fetch('https://api.jikan.moe/v4/characters/' + it.id + '/full');
      if (r.status === 429) { await sleep(2500); continue; }
      if (r.status === 404) { rec.status = 'INTROUVABLE'; break; }
      if (!r.ok) { rec.status = 'HTTP ' + r.status; await sleep(1500); continue; }
      const j = (await r.json()).data;
      const img = j?.images?.jpg?.image_url || '';
      const m = img.match(/\/images\/characters\/(\d+\/\d+)\.jpg/);
      rec = { ...it, status: 'OK', name: j.name, nameKanji: j.name_kanji || '', img: m ? m[1] : img, animes: (j.anime || []).slice(0, 4).map((a) => a.anime?.title) };
      break;
    } catch (e) { rec.status = 'ERR ' + (e.cause?.code || e.message); await sleep(1500); }
  }
  out.push(rec);
  await sleep(1000);
}
console.log('@@RESULT@@' + JSON.stringify(out) + '@@END@@');
