/* VoirAnime — configuration d'environnement (navigateur).
   Production : origine exacte. Preview dev : confirmée par le serveur de la même
   origine (/api/environment). Tout le reste est isolé, sans repli vers la production. */
(function () {
  'use strict';

  const PRODUCTION_ORIGIN = 'https://voir-anime.vercel.app';
  // Seule adresse admise pour le test Pi Sandbox (voir aussi api/_env.js)
  const SANDBOX_ORIGIN = 'https://voiranime-git-dev-wadcoxs-projects.vercel.app';

  // Domaine .pi : même application servie sous cette origine (le serveur ne l'accepte que s'il est actif :
  // /api/environment la liste alors dans allowedOrigins). Sans effet tant que le domaine n'est pas servi.
  const PI_DOMAIN_ORIGIN = 'https://voiranime.pi';
  const origin = window.location.origin;
  const isProduction = origin === PRODUCTION_ORIGIN || origin === PI_DOMAIN_ORIGIN;

  // Paiements désactivés tant qu'ils ne sont pas sécurisés (voir aussi api/_env.js)
  const payments = Object.freeze({ subscriptions: false, donations: false });

  // Bêta gratuite : offres et contenus Premium masqués (code conservé ; aucun droit accordé)
  const premium = false;
  // Duels reportés : menu et page masqués, code conservé (remettre à true pour les rétablir)
  const duel = false;
  const root = window.document && window.document.documentElement;
  if (root && root.classList) {
    if (!premium) root.classList.add('va-no-premium');
    if (!duel) root.classList.add('va-no-duel');
    root.classList.add('va-no-donations');   // retiré seulement si le serveur confirme l'ouverture
  }

  // Production : Mainnet. Ailleurs : inactif, sauf test Sandbox confirmé par le serveur DEV.
  let pi = Object.freeze({ enabled: isProduction, sandbox: false });

  // Ancienne identité locale non vérifiée : invalidée
  try { window.localStorage.removeItem('pi_user'); } catch {}

  // Dons : ouverts seulement si le serveur le confirme (interrupteur Firestore lu côté serveur).
  // Production : réponse mémorisée 60 s dans la session ; toute erreur = fermé.
  let serverDonations = false;
  const donationsOn = () => serverDonations;
  const openDonations = () => { serverDonations = true; root?.classList?.remove('va-no-donations'); };

  let resolved = null;
  let piReady = false;
  let prodState = null;
  function productionState() {
    prodState = prodState || (async () => {
      try {
        const c = JSON.parse(window.sessionStorage.getItem('va_env_state') || 'null');
        if (c && Date.now() - c.t < 60000) return c.open === true;
      } catch {}
      let open = false;
      try {
        const r = await window.fetch(origin + '/api/environment', { cache: 'no-store' });
        const d = r.ok ? await r.json() : null;
        const here = !!d && (d.origin === origin || (Array.isArray(d.allowedOrigins) && d.allowedOrigins.includes(origin)));
        open = !!d && d.name === 'production' && here && d.piDonations === true;
      } catch {}
      try { window.sessionStorage.setItem('va_env_state', JSON.stringify({ t: Date.now(), open })); } catch {}
      return open;
    })().then((open) => { if (open) openDonations(); return open; });
    return prodState;
  }
  function resolveOrigin() {
    if (isProduction) return Promise.resolve(origin);
    resolved = resolved || window.fetch(origin + '/api/environment', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || d.name !== 'development' || d.origin !== origin) return null;
        if (origin === SANDBOX_ORIGIN && d.piSandbox === true) {
          pi = Object.freeze({ enabled: true, sandbox: true });
          if (d.piDonations === true) openDonations();
        }
        return origin;
      })
      .catch(() => null);
    return resolved;
  }

  if (!duel && /^\/duel(\.html)?$/.test(window.location.pathname)) window.location.replace('/');
  if (isProduction) productionState();

  window.VA_ENV = Object.freeze({
    isProduction,
    payments,
    premium,
    duel,
    get donations() { return donationsOn(); },
    get pi() { return pi; },

    // Configuration Pi définitive (attend la confirmation du serveur hors production)
    resolvePi() {
      return isProduction ? productionState().then(() => pi) : resolveOrigin().then(() => pi);
    },

    // Requête API en URL absolue (Pi Browser), uniquement vers une origine validée
    async fetch(path, options) {
      let apiOrigin = path.startsWith('/api/') ? await resolveOrigin() : null;
      if (isProduction && path.startsWith('/api/pi-')) await productionState();
      // Dons fermés : plus aucun nouveau paiement (approbation refusée), mais la finalisation d'un don déjà
      // approuvé reste possible (le serveur refuse tout paiement qu'il n'a pas lui-même approuvé).
      if (path.startsWith('/api/pi-') && !donationsOn() && !path.startsWith('/api/pi-complete')) apiOrigin = null;
      if (!apiOrigin) throw new Error('API désactivée dans cet environnement');
      return window.fetch(apiOrigin + path, options);
    },

    initPi() {
      if (!pi.enabled || typeof window.Pi === 'undefined') return false;
      if (!piReady) window.Pi.init({ version: '2.0', sandbox: pi.sandbox });
      piReady = true;
      return true;
    },
  });
})();
