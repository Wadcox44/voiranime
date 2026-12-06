// Garde-fou : clés de validation de domaine Pi séparées DEV (Testnet) / MAIN (Mainnet), sûres lors des merges.
// - /validation-key.txt est servi par réécriture selon l'hôte (vercel.json), JAMAIS par un fichier statique du même nom
//   (un fichier statique l'emporterait sur la réécriture et un merge dev→main écraserait la clé Mainnet).
// - La clé Mainnet est épinglée par empreinte : tout changement doit être délibéré (modifier MAIN_SHA256 ci-dessous).
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

const MAIN_SHA256 = 'a82eacf5152ea3643e92e3b37f1a25bc0855eb4a0643f05a9eafb6c32872ab38';          // empreinte de validation-key.main.txt (clé Mainnet, ne pas modifier sans raison)
const DEV_HOST = 'voiranime-git-dev-wadcoxs-projects.vercel.app';
const errors = [];
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8') : null);
const KEY = /^[0-9a-f]{128}\n$/;

if (existsSync('validation-key.txt')) errors.push('validation-key.txt (statique) ne doit pas exister : il masquerait la réécriture par hôte');
const main = read('validation-key.main.txt'), test = read('validation-key.testnet.txt');
if (!main || !KEY.test(main)) errors.push('validation-key.main.txt absent ou format invalide (128 hex + saut de ligne)');
if (!test || !KEY.test(test)) errors.push('validation-key.testnet.txt absent ou format invalide (128 hex + saut de ligne)');
if (main && test && main === test) errors.push('les clés Mainnet et Testnet sont identiques');
if (main && createHash('sha256').update(main).digest('hex') !== MAIN_SHA256) errors.push('la clé Mainnet a changé (empreinte différente) : modification non délibérée ?');

let rewrites = [];
try { rewrites = JSON.parse(readFileSync('vercel.json', 'utf8')).rewrites || []; } catch { errors.push('vercel.json illisible'); }
const rules = rewrites.filter((r) => r.source === '/validation-key.txt');
const [first, second] = rules;
const hostOk = first?.has?.length === 1 && first.has[0].type === 'host' && first.has[0].value === DEV_HOST;
if (rules.length !== 2 || !hostOk || first.destination !== '/validation-key.testnet.txt' || second.has || second.destination !== '/validation-key.main.txt')
  errors.push('réécritures attendues : (1) hôte DEV → /validation-key.testnet.txt, (2) défaut → /validation-key.main.txt, dans cet ordre');

if (errors.length) { console.error(errors.map((e) => '✗ ' + e).join('\n')); process.exit(1); }
console.log('Clés de validation : séparation DEV/MAIN conforme');
