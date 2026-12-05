/* VoirAnime — accès navigateur aux données anime, via /api/jikan sur l'origine validée (js/env.js).
   Cache sessionStorage borné, requêtes identiques regroupées, concurrence limitée, 429 respecté.
   Aucun appel direct au fournisseur, aucun repli. */
(function () {
  'use strict';

  const PREFIX = 'va_anime_';
  const TTL_MS = 5 * 60 * 1000;
  const MAX_ENTRIES = 40;
  const MAX_ACTIVE = 3;
  const MAX_RETRY_S = 5;

  const inFlight = new Map();
  const waiting = [];
  let active = 0;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function readCache(endpoint) {
    try {
      const raw = sessionStorage.getItem(PREFIX + endpoint);
      if (!raw) return null;
      const { data, ts } = JSON.parse(raw);
      if (Date.now() - ts < TTL_MS) return data;
      sessionStorage.removeItem(PREFIX + endpoint);
    } catch (_) {}
    return null;
  }

  function writeCache(endpoint, data) {
    try {
      const keys = Object.keys(sessionStorage).filter((k) => k.startsWith(PREFIX));
      if (keys.length >= MAX_ENTRIES) keys.forEach((k) => sessionStorage.removeItem(k));
      sessionStorage.setItem(PREFIX + endpoint, JSON.stringify({ data, ts: Date.now() }));
    } catch (_) {}
  }

  async function limited(task) {
    if (active >= MAX_ACTIVE) await new Promise((r) => waiting.push(r));
    else active++;
    try { return await task(); }
    finally {
      const next = waiting.shift();
      if (next) next(); else active--;
    }
  }

  async function request(endpoint) {
    for (let attempt = 0; ; attempt++) {
      const res = await window.VA_ENV.fetch('/api/jikan?path=' + encodeURIComponent(endpoint));
      if (res.ok) return res.json();
      const retry = res.status === 429 ? Number(res.headers.get('Retry-After')) || 2 : 0;
      const again = attempt === 0 && (res.status === 429 ? retry <= MAX_RETRY_S : res.status >= 500);
      if (!again) throw new Error('HTTP ' + res.status);
      await sleep(retry ? retry * 1000 : 800);
    }
  }

  function get(endpoint) {
    const cached = readCache(endpoint);
    if (cached) return Promise.resolve(cached);
    if (inFlight.has(endpoint)) return inFlight.get(endpoint);
    const p = limited(() => request(endpoint))
      .then((data) => { writeCache(endpoint, data); return data; })
      .finally(() => inFlight.delete(endpoint));
    inFlight.set(endpoint, p);
    return p;
  }

  window.VA_DATA = Object.freeze({ get });

  // Charge une section seulement quand elle approche de l'écran (une seule fois).
  // Sans IntersectionObserver : chargement immédiat, comme avant.
  window.VA_NEAR = (element, load, margin = 600) => {
    if (!element || !('IntersectionObserver' in window)) return void load();
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      load();
    }, { rootMargin: margin + 'px 0px' });
    observer.observe(element);
  };
})();
