// js/library.js — bibliothèque personnelle. Invité : localStorage de l'appareil (comme avant).
// Compte Pi : données du serveur, gardées en mémoire de la page uniquement, jamais mélangées à l'invité.
(function () {
  'use strict';
  if (window.VALib) return;

  const KEYS = { favs: 'VoirAnime_favs', history: 'VoirAnime_history', ratings: 'VoirAnime_ratings', watch: 'VoirAnime_watchStatus' };
  const ARRAY = [KEYS.favs, KEYS.history];
  const PREF = 'va_pi_connected';       // voir pi-auth.js : préférence sans identité
  const LIMIT = 500;
  const HISTORY_LIMIT = 50;
  const TIMEOUT = 15000;

  // Défense en profondeur : certaines pages insèrent titres et images en HTML
  const cleanText = (v) => String(v).replace(/</g, '‹').replace(/>/g, '›').replace(/"/g, '”');
  const cleanImg = (v) => (typeof v === 'string' && /^https:\/\/[^\s"'<>`\\]+$/.test(v) ? v : '');
  // Rendu : les listes (surtout locales) contiennent des textes externes. On échappe à
  // l'affichage, sans jamais réécrire les données enregistrées.
  const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[&<>"']/g, (c) => ENTITIES[c]) : '');
  window.VASafe = Object.freeze({
    esc,
    img: (v) => esc(cleanImg(v)),
    id: (v) => encodeURIComponent(typeof v === 'string' || typeof v === 'number' ? v : ''),
  });
  const titleOf = (v, id) => (v.t ? cleanText(v.t) : `Anime #${Number(id)}`);
  // Action volontaire (à ne pas perdre) ; une visite automatique reste « au mieux »
  const explicit = (op) => !(op.visit === true && op.fav === undefined && op.status === undefined && op.rating === undefined);

  const prefOn = () => { try { return localStorage.getItem(PREF) === '1'; } catch { return false; } };
  const local = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const parse = (raw, key) => {
    try { const v = JSON.parse(raw); if (v && typeof v === 'object') return v; } catch {}
    return ARRAY.includes(key) ? [] : {};
  };

  let mode = prefOn() ? 'pending' : 'guest';  // guest | pending | account | error
  // Évite d'afficher des compteurs à zéro avant la première validation (pi-auth.js prend le relais).
  if (mode === 'pending') document.documentElement.classList.add('va-lib-pending');
  document.addEventListener('va:library', () => { if (mode !== 'pending') document.documentElement.classList.remove('va-lib-pending'); });
  let confirmed = {};                          // éléments confirmés par le serveur
  let queue = [];                              // modifications pas encore confirmées
  let early = [];                              // visites faites avant la fin de la connexion
  let generation = 0;                          // ignore les réponses d'une session fermée
  let sending = false;
  let loading = false;
  let failures = 0;            // actions volontaires non enregistrées
  let waiters = [];            // navigation ou déconnexion en attente d'enregistrement
  let reconcile = false;       // résultat inconnu : relire le serveur

  const pending = () => queue.some(explicit);
  function settleWaiters(ok) {
    waiters.splice(0).forEach((w) => w.resolve(ok === undefined ? w.mark === failures : ok));
  }

  const emit = () => document.dispatchEvent(new CustomEvent('va:library', { detail: { mode } }));
  const emitSoon = () => setTimeout(emit, 0);

  /* ── Vue : confirmé + modifications en attente ── */
  function applyOp(items, op) {
    if (op.action === 'clearHistory') {
      for (const k of Object.keys(items)) { items[k] = { ...items[k] }; delete items[k].h; }
      return;
    }
    const m = op.meta || {};
    const item = { ...items[op.id] };
    if (m.title) item.t = m.title;
    if (m.img) item.i = m.img;
    if (m.episodes) item.e = m.episodes;
    if (m.duration) item.d = m.duration;
    if (m.genres) item.g = m.genres;
    if (op.fav === true) item.f = item.f || op.at;
    if (op.fav === false) delete item.f;
    if (op.status === null) { delete item.s; delete item.sa; }
    else if (op.status) { item.s = op.status; item.sa = op.at; }
    if (op.rating === null) delete item.r;
    else if (op.rating) item.r = op.rating;
    if (op.visit === true) item.h = op.at;
    if (op.visit === false) delete item.h;
    if (item.f || item.s || item.r || item.h) items[op.id] = item;
    else delete items[op.id];
  }

  function view() {
    const items = { ...confirmed };
    queue.forEach((op) => applyOp(items, op));
    return items;
  }

  function shape(key) {
    const list = Object.entries(view());
    if (key === KEYS.favs) {
      return list.filter(([, v]) => v.f).sort((a, b) => b[1].f - a[1].f)
        .map(([id, v]) => ({ id: Number(id), title: titleOf(v, id), img: cleanImg(v.i) }));
    }
    if (key === KEYS.history) {
      return list.filter(([, v]) => v.h).sort((a, b) => b[1].h - a[1].h).slice(0, HISTORY_LIMIT)
        .map(([id, v]) => ({ id: Number(id), title: titleOf(v, id), img: cleanImg(v.i), progress: 0, genres: (v.g || []).map((g) => (typeof g === 'string' ? cleanText(g) : g)), ts: v.h }));
    }
    if (key === KEYS.ratings) return Object.fromEntries(list.filter(([, v]) => v.r).map(([id, v]) => [id, v.r]));
    return Object.fromEntries(list.filter(([, v]) => v.s).map(([id, v]) => [id, {
      status: v.s, title: titleOf(v, id), img: cleanImg(v.i), episodes: v.e || 0, duration: v.d || 0, addedAt: v.sa || 0,
    }]));
  }

  /* ── Traduire l'écriture d'une page en modifications élément par élément ── */
  const metaOf = (e) => {
    const out = {};
    if (typeof e.title === 'string') out.title = e.title.slice(0, 200);
    if (typeof e.img === 'string' && e.img.startsWith('https://') && e.img.length <= 500) out.img = e.img;
    const episodes = parseInt(e.episodes, 10);
    const duration = parseInt(e.duration, 10);
    if (episodes > 0) out.episodes = episodes;
    if (duration > 0 && duration <= 1000) out.duration = duration;
    if (Array.isArray(e.genres)) out.genres = e.genres.map((g) => (typeof g === 'object' ? g?.name : g)).filter(Boolean).slice(0, 8);
    return out;
  };

  function diff(key, prev, next) {
    const ops = [];
    const add = (id, change) => { const n = Number(id); if (Number.isInteger(n) && n > 0) ops.push({ action: 'update', id: n, ...change }); };
    if (ARRAY.includes(key)) {
      const before = new Map(prev.map((e) => [Number(e.id), e]));
      const after = new Set(next.map((e) => Number(e.id)));
      if (key === KEYS.favs) {
        next.filter((e) => !before.has(Number(e.id))).forEach((e) => add(e.id, { fav: true, meta: metaOf(e) }));
        before.forEach((_, id) => { if (!after.has(id)) add(id, { fav: false }); });
        return ops;
      }
      const visits = next.filter((e) => !before.has(Number(e.id)) || (e.ts || 0) > (before.get(Number(e.id)).ts || 0));
      // Une visite raccourcit la liste de la page : ce n'est pas une suppression
      if (visits.length) visits.forEach((e) => add(e.id, { visit: true, meta: metaOf(e) }));
      else if (!next.length && prev.length > 1) ops.push({ action: 'clearHistory' });
      else before.forEach((_, id) => { if (!after.has(id)) add(id, { visit: false }); });
      return ops;
    }
    const value = (v) => (key === KEYS.watch ? v?.status : v);
    for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      if (value(prev[id]) === value(next[id])) continue;
      if (key === KEYS.ratings) add(id, { rating: next[id] ?? null });
      else add(id, next[id] ? { status: next[id].status, meta: metaOf(next[id]) } : { status: null });
    }
    return ops;
  }

  /* ── Envoi au serveur, une modification à la fois ── */
  async function call(body) {
    const abort = new AbortController();
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error('TIMEOUT')); }, TIMEOUT);
    });
    const send = (async () => {
      const res = await window.piAuth.authFetch('/api/account', {
        method: 'POST', cache: 'no-store', signal: abort.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data) throw Object.assign(new Error('LIBRARY'), { code: data?.error || res.status });
      return data;
    })();
    try { return await Promise.race([send, late]); } finally { clearTimeout(timer); }
  }

  async function flush() {
    if (sending) return;
    sending = true;
    const mine = generation;
    let problem = null;
    let saved = false;
    while (mine === generation && mode === 'account' && (queue.length || reconcile)) {
      if (!queue.length) {
        reconcile = false;
        try { const data = await call({ action: 'library' }); if (mine === generation) confirmed = data.items || {}; } catch {}
        continue;
      }
      const op = queue[0];
      const { at, ...body } = op;
      try {
        const data = await call(body);
        if (mine !== generation) break;
        if (data.items) confirmed = data.items;
        else {
          (data.removed || []).forEach((id) => delete confirmed[id]);
          if (data.item) confirmed[data.id] = data.item;
          else delete confirmed[data.id];
        }
        queue.shift();
        if (explicit(op)) saved = true;
        if (data.removed?.length) emit();
      } catch (e) {
        if (mine !== generation) break;
        queue.shift();   // modification abandonnée : l'écran revient à l'état confirmé
        if (e.code !== 'LIBRARY_FULL') reconcile = true;
        if (explicit(op)) { failures++; problem = e.code === 'LIBRARY_FULL' ? 'lib.full' : 'lib.save_failed'; }
        emit();
      }
      if (!pending()) settleWaiters();
    }
    if (mine !== generation) return;
    sending = false;
    if (mode !== 'account') return;
    if (problem) notice(problem, 8000);
    else if (saved) notice('lib.saved', 2500);
    emit();
  }

  function enqueue(op) {
    queue.push({ at: Date.now(), ...op });
    if (explicit(op)) notice('lib.saving');
    flush();
  }

  async function load() {
    if (loading) return;
    loading = true;
    const mine = ++generation;
    sending = false;
    queue = [];
    reconcile = false;
    confirmed = {};
    mode = 'pending';
    try {
      const data = await call({ action: 'library' });
      if (mine !== generation) return;
      confirmed = data.items || {};
      mode = 'account';
      notice(null);
      early.splice(0).forEach(enqueue);
    } catch {
      if (mine !== generation) return;
      mode = 'error';
      early = [];
      notice('lib.unavailable', false, load);
    } finally {
      if (mine === generation) { loading = false; emit(); }
    }
  }

  function reset(next) {
    // Jamais d'abandon silencieux d'une action volontaire
    if (pending()) { failures++; warnLost(); }
    settleWaiters(false);
    reconcile = false;
    generation++;
    loading = false;
    sending = false;
    confirmed = {};
    queue = [];
    mode = next;
  }

  function toGuest() {
    if (mode === 'guest') return;
    const visits = early.splice(0);
    reset('guest');
    notice(null);
    if (visits.length) {
      const hist = parse(local(KEYS.history), KEYS.history);
      visits.forEach((op) => {
        const rest = hist.findIndex((h) => Number(h.id) === op.id);
        if (rest > -1) hist.splice(rest, 1);
        hist.unshift({ id: op.id, title: op.meta.title, img: op.meta.img, progress: 0, genres: op.meta.genres || [], ts: Date.now() });
      });
      try { localStorage.setItem(KEYS.history, JSON.stringify(hist.slice(0, 20))); } catch {}
    }
    emit();
  }

  function onAuth(state) {
    if (state === 'signed_in') { if (mode !== 'account') load(); return; }
    if (state === 'disabled' || state === 'outside_pi' || state === 'outside_sandbox') return toGuest();
    if (state === 'error') {
      // Un compte attendu et indisponible ne retombe jamais en silence sur les données invité
      if (mode === 'guest') return;
      reset('error'); early = []; notice('lib.unavailable', false, retry); emit();
      return;
    }
    if (state === 'connecting' || state === 'checking' || prefOn()) {
      // Première connexion (aucune préférence) : l'invité reste invité tant qu'elle n'a pas réussi
      if (state === 'connecting' && prefOn() && mode !== 'pending') { reset('pending'); notice(null); emit(); }
      return;
    }
    if (state === 'signed_out') toGuest();   // déconnexion : mémoire du compte effacée
  }

  function retry() {
    if (window.piAuth?.state === 'signed_in') load();
    else window.piAuth?.connect();
  }

  /* ── Message d'état (texte seul) ── */
  function notice(key, duration, action) {
    if (typeof document.getElementById !== 'function') return;
    document.getElementById('vaLibNotice')?.remove();
    if (!key || !document.body) return;
    const box = document.createElement('div');
    box.id = 'vaLibNotice';
    box.className = 'va-lib-notice';
    box.setAttribute('role', 'status');
    const label = document.createElement('span');
    label.textContent = window.t(key);
    box.appendChild(label);
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = window.t('lib.retry');
      button.addEventListener('click', () => { box.remove(); action(); });
      box.appendChild(button);
    }
    document.body.appendChild(box);
    if (duration) setTimeout(() => box.remove(), duration);
  }

  // Reste affiché jusqu'à fermeture, indépendamment des autres messages
  function warnLost() {
    if (typeof document.getElementById !== 'function' || !document.body || document.getElementById('vaLibLost')) return;
    const box = document.createElement('div');
    box.id = 'vaLibLost';
    box.className = 'va-lib-notice va-lib-lost';
    box.setAttribute('role', 'alert');
    const label = document.createElement('span');
    label.textContent = window.t('lib.not_saved');
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '×';
    close.addEventListener('click', () => box.remove());
    box.append(label, close);
    document.body.appendChild(box);
  }

  /* ── Ne pas quitter la page pendant un enregistrement ── */
  window.addEventListener('beforeunload', (e) => {
    if (!pending()) return;
    e.preventDefault();
    e.returnValue = '';
  });
  window.addEventListener('click', (e) => {
    if (!pending() || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (e.target.closest?.('button')) return;
    const link = e.target.closest?.('a[href]');
    if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin) return;
    if (url.hash && url.pathname === location.pathname && url.search === location.search) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    window.VALib.settle().then((ok) => { if (ok) link.click(); });   // en cas d'échec, on reste : message visible
  }, true);

  window.VALib = Object.freeze({
    LIMIT,
    get mode() { return mode; },
    // Même signature que localStorage pour les quatre listes personnelles
    getItem(key) {
      if (mode === 'guest') return local(key);
      return mode === 'account' ? JSON.stringify(shape(key)) : null;
    },
    setItem(key, raw) {
      if (mode === 'guest') { localStorage.setItem(key, raw); return true; }
      const next = parse(raw, key);
      if (mode === 'pending' && key === KEYS.history) {
        diff(key, [], next.slice(0, 1)).forEach((op) => early.push({ ...op, at: Date.now() }));
        return true;
      }
      if (mode !== 'account') {
        notice(mode === 'pending' ? 'lib.loading' : 'lib.unavailable', mode === 'pending' ? 5000 : 0, mode === 'error' ? retry : null);
        emitSoon();
        return false;
      }
      const ops = diff(key, shape(key), next);
      const items = view();
      const full = Object.keys(items).length >= LIMIT
        && !Object.values(items).some((v) => !v.f && !v.s && !v.r)   // une visite seule peut céder sa place
        && ops.some((op) => !items[op.id] && (op.fav || op.status || op.rating));
      if (full) { notice('lib.full', 8000); emitSoon(); return false; }
      ops.forEach(enqueue);
      return true;
    },
    // Titre et image connus pour un animé du compte (notes sans visite récente)
    meta(id) { const v = mode === 'account' ? view()[id] : null; return v ? { title: titleOf(v, id), img: cleanImg(v.i) } : null; },
    // Une action volontaire attend encore la confirmation du serveur
    get pending() { return pending(); },
    // Résout true quand tout est enregistré, false si une action a échoué ou a été abandonnée
    settle() {
      if (!pending()) return Promise.resolve(true);
      return new Promise((resolve) => waiters.push({ resolve, mark: failures }));
    },
  });

  document.addEventListener('va:auth', (e) => onAuth(e.detail.state));
  // pi-auth n'émet rien s'il reste inactif : vérifier une fois la page prête
  const settle = () => setTimeout(() => {
    const state = window.piAuth?.state;
    if (!state) return toGuest();
    onAuth(state);
  }, 0);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => setTimeout(settle, 0));
  else settle();
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted || mode !== 'account' || window.piAuth?.state !== 'signed_in') return;
    if (queue.length) { reconcile = true; flush(); }   // rien n'est effacé
    else load();
  });
})();
