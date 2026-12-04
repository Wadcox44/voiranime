/* VoirAnime — retour depuis une fiche vers la recherche ou le catalogue (même onglet).
   Mémorise uniquement un chemin interne validé et une position de défilement (sessionStorage). */
(function () {
  'use strict';

  const KEY = 'va_list_ctx';
  const LIST = /^\/(index(\.html)?|catalogue(\.html)?)?(\?[^#]{0,600})?$/;
  const DETAIL = /^\/anime(\.html)?$/;

  const read = () => {
    try {
      const c = JSON.parse(sessionStorage.getItem(KEY));
      return c && typeof c.url === 'string' && LIST.test(c.url) ? c : null;
    } catch (_) { return null; }
  };
  const write = (c) => { try { sessionStorage.setItem(KEY, JSON.stringify(c)); } catch (_) {} };
  const here = () => location.pathname + location.search;

  // Texte traduit si le dictionnaire est chargé, sinon repli (français).
  window.VA_TXT = (key, fallback) => {
    const v = window.t ? window.t(key) : key;
    return v && v !== key ? v : fallback;
  };

  let scroller = () => null; // conteneur défilant autre que la fenêtre (recherche de l'accueil)

  function save() {
    if (!LIST.test(here())) return;
    const box = scroller();
    write({ url: here(), y: box ? box.scrollTop : window.scrollY });
  }

  // À appeler après le rendu des résultats : restaure une seule fois, au retour.
  let restored = false;
  function restore() {
    const c = read();
    const type = performance.getEntriesByType('navigation')[0]?.type;
    if (restored || !c || c.url !== here() || !(c.back || type === 'back_forward')) return;
    restored = true;
    write({ url: c.url, y: c.y });
    requestAnimationFrame(() => {
      const box = scroller();
      (box || window).scrollTo(0, Number(c.y) || 0);
    });
  }

  function addBackButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'va-back-btn';
    btn.id = 'vaBackBtn';
    btn.textContent = '← ' + window.VA_TXT('ux.back', 'Retour');
    btn.addEventListener('click', () => {
      const c = read();
      let from = null;
      try {
        const r = new URL(document.referrer);
        if (r.origin === location.origin && LIST.test(r.pathname + r.search)) from = r;
      } catch (_) {}
      if (from && history.length > 1) { history.back(); return; }
      if (c) write({ ...c, back: true });
      location.replace(c ? c.url : '/catalogue.html');
    });
    document.body.appendChild(btn);
  }

  // Retour par le cache de navigation : retirer le voile de transition resté affiché.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) document.querySelectorAll('.page-transition-overlay').forEach((n) => n.remove());
  });
  window.addEventListener('pagehide', save);
  if (DETAIL.test(location.pathname)) document.addEventListener('DOMContentLoaded', addBackButton);

  window.VA_NAV = Object.freeze({ save, restore, setScroller: (fn) => { scroller = fn; } });
})();
