/* VoirAnime — configuration d'environnement (navigateur).
   Production : origine exacte. Preview dev : confirmée par le serveur de la même
   origine (/api/environment). Tout le reste est isolé, sans repli vers la production. */
(function () {
  'use strict';

  const PRODUCTION_ORIGIN = 'https://voir-anime.vercel.app';

  const origin = window.location.origin;
  const isProduction = origin === PRODUCTION_ORIGIN;

  // Paiements désactivés tant qu'ils ne sont pas sécurisés (voir aussi api/_env.js)
  const payments = Object.freeze({ subscriptions: false, donations: false });

  const pi = Object.freeze({
    enabled: isProduction,   // DEV : inactif tant que non validé
    sandbox: false,          // Mainnet (domaine de production uniquement)
  });

  // Ancienne identité locale non vérifiée : invalidée
  try { window.localStorage.removeItem('pi_user'); } catch {}

  let resolved = null;
  let piReady = false;
  function resolveOrigin() {
    if (isProduction) return Promise.resolve(origin);
    resolved = resolved || window.fetch(origin + '/api/environment', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => (d && d.name === 'development' && d.origin === origin ? origin : null))
      .catch(() => null);
    return resolved;
  }

  window.VA_ENV = Object.freeze({
    isProduction,
    payments,
    pi,

    // Requête API en URL absolue (Pi Browser), uniquement vers une origine validée
    async fetch(path, options) {
      const paymentOff = path.startsWith('/api/pi-') && !(payments.subscriptions && payments.donations);
      const apiOrigin = path.startsWith('/api/') && !paymentOff ? await resolveOrigin() : null;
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
