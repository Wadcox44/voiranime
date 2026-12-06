// api/_env.js — configuration d'environnement (serveur). Préfixe "_" : pas une fonction Vercel.
// Refus par défaut : tout service dont la configuration est absente ou invalide
// est bloqué avant tout appel externe ou accès aux données.

import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const PRODUCTION_ORIGIN = 'https://voir-anime.vercel.app';
const PROJECTS = { production: 'voir-anime', development: 'voiranime-dev' };

// Paiements : désactivés en dur tant qu'ils ne sont pas sécurisés.
// Aucune variable d'environnement ne permet de les activer.
export const PAYMENTS = Object.freeze({ subscriptions: false, donations: false });

// Services coupés pour la bêta : aucune variable d'environnement ne les réactive.
// Le code est conservé ; réactivation après sécurisation et tests.
export const FEATURES = Object.freeze({ premium: false, notifications: false, admin: false, contact: true, a2u: true });  // a2u : dispositif Testnet temporaire — passer à false (ou retirer api/_a2u.js) pour le supprimer

// Services autorisés par environnement, avec les variables qu'ils exigent
const SERVICES = {
  data:          { envs: ['production', 'development'], vars: [] },
  premium:       { envs: ['production'], vars: [] },
  admin:         { envs: ['production'], vars: ['ADMIN_SECRET'] },
  contact:       { envs: ['production', 'development'], vars: ['RESEND_API_KEY'] },
  notifications: { envs: ['production'], vars: ['CRON_SECRET'] },
  email:         { envs: ['production'], vars: ['RESEND_API_KEY'] },
  // Test A2U Testnet temporaire : Preview dev uniquement, jamais en production. PI_APP_* n'est jamais lue.
  a2u:           { envs: ['development'], vars: ['PI_A2U_ENABLED', 'PI_TESTNET_API_KEY', 'PI_TESTNET_WALLET', 'PI_A2U_WALLET_SEED'] },
};

export function envName() {
  const { VERCEL_ENV, VERCEL_GIT_COMMIT_REF } = process.env;
  if (VERCEL_ENV === 'production' && VERCEL_GIT_COMMIT_REF === 'main') return 'production';
  if (VERCEL_ENV === 'preview' && VERCEL_GIT_COMMIT_REF === 'dev') return 'development';
  return null;
}

// Origine de l'application courante, ou null (jamais de repli vers la production)
// Domaine .pi : accepté seulement une fois le domaine récupéré ET PI_DOMAIN_ACTIVE=true (production uniquement).
// Une origine exacte, jamais un motif : rien d'autre n'est élargi.
const PI_DOMAIN_ORIGIN = 'https://voiranime.pi';
// Origines acceptées par cette instance (annoncées au navigateur par /api/environment)
export function allowedOrigins() {
  const o = appOrigin();
  return o ? [o, ...(originAllowed(PI_DOMAIN_ORIGIN) ? [PI_DOMAIN_ORIGIN] : [])] : [];
}

export function originAllowed(origin) {
  if (!origin) return false;
  if (origin === appOrigin()) return true;
  return envName() === 'production' && process.env.PI_DOMAIN_ACTIVE === 'true' && origin === PI_DOMAIN_ORIGIN;
}

export function appOrigin() {
  const env = envName();
  if (env === 'production') return PRODUCTION_ORIGIN;
  if (env === 'development' && process.env.VERCEL_BRANCH_URL) {
    return `https://${process.env.VERCEL_BRANCH_URL}`;
  }
  return null;
}

function firebaseCredentials() {
  const expected = PROJECTS[envName()];
  const { FIREBASE_PROJECT_ID: projectId, FIREBASE_CLIENT_EMAIL: clientEmail,
          FIREBASE_PRIVATE_KEY: key } = process.env;
  if (!expected || projectId !== expected || !key) return null;
  if (!clientEmail?.endsWith(`@${expected}.iam.gserviceaccount.com`)) return null;
  return { projectId, clientEmail, privateKey: key.replace(/\\n/g, '\n') };
}

export function serviceAllowed(service) {
  if (FEATURES[service] === false) return false;
  const rule = SERVICES[service];
  return !!rule
    && rule.envs.includes(envName())
    && rule.vars.every((v) => !!process.env[v])
    && firebaseCredentials() !== null;
}

// Seule adresse admise pour le test Sandbox (alias stable de la branche dev, aussi dans js/env.js)
const SANDBOX_HOST = 'voiranime-git-dev-wadcoxs-projects.vercel.app';

// Test Pi Sandbox : Preview de la branche dev uniquement, fermé sauf PI_SANDBOX_ENABLED=true,
// avec Firebase de développement vérifié. La requête doit être servie sous l'alias stable
// (en-tête Host, utilisé par Vercel pour le routage ; x-forwarded-host ignoré).
// Restriction de routage, pas une authentification. Sans effet en production.
export function piSandboxEnabled(req) {
  return envName() === 'development'
    && process.env.PI_SANDBOX_ENABLED === 'true'
    && appOrigin() === `https://${SANDBOX_HOST}`
    && req?.headers?.host === SANDBOX_HOST
    && serviceAllowed('data');
}

// Dons volontaires uniquement (les abonnements n'ont plus aucune route de paiement).
// Production : fermé tant que PAYMENTS.donations est faux ; clé et portefeuille Mainnet.
// DEV : Sandbox ouvert ET PI_DONATIONS_SANDBOX=true ; variables Testnet distinctes,
// la clé Mainnet n'y est jamais lue. Retourne null = refus.
export function donationContext(req, { finalize = false } = {}) {
  // finalize : terminer un don déjà approuvé par nous. Ne dépend d'aucun interrupteur d'ouverture ;
  // ne sert jamais à créer ni à approuver (voir pi-complete : exige une trace d'approbation).
  let sandbox = false;
  if (envName() === 'production') {
    if (!finalize && (!PAYMENTS.donations || process.env.PI_DONATIONS_ENABLED !== 'true')) return null;
  } else {
    if (!piSandboxEnabled(req) || (!finalize && process.env.PI_DONATIONS_SANDBOX !== 'true')) return null;
    sandbox = true;
  }
  const apiKey = process.env[sandbox ? 'PI_TESTNET_API_KEY' : 'PI_APP_API_KEY'];
  const wallet = process.env[sandbox ? 'PI_TESTNET_WALLET' : 'PI_APP_WALLET'];   // adresse publique attendue
  if (!apiKey || !wallet || !serviceAllowed('data')) return null;
  return { sandbox, apiKey, wallet, network: sandbox ? 'Pi Testnet' : 'Pi Network' };
}

// Interrupteur d'urgence : document Firestore config/donations { enabled: true }. Absent, illisible
// ou autre valeur = FERMÉ. Cache mémoire 30 s (5 s après une erreur) : coupure effective en moins d'une minute.
const SWITCH_TTL_MS = 30000, SWITCH_ERROR_TTL_MS = 5000;
let switchState = { open: false, until: 0 };
export function resetDonationSwitch() { switchState = { open: false, until: 0 }; }
export async function donationSwitchOpen() {
  if (Date.now() < switchState.until) return switchState.open;
  try {
    ensureFirebase();
    const doc = await getFirestore().collection('config').doc('donations').get();
    switchState = { open: doc.exists && doc.data()?.enabled === true, until: Date.now() + SWITCH_TTL_MS };
  } catch {
    console.error('[donation] Interrupteur illisible : dons fermés');
    switchState = { open: false, until: Date.now() + SWITCH_ERROR_TTL_MS };
  }
  return switchState.open;
}

// Initialise Firebase (lève si la configuration est invalide)
function ensureFirebase() {
  if (!getApps().length) initializeApp({ credential: cert(firebaseCredentials()) });
}

// À appeler en tête de handler : initialise Firebase ou répond 503
export function requireService(res, service) {
  if (serviceAllowed(service)) {
    try {
      ensureFirebase();
      return true;
    } catch {
      console.error('[env] Initialisation Firebase impossible');
    }
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(503).json({ error: 'SERVICE_DISABLED', service });
  return false;
}
