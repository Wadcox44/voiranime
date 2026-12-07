/* VoirAnime — retour depuis une fiche vers la recherche ou le catalogue (même onglet).
   Mémorise uniquement un chemin interne validé et une position de défilement (sessionStorage). */
(function () {
  'use strict';

  const KEY = 'va_list_ctx';
  const LIST = /^\/(index(\.html)?|catalogue(\.html)?)?(\?[^#]{0,600})?$/;
  const DETAIL = /^\/anime(\.html)?$/;

  const FRESH_MS = 15000; // sans référent : seul un contexte tout juste enregistré est repris

  const valid = (c) => (c && typeof c.url === 'string' && LIST.test(c.url) ? c : null);
  const read = () => {
    try { return valid(JSON.parse(sessionStorage.getItem(KEY))); } catch (_) { return null; }
  };
  const drop = () => { try { sessionStorage.removeItem(KEY); } catch (_) {} };

  function referrerPath() {
    try {
      const r = new URL(document.referrer);
      return r.origin === location.origin ? r.pathname + r.search : '';
    } catch (_) { return ''; }
  }

  // Contexte propre à cette fiche (conservé dans son entrée d'historique) : jamais un ancien parcours.
  function detailContext() {
    const kept = valid(history.state?.vaCtx);
    if (kept) return kept;
    const from = referrerPath();
    const stored = read();
    let c = null;
    if (from && LIST.test(from)) c = { url: from, y: stored?.url === from ? stored.y : 0 };
    else if (from && DETAIL.test(from.split('?')[0])) c = stored;
    else if (!document.referrer && stored && Date.now() - stored.ts < FRESH_MS) c = stored;
    if (c) history.replaceState({ ...history.state, vaCtx: { url: c.url, y: c.y } }, '');
    else drop();
    return c;
  }
  const write = (c) => { try { sessionStorage.setItem(KEY, JSON.stringify(c)); } catch (_) {} };
  const here = () => location.pathname + location.search;

  // Texte traduit si le dictionnaire est chargé, sinon repli (français).
  window.VA_TXT = (key, fallback) => {
    const v = window.t ? window.t(key) : key;
    return v && v !== key ? v : fallback;
  };

  // Libellé du bouton Retour, aussi sur les pages sans dictionnaire (documents juridiques)
  const BACK = { fr: 'Retour', en: 'Back', es: 'Volver', de: 'Zurück' };
  function backLabel() {
    const v = window.t ? window.t('ux.back') : '';
    if (v && v !== 'ux.back') return v;
    let l = '';
    try { l = localStorage.getItem('VoirAnime_lang') || localStorage.getItem('va_lang') || ''; } catch (_) {}
    l = (l || document.documentElement.lang || navigator.language || 'fr').slice(0, 2).toLowerCase();
    return BACK[l] || BACK.fr;
  }

  let scroller = () => null; // conteneur défilant autre que la fenêtre (recherche de l'accueil)

  let goingBack = false; // retour demandé par le bouton : l'enregistrement de sortie doit le garder
  function save() {
    if (DETAIL.test(location.pathname)) {
      const c = valid(history.state?.vaCtx);
      if (c) write({ url: c.url, y: c.y, ts: Date.now(), back: goingBack });
      else drop();
      return;
    }
    if (!LIST.test(here())) return;
    const box = scroller();
    write({ url: here(), y: box ? box.scrollTop : window.scrollY, ts: Date.now() });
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

  // Contexte si la page est affichée par un retour (bouton Retour ou historique), sinon null.
  function returning() {
    const c = read();
    const type = performance.getEntriesByType('navigation')[0]?.type;
    return c && c.url === here() && (c.back || type === 'back_forward') ? c : null;
  }

  function addBackButton() {
    const ctx = detailContext();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'va-back-btn';
    btn.id = 'vaBackBtn';
    btn.textContent = '← ' + window.VA_TXT('ux.back', 'Retour');
    btn.addEventListener('click', () => {
      const from = referrerPath();
      if (from && LIST.test(from) && history.length > 1) { history.back(); return; }
      if (ctx) { goingBack = true; write({ url: ctx.url, y: ctx.y, ts: Date.now(), back: true }); }
      location.replace(ctx ? ctx.url : '/catalogue.html');
    });
    document.body.appendChild(btn);

    // En haut à gauche, juste sous la barre de navigation (hauteur variable selon l'écran)
    const nav = document.getElementById('navbar');
    if (!nav) return;
    const place = () => { btn.style.top = Math.max(nav.getBoundingClientRect().bottom, 0) + 8 + 'px'; };
    place();
    window.addEventListener('resize', place, { passive: true });
    window.addEventListener('scroll', place, { passive: true });
    if (window.ResizeObserver) new ResizeObserver(place).observe(nav);
  }

  // Retour par le cache de navigation : retirer le voile de transition resté affiché.
  // Bouton Retour commun à toutes les pages hors accueil (fiche : voir addBackButton, qui rétablit recherche et position).
  // Historique interne disponible : retour arrière du navigateur (recherche, filtres et défilement conservés). Sinon : accueil.
  const HOME = /^\/(index(\.html)?)?$/;
  const NO_BACK = /^\/(va-ctrl-9x|contact-modal|profile)(\.html)?$/;
  function addPageBack() {
    if (document.getElementById('vaBackBtn')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'va-back-btn';
    btn.id = 'vaBackBtn';
    btn.textContent = '← ' + backLabel();
    btn.addEventListener('click', () => {
      if (referrerPath() && history.length > 1) { history.back(); return; }
      location.assign('/');
    });
    if (!document.querySelector('link[href*="style.css"]')) {
      const st = document.createElement('style');
      st.textContent = '.va-back-btn{min-height:44px;padding:10px 18px;border-radius:24px;background:#1e293b;border:1px solid #334155;color:#e2e8f0;font:600 .85rem system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.45);cursor:pointer}';
      document.head.appendChild(st);
    }
    // Le bouton prend de la place dans la mise en page (aucun chevauchement) : une rangée réservée est insérée juste
    // après la barre de navigation. Barre fixe : le contenu est décalé par son propre remplissage ; la rangée ajoute
    // la hauteur nécessaire et le bouton, positionné dans le document (il défile avec la page), se place sous la barre.
    // Barre non fixe ou absente : le bouton est simplement dans le flux.
    const nav = document.getElementById('navbar') || document.querySelector('nav.c-navbar');
    const fixedNav = !!nav && getComputedStyle(nav).position === 'fixed';
    const row = document.createElement('div');
    row.className = 'va-back-row';
    row.style.cssText = fixedNav ? 'height:0;pointer-events:none' : 'padding:8px calc(12px + env(safe-area-inset-left,0px)) 4px;position:relative;z-index:5';
    btn.style.cssText = fixedNav
      ? 'position:absolute;left:calc(12px + env(safe-area-inset-left,0px));top:0;z-index:5;pointer-events:auto;cursor:pointer;max-width:calc(100vw - 24px)'
      : 'position:static;display:inline-flex;align-items:center;cursor:pointer;max-width:calc(100vw - 24px)';
    row.appendChild(btn);
    if (nav) nav.insertAdjacentElement('afterend', row);
    else (document.querySelector('main') || document.body).insertAdjacentElement('afterbegin', row);
    if (!fixedNav) return;
    // Haut du contenu réel : plus petit "top" parmi les éléments visibles portant du texte ou une image (l'ordre
    // du DOM ne suit pas toujours l'ordre visuel). Éléments absolus/fixes, transparents ou sans taille ignorés.
    const contentTop = () => {
      const host = row.nextElementSibling; if (!host) return null;
      const w = document.createTreeWalker(host, NodeFilter.SHOW_ELEMENT);
      let min = Infinity, seen = 0;
      for (let e = w.currentNode; e && seen < 1500; e = w.nextNode(), seen++) {
        const own = [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) || /^(IMG|INPUT|SELECT|BUTTON|VIDEO)$/i.test(e.tagName);
        if (!own) continue;
        const r = e.getBoundingClientRect(); if (r.width <= 0 || r.height <= 0) continue;
        const cs = getComputedStyle(e);
        if (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0 || cs.position === 'absolute' || cs.position === 'fixed') continue;
        if (r.top + window.scrollY < min) min = r.top + window.scrollY;
      }
      return Number.isFinite(min) ? min : null;
    };
    const place = () => {
      const navB = nav.offsetTop + nav.offsetHeight; // hauteur de mise en page : insensible au masquage de la barre au défilement
      btn.style.top = navB + 8 + 'px';
      row.style.height = '0px';
      const top0 = contentTop();
      row.style.height = (top0 === null ? 0 : Math.max(0, Math.ceil(navB + 8 + btn.offsetHeight + 12 - top0))) + 'px';
    };
    place();
    let raf = 0; const later = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(place); };
    window.addEventListener('resize', later, { passive: true });
    window.addEventListener('load', later);
    [300, 1200, 2500].forEach((ms) => setTimeout(later, ms)); // polices et textes traduits arrivés après le premier affichage
    if (window.ResizeObserver) { const ro = new ResizeObserver(later); ro.observe(nav); ro.observe(row.nextElementSibling || nav); }
    if (window.MutationObserver && row.nextElementSibling) new MutationObserver(later).observe(row.nextElementSibling, { childList: true, characterData: true, subtree: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(later);
  }

  window.addEventListener('pageshow', (e) => {
    goingBack = false;
    if (e.persisted) document.querySelectorAll('.page-transition-overlay').forEach((n) => n.remove());
  });
  window.addEventListener('pagehide', save);
  if (DETAIL.test(location.pathname)) document.addEventListener('DOMContentLoaded', addBackButton);
  else if (!HOME.test(location.pathname) && !NO_BACK.test(location.pathname)) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addPageBack);
    else addPageBack();
  }

  window.VA_NAV = Object.freeze({ save, restore, returning, setScroller: (fn) => { scroller = fn; } });
})();
