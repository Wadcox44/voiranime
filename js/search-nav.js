/* Loupe de recherche commune aux pages publiques (M24-A2).
   Réutilise le composant et les styles de la barre de l'accueil (.search-container / .search-toggle / .search-expand)
   et le mécanisme existant : la recherche s'ouvre sur index.html?q=… (résultats gérés par main.js).
   Catalogue : la loupe place le curseur dans sa propre barre de recherche (pas de doublon).
   Ni appel réseau ni stockage ici. */
(function () {
  'use strict';
  if (document.getElementById('searchToggle')) return;           // accueil : composant d'origine
  var tx = function (k, f) { try { var v = window.t && window.t(k); return v && v !== k ? v : f; } catch (e) { return f; } };
  var IS_CATALOGUE = !!document.getElementById('catSearchInput');
  var ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>';

  function build() {
    var host = document.querySelector('.navbar .nav-right') || document.querySelector('.c-navbar-spacer');
    if (!host || host.querySelector('.va-nav-search')) return;
    var box = document.createElement('div');
    box.className = 'search-container va-nav-search';
    var btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'search-toggle'; if (!IS_CATALOGUE) btn.setAttribute('aria-expanded', 'false');   // catalogue : la loupe ne déplie rien
    btn.innerHTML = ICON + '<span class="search-toggle-label"></span>';
    box.appendChild(btn);
    var expand, input, clear;
    if (!IS_CATALOGUE) {
      expand = document.createElement('div'); expand.className = 'search-expand'; expand.setAttribute('role', 'search');
      input = document.createElement('input'); input.type = 'text'; input.maxLength = 100; input.autocomplete = 'off'; input.spellcheck = false;
      input.setAttribute('enterkeyhint', 'search');
      clear = document.createElement('button'); clear.type = 'button'; clear.className = 'search-clear'; clear.textContent = '✕';
      expand.appendChild(input); expand.appendChild(clear); box.appendChild(expand);
      clear.addEventListener('click', function () { input.value = ''; close(); });
    }
    function labels() {
      var l = tx('x.search', 'Search');
      btn.setAttribute('aria-label', l);
      btn.querySelector('.search-toggle-label').textContent = tx('nav.search', l);
      if (clear) clear.setAttribute('aria-label', tx('search.clear', 'Clear'));
      if (input) { input.placeholder = tx('search.placeholder', 'Title, genre, character…'); input.setAttribute('aria-label', l); }
    }
    function open() { expand.classList.add('active'); btn.setAttribute('aria-expanded', 'true'); input.focus(); }
    function close() { if (!expand) return; expand.classList.remove('active'); btn.setAttribute('aria-expanded', 'false'); btn.focus(); }
    function go() {
      var q = input.value.replace(/\s+/g, ' ').trim().slice(0, 100).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1');   // demi-paires Unicode retirées (encodeURIComponent lèverait une erreur)
      if (q.length < 2) { input.focus(); return; }
      var lang = ''; try { var u = new URLSearchParams(location.search).get('lang'); if (u && /^(fr|en|es|de)$/.test(u)) lang = '&lang=' + u; } catch (e) {}
      if (q.length < 2) { input.focus(); return; }
      try { location.href = 'index.html?q=' + encodeURIComponent(q) + lang; } catch (e) { input.focus(); }
    }
    btn.addEventListener('click', function () {
      if (IS_CATALOGUE) {
        var c = document.getElementById('catSearchInput');
        c.scrollIntoView({ block: 'center', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
        c.focus({ preventScroll: true }); return;
      }
      if (expand.classList.contains('active')) close(); else open();
    });
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); go(); }
        else if (e.key === 'Escape') { input.value = ''; close(); }
      });
    }
    host.insertBefore(box, host.firstChild);
    labels();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build); else build();
})();
