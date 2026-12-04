// Génère js/i18n-dict.js depuis locales/ (aucun réseau). `--check` : contrôle seul, sans écriture.
import fs from 'node:fs';

const LANGS = ['fr', 'en', 'es', 'de'];
const FILES = ['common', 'navigation', 'anime', 'user'];
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, ''));

const dict = Object.fromEntries(LANGS.map(l => [l, Object.assign({}, ...FILES.map(f => read(`locales/${l}/${f}.json`)))]));
// locales/ui.json : { clé: [fr, en, es, de] }, prioritaire
for (const [key, values] of Object.entries(read('locales/ui.json'))) {
  LANGS.forEach((l, i) => { dict[l][key] = values[i]; });
}

const problems = [];
const keys = [...new Set(LANGS.flatMap(l => Object.keys(dict[l])))].sort();
const holes = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
for (const k of keys) {
  for (const l of LANGS) if (!String(dict[l][k] || '').trim()) problems.push(`${l}: clé absente ${k}`);
  if (new Set(LANGS.map(l => holes(dict[l][k]))).size > 1) problems.push(`variables différentes : ${k}`);
}
const sources = fs.readdirSync('.').concat(fs.readdirSync('js').map(f => `js/${f}`))
  .filter(f => /\.(html|js)$/.test(f) && f !== 'js/i18n-dict.js');
for (const f of sources) {
  const text = fs.readFileSync(f, 'utf8');
  const used = [
    ...text.matchAll(/data-i18n(?:-[a-z-]+)?="([a-z0-9_]+\.[\w.]+)"/g),
    ...text.matchAll(/(?<![\w.])(?:t|window\.t|VA_TXT|text)\(\s*['"]([a-z0-9_]+\.[\w.]+)['"]/g),
  ];
  for (const [, k] of used) if (!keys.includes(k)) problems.push(`${f}: clé inconnue ${k}`);
}

const sorted = Object.fromEntries(LANGS.map(l => [l, Object.fromEntries(keys.map(k => [k, dict[l][k]]))]));
const output = `// Fichier généré par scripts/i18n-build.mjs — ne pas modifier à la main.\nwindow.VA_DICT = ${JSON.stringify(sorted)};\n`;

if (process.argv.includes('--check')) {
  const current = fs.existsSync('js/i18n-dict.js') ? fs.readFileSync('js/i18n-dict.js', 'utf8') : '';
  if (current !== output) problems.push('js/i18n-dict.js n’est pas à jour');
} else {
  fs.writeFileSync('js/i18n-dict.js', output);
}
console.log(`${keys.length} clés × ${LANGS.length} langues, ${problems.length} problème(s)`);
if (problems.length) { console.error([...new Set(problems)].join('\n')); process.exit(1); }
