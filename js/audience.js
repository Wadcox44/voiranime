// js/audience.js — mesure d'audience agrégée de VoirAnime. Aucun cookie, aucun identifiant de visiteur,
// aucune adresse IP ni donnée de profil : le navigateur n'envoie que des événements anonymes et trois drapeaux
// « première visite du jour / de la semaine / du mois » calculés localement. Le serveur n'incrémente que des compteurs.
// Respecte « Ne pas me suivre » (DNT), le Global Privacy Control et un refus mémorisé (VA_AUDIENCE.optOut()).
(function () {
  'use strict';
  if (window.VA_AUDIENCE) return;

  // Tant que l'information des visiteurs (page Confidentialité) n'est pas validée, la production ne mesure rien.
  const PRODUCTION_ENABLED = false;

  const OPT = 'va_stats_off';
  const KEY = 'va_a';                                   // { l: dernier jour, w: semaine, m: mois, f: premier jour }
  const SESSION = 'va_a_s', PEND = 'va_a_p', NAV = 'va_a_n';
  const PAGES = ['index', 'catalogue', 'anime', 'news', 'favorites', 'history', 'ratings', 'profile', 'soutenir', 'contact', 'engagement', 'visited', 'watching', 'duel'];
  const store = (s, k, v) => { try { return v === undefined ? s.getItem(k) : (v === null ? s.removeItem(k) : s.setItem(k, v)); } catch { return null; } };

  const env = window.VA_ENV;
  const dnt = navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl === true;
  const off = () => dnt || store(localStorage, OPT) === '1' || !env || (env.isProduction && !PRODUCTION_ENABLED);

  const page = (() => { const m = /([^/]+?)(?:\.html)?$/.exec(location.pathname.replace(/\/$/, '')); const n = m ? m[1] : 'index'; return PAGES.includes(n) ? n : (location.pathname === '/' ? 'index' : null); })();

  // Provenance : PiNet (page affichée dans un cadre dont l'ancêtre est pinet.com), Pi Browser, sinon web
  function source() {
    try {
      if (window.parent !== window) {
        const a = location.ancestorOrigins && location.ancestorOrigins[0];
        const ref = document.referrer || '';
        if (/(^|\.)pinet\.com(\/|$|:)/i.test((a || ref).replace(/^https?:\/\//, ''))) return 'pinet';
        if (/PiBrowser/i.test(navigator.userAgent)) return 'pibrowser';
        return 'web';
      }
    } catch {}
    return /PiBrowser/i.test(navigator.userAgent) ? 'pibrowser' : 'web';
  }
  const src = source();

  function week(d) {                                    // semaine ISO (UTC)
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    t.setUTCDate(t.getUTCDate() + 4 - (t.getUTCDay() || 7));
    const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return t.getUTCFullYear() + 'W' + Math.ceil(((t - y) / 86400000 + 1) / 7);
  }
  const now = new Date();
  const today = now.toISOString().slice(0, 10), thisWeek = week(now), thisMonth = today.slice(0, 7);

  function send(body, beacon) {
    if (off()) return;
    try {
      // Départ de la page : sendBeacon est le seul envoi fiable ; même origine que la page (validée par env.js)
      if (beacon && navigator.sendBeacon) {
        if (navigator.sendBeacon(location.origin + '/api/admin', new Blob([JSON.stringify({ action: 'hit', src, ...body })], { type: 'application/json' }))) return;
      }
      env.fetch('/api/admin', { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'hit', src, ...body }) }).catch(() => {});
    } catch {}
  }

  // Drapeaux de première visite (calculés ici, jamais envoyés comme dates ni identifiants)
  function flags() {
    let s = null; try { s = JSON.parse(store(localStorage, KEY) || 'null'); } catch {}
    const f = {
      nd: !s || s.l !== today, nw: !s || s.w !== thisWeek, nm: !s || s.m !== thisMonth,
      ret: !!s && !!s.f && s.f < today,
    };
    store(localStorage, KEY, JSON.stringify({ f: (s && s.f) || today, l: today, w: thisWeek, m: thisMonth }));
    return f;
  }

  // Une visite par onglet : la 1re page de la session envoie « visit » ; les suivantes cumulent localement
  let visible = 0, since = document.visibilityState === 'visible' ? Date.now() : 0, ended = false;
  function start() {
    if (off() || !page) return;
    if (store(sessionStorage, SESSION) !== '1') {
      store(sessionStorage, SESSION, '1');
      send({ t: 'visit', page, ...flags() });
    }
    store(sessionStorage, NAV, null);
  }
  const pend = () => { try { return JSON.parse(store(sessionStorage, PEND) || '{"dur":0,"pv":0}'); } catch { return { dur: 0, pv: 0 }; } };
  function flush(final) {
    if (off() || ended) return;
    if (since) { visible += Date.now() - since; since = 0; }
    const p = pend(); p.dur += Math.round(visible / 1000); p.pv += 1; visible = 0;
    // Navigation interne : on garde le cumul pour la page suivante (une seule écriture par visite)
    if (store(sessionStorage, NAV) === '1' && !final) { store(sessionStorage, PEND, JSON.stringify(p)); return; }
    store(sessionStorage, PEND, null); ended = true;
    send({ t: 'end', dur: Math.min(p.dur, 3600), pv: Math.min(p.pv, 100) }, true);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { if (since) { visible += Date.now() - since; since = 0; } }
    else { since = Date.now(); ended = false; }
  });
  addEventListener('pagehide', () => flush(false));
  document.addEventListener('click', (e) => {            // lien interne : navigation dans le site (pas une sortie)
    const a = e.target && e.target.closest && e.target.closest('a[href]');
    if (a && a.origin === location.origin && !a.target) store(sessionStorage, NAV, '1');
  }, true);

  // Connexion Pi : compte comme « actif connecté » une fois par jour et par navigateur
  document.addEventListener('va:auth', (e) => {
    if (e.detail && e.detail.state === 'signed_in' && !off()) {
      let s = null; try { s = JSON.parse(store(localStorage, KEY + 'l') || 'null'); } catch {}
      const nd = !s || s !== today; store(localStorage, KEY + 'l', JSON.stringify(today));
      if (nd) send({ t: 'login', nd: true });
    }
  });

  // Favoris : variation d'un seul élément entre deux états de la bibliothèque (jamais le contenu de la liste)
  let favs = null, favMode = null;
  document.addEventListener('va:library', () => {
    if (off() || !window.VALib) return;
    let ids; try { ids = new Set(JSON.parse(window.VALib.getItem('VoirAnime_favs') || '[]').map((f) => String(f.id))); } catch { return; }
    const mode = window.VALib.mode;
    if (favs && favMode === mode) {
      const added = [...ids].filter((x) => !favs.has(x)), removed = [...favs].filter((x) => !ids.has(x));
      if (added.length + removed.length === 1) send({ t: 'fav', id: Number(added[0] || removed[0]), on: added.length === 1 });
    }
    favs = ids; favMode = mode;
  });

  window.VA_AUDIENCE = Object.freeze({
    view(id) { if (/^\d{1,7}$/.test(String(id))) send({ t: 'view', id: Number(id) }); },
    search(q) { if (typeof q === 'string' && q.trim().length >= 2) send({ t: 'search', q: q.slice(0, 80) }); },
    click(platform) { send({ t: 'click', p: String(platform) }); },
    optOut() { store(localStorage, OPT, '1'); [KEY, KEY + 'l'].forEach((k) => store(localStorage, k, null)); },
    optIn() { store(localStorage, OPT, null); },
    get active() { return !off(); },
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
