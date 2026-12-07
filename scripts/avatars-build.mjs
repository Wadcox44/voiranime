// Génère api/_avatar-data.js (serveur) et js/avatar-data.js (navigateur) depuis data/avatars.json. --check : vérifie qu'ils sont à jour.
import fs from 'node:fs';
const src = JSON.parse(fs.readFileSync(new URL('../data/avatars.json', import.meta.url), 'utf8'));
const seen = new Set();
for (const s of src.series) {
  if (!/^[a-z0-9]+$/.test(s.key) || typeof s.name !== 'string' || !s.chars.length) throw new Error('série invalide : ' + s.key);
  for (const [id, name, img] of s.chars) {
    if (img !== undefined && !/^\d{1,3}\/\d{1,9}$/.test(img)) throw new Error('image invalide pour ' + id + ' : ' + img);
    if (!Number.isInteger(id) || id <= 0 || id >= 10_000_000 || typeof name !== 'string' || !name) throw new Error('personnage invalide : ' + id);
    if (seen.has(id)) throw new Error('identifiant en double : ' + id);
    seen.add(id);
  }
}
const series = src.series.map((s) => ({ key: s.key, name: s.name, chars: s.chars.map(([id, name, img]) => (img ? { id, name, img } : { id, name })) }));
const ids = [...new Set([...series.flatMap((s) => s.chars.map((c) => c.id)), ...src.legacy])];
const banner = '// GÉNÉRÉ par scripts/avatars-build.mjs depuis data/avatars.json — ne pas modifier à la main.\n';
const server = banner + `export const AVATAR_SERIES = Object.freeze(${JSON.stringify(series)});\n// Identifiants acceptés par le serveur : catalogue + anciens choix déjà enregistrés\nexport const AVATAR_IDS = Object.freeze(${JSON.stringify(ids)});\n`;
const client = banner + `window.VA_AVATARS = Object.freeze({ series: ${JSON.stringify(series)}, ids: ${JSON.stringify(ids)}, img: function (id) { for (var i = 0; i < this.series.length; i++) for (var j = 0; j < this.series[i].chars.length; j++) { var c = this.series[i].chars[j]; if (c.id === id && c.img) return 'https://cdn.myanimelist.net/images/characters/' + c.img + '.jpg'; } return ''; } });\n`;
const out = [['../api/_avatar-data.js', server], ['../js/avatar-data.js', client]];
let bad = 0;
for (const [p, text] of out) {
  const f = new URL(p, import.meta.url);
  if (process.argv.includes('--check')) { if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== text) { console.error('périmé : ' + p); bad++; } }
  else fs.writeFileSync(f, text);
}
if (process.argv.includes('--check')) { console.log(bad ? 'KO' : 'OK : données avatars à jour (' + ids.length + ' identifiants, ' + series.length + ' séries)'); process.exit(bad ? 1 : 0); }
console.log('généré : ' + ids.length + ' identifiants, ' + series.length + ' séries');
