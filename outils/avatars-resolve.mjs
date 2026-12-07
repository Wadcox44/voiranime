#!/usr/bin/env node
// Contrôle complet du catalogue d'avatars auprès de Jikan : pour chaque identifiant, nom réel, image et séries.
// Sortie JSON sur stdout (aucune écriture, aucun secret). Lancé par .github/workflows/avatars-verify.yml ou à la main : node outils/avatars-resolve.mjs
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
// curl -4 : le fetch Node expire (ETIMEDOUT) sur les exécuteurs GitHub en IPv6
function get(url) { try { const o = execFileSync('curl', ['-4', '-sS', '-m', '12', '-w', '\n%{http_code}', url], { encoding: 'utf8' }); const i = o.lastIndexOf('\n'); return { status: Number(o.slice(i + 1)), body: o.slice(0, i) }; } catch (e) { return { status: 0, body: '', err: String(e.message).split('\n')[0].slice(0, 60) }; } }
const data = JSON.parse(fs.readFileSync(new URL('../data/avatars.json', import.meta.url), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ids = new Map();
for (const s of data.series) for (const [id, name] of s.chars) ids.set(id, { id, expected: name, series: s.name });
for (const id of data.legacy) if (!ids.has(id)) ids.set(id, { id, expected: '(ancien avatar)', series: '(legacy)' });
const BASES = ['https://api.tenrai.org/v1', 'https://api.jikan.moe/v4'];
const out = [];
let dead = 0;
for (const it of ids.values()) {
  let rec = { ...it, status: 'INJOIGNABLE' };
  const bases = dead >= 3 ? BASES.slice(1) : BASES;
  outer: for (const base of bases) {
    for (let t = 0; t < 2; t++) {
      const r = get(base + '/characters/' + it.id + '/full');
      if (!r.status) { rec.status = 'ERR ' + r.err; break; }
      if (r.status === 429) { await sleep(2500); continue; }
      if (r.status === 404) { rec.status = 'INTROUVABLE'; break outer; }
      if (r.status < 200 || r.status >= 300) { rec.status = 'HTTP ' + r.status; await sleep(1500); continue; }
      try {
        const j = JSON.parse(r.body).data;
        const img = j?.images?.jpg?.image_url || '';
        const m = img.match(/\/images\/characters\/(\d+\/\d+)\.jpg/);
        rec = { ...it, status: 'OK', via: base.split('/')[2], name: j.name, nameKanji: j.name_kanji || '', img: m ? m[1] : img, animes: (j.anime || []).slice(0, 4).map((a) => a.anime?.title) };
      } catch (e) { rec.status = 'JSON ' + e.message.slice(0, 40); continue; }
      break outer;
    }
  }
  // Nom différent de l'attendu (ou introuvable) : candidats par recherche, pour corriger l'identifiant
  const norm = (x) => String(x).toLowerCase().normalize('NFD').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1);
  const bad = rec.status !== 'OK' || !norm(it.expected).some((w) => norm(rec.name).includes(w)) || (it.series !== '(legacy)' && !(rec.animes || []).length);
  if (bad && it.series !== '(legacy)') {
    await sleep(700);
    const q = get(BASES[0] + '/characters?limit=6&order_by=favorites&sort=desc&q=' + encodeURIComponent(it.expected));
    try { rec.cands = JSON.parse(q.body).data.slice(0, 6).map((c) => ({ id: c.mal_id, name: c.name })); } catch (e) { rec.cands = 'ERR ' + q.status; }
    rec.flag = 'A CORRIGER';
  }
  dead = rec.status.startsWith('ERR') ? dead + 1 : 0;
  out.push(rec);
  await sleep(700);
}
console.log('@@RESULT@@' + JSON.stringify(out) + '@@END@@');
