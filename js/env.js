/* VoirAnime — configuration d'environnement (navigateur).
   Production : origine exacte. Preview dev : confirmée par le serveur de la même
   origine (/api/environment). Tout le reste est isolé, sans repli vers la production. */
(function () {
  'use strict';

  const PRODUCTION_ORIGIN = 'https://voir-anime.vercel.app';
  // Seule adresse admise pour le test Pi Sandbox (voir aussi api/_env.js)
  const SANDBOX_ORIGIN = 'https://voiranime-git-dev-wadcoxs-projects.vercel.app';

  const origin = window.location.origin;
  const isProduction = origin === PRODUCTION_ORIGIN;

  // Paiements désactivés tant qu'ils ne sont pas sécurisés (voir aussi api/_env.js)
  const payments = Object.freeze({ subscriptions: false, donations: false });

  // Bêta gratuite : offres et contenus Premium masqués (code conservé ; aucun droit accordé)
  const premium = false;
  const root = window.document && window.document.documentElement;
  if (root && root.classList) {
    if (!premium) root.classList.add('va-no-premium');
    if (!payments.donations) root.classList.add('va-no-donations');
  }

  // Production : Mainnet. Ailleurs : inactif, sauf test Sandbox confirmé par le serveur DEV.
  let pi = Object.freeze({ enabled: isProduction, sandbox: false });

  // Ancienne identité locale non vérifiée : invalidée
  try { window.localStorage.removeItem('pi_user'); } catch {}

  // Dons : flag en dur en production ; en Sandbox DEV, seulement si le serveur le confirme
  let sandboxDonations = false;
  const donationsOn = () => (isProduction ? payments.donations : sandboxDonations);

  let resolved = null;
  let piReady = false;
  function resolveOrigin() {
    if (isProduction) return Promise.resolve(origin);
    resolved = resolved || window.fetch(origin + '/api/environment', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!d || d.name !== 'development' || d.origin !== origin) return null;
        if (origin === SANDBOX_ORIGIN && d.piSandbox === true) {
          pi = Object.freeze({ enabled: true, sandbox: true });
          if (d.piDonations === true) {
            sandboxDonations = true;
            root?.classList?.remove('va-no-donations');
          }
        }
        return origin;
      })
      .catch(() => null);
    return resolved;
  }

  window.VA_ENV = Object.freeze({
    isProduction,
    payments,
    premium,
    get donations() { return donationsOn(); },
    get pi() { return pi; },

    // Configuration Pi définitive (attend la confirmation du serveur hors production)
    resolvePi() {
      return isProduction ? Promise.resolve(pi) : resolveOrigin().then(() => pi);
    },

    // Requête API en URL absolue (Pi Browser), uniquement vers une origine validée
    async fetch(path, options) {
      let apiOrigin = path.startsWith('/api/') ? await resolveOrigin() : null;
      if (path.startsWith('/api/pi-') && !donationsOn()) apiOrigin = null;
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
