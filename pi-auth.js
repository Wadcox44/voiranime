// pi-auth.js — compte Pi gratuit : connexion explicite, vérifiée par le serveur.
// Le jeton reste en mémoire de la page : jamais dans le stockage, l'URL ou les journaux.
// Seule la préférence « connecté » (sans identité) est conservée d'une page à l'autre.
(function () {
  'use strict';
  if (window.piAuth) return;

  const PREF = 'va_pi_connected';
  const OFFERED = 'va_pi_offered';  // la proposition automatique n'est faite qu'une seule fois par navigateur
  const SDK_URL = 'https://sdk.minepi.com/pi-sdk.js';
  const SILENT_TIMEOUT = 20000;   // reprise automatique
  const CLICK_TIMEOUT = 120000;   // laisse le temps de lire la demande d'autorisation

  const isPiBrowser = /PiBrowser/i.test(navigator.userAgent);
  // Le Sandbox de bureau affiche l'application dans un cadre : ce n'est pas une preuve d'identité
  const embedded = !!window.parent && window.parent !== window;
  const enabled = !!window.VA_ENV?.pi.enabled;
  // Hors production, la capacité Sandbox n'est connue qu'après réponse du serveur
  const checking = !enabled && window.VA_ENV?.isProduction === false && !!window.VA_ENV.resolvePi;
  let available = isPiBrowser && enabled;

  let token = null;
  let pending = null;
  let generation = 0;             // invalide les réponses arrivées après une déconnexion
  let state = checking ? 'checking' : available ? 'signed_out' : (enabled ? 'outside_pi' : 'disabled');
  let user = null;
  let sdkLoading = null;

  const pref = {
    get() { try { return localStorage.getItem(PREF) === '1'; } catch { return false; } },
    set(on) {
      try {
        if (on) { localStorage.setItem(PREF, '1'); localStorage.setItem(OFFERED, '1'); }
        else localStorage.removeItem(PREF);
      } catch {}
    },
  };
  const offered = {
    get() { try { return localStorage.getItem(OFFERED) === '1'; } catch { return true; } },  // stockage indisponible : jamais de proposition
    set() { try { localStorage.setItem(OFFERED, '1'); } catch {} },
  };

  const text = (key, fallback) => {
    const v = window.t ? window.t(key) : key;
    return v && v !== key ? v : fallback;
  };

  function loadSdk() {
    if (window.Pi) return Promise.resolve();
    if (sdkLoading) return sdkLoading;
    let s = document.querySelector(`script[src="${SDK_URL}"]`);
    if (!s) {
      s = document.createElement('script');
      s.src = SDK_URL;
      document.head.appendChild(s);
    }
    // Échec ou délai : balise retirée pour que l'essai suivant recharge le SDK
    sdkLoading = withTimeout(new Promise((resolve, reject) => {
      s.addEventListener('load', () => (window.Pi ? resolve() : reject(new Error('SDK'))));
      s.addEventListener('error', () => reject(new Error('SDK')));
    }), SILENT_TIMEOUT).catch((e) => { s.remove(); sdkLoading = null; throw e; });
    return sdkLoading;
  }

  function withTimeout(promise, ms) {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('TIMEOUT')), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  function setState(next, nextUser = null) {
    state = next;
    user = nextUser;
    render();
    document.dispatchEvent(new CustomEvent('va:auth', { detail: { state, user } }));
  }

  // Une seule tentative à la fois ; résout avec { username } ou null
  function connect({ silent = false, auto = false } = {}) {
    if (!available) return Promise.resolve(null);
    if (state === 'signed_in') return Promise.resolve(user);
    if (pending) return pending;

    const mine = ++generation;
    setState('connecting');
    const attempt = (async () => {
      const limit = silent ? SILENT_TIMEOUT : CLICK_TIMEOUT;
      await loadSdk();
      if (mine !== generation) throw new Error('CANCELLED');
      if (!window.VA_ENV.initPi()) throw new Error('SDK');
      const auth = await withTimeout(window.Pi.authenticate(['username'], () => {}), limit);
      if (mine !== generation || !auth?.accessToken) throw new Error('AUTH');

      // Appel direct (pas authFetch, qui attend cette même connexion)
      const res = await withTimeout(window.VA_ENV.fetch('/api/account', {
        method: 'POST',
        cache: 'no-store',
        headers: { Authorization: `Bearer ${auth.accessToken}` },
      }), SILENT_TIMEOUT);
      if (res.status === 401 && mine === generation) pref.set(false);   // jeton refusé : pas de relance
      if (!res.ok) throw new Error('SERVER');
      const data = await res.json();
      if (mine !== generation || typeof data?.username !== 'string' || !data.username) throw new Error('SERVER');
      // Reprise automatique : déconnexion faite ailleurs entre-temps
      if (silent && !pref.get()) { disconnect(); return null; }

      token = auth.accessToken;
      pref.set(true);
      setState('signed_in', Object.freeze({ username: data.username }));
      return user;
    })().catch(() => {
      // Proposition automatique refusée ou abandonnée : retour discret au mode invité, sans message d'erreur
      if (mine === generation) { token = null; setState(auto ? 'signed_out' : 'error'); }
      return null;
    }).finally(() => { if (pending === attempt) pending = null; });

    pending = attempt;
    return attempt;
  }

  function disconnect() {
    generation++;
    token = null;
    pending = null;
    window.VA_clearPremiumCache?.();   // rien du compte précédent ne reste en session
    setState(available ? 'signed_out' : state);
  }

  window.piAuth = {
    get user() { return user; },
    get state() { return state; },
    getUser: () => user,          // identité vérifiée par le serveur uniquement (pas d'uid côté navigateur)
    connect,
    logout() { offered.set(); pref.set(false); disconnect(); },   // déconnexion volontaire : plus jamais de proposition automatique
    isInPiBrowser: () => isPiBrowser,

    // Requête API authentifiée ; échoue sans connexion vérifiée
    async authFetch(path, options = {}) {
      if (pending) await pending;
      if (!token) throw new Error('Authentification Pi requise');
      const used = token;
      const res = await window.VA_ENV.fetch(path, {
        ...options,
        headers: { ...(options.headers || {}), Authorization: `Bearer ${used}` },
      });
      // Jeton refusé : session locale invalidée, sans nouvel essai automatique
      if (res.status === 401 && token === used) {
        generation++;
        token = null;
        pref.set(false);
        window.VA_clearPremiumCache?.();
        setState('error');
      }
      return res;
    },
  };

  /* ── Affichage : pastille sur l'avatar, bloc compte sur le profil ── */
  function render() {
    const avatar = document.getElementById('navAvatarBtn');
    if (avatar) avatar.classList.toggle('va-pi-on', state === 'signed_in');

    const box = document.getElementById('vaAccount');
    if (!box) return;
    box.textContent = '';
    const label = document.createElement('span');
    label.setAttribute('role', 'status');
    const button = (caption, action) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'va-account-btn';
      b.textContent = caption;
      b.addEventListener('click', action);
      box.appendChild(b);
    };
    box.appendChild(label);
    const note = document.createElement('small');
    note.className = 'va-account-note';
    const library = window.VALib?.mode;
    const verifying = state === 'checking' || state === 'connecting';
    // Bibliothèque du compte pas encore reçue : masquer les compteurs plutôt qu'afficher des zéros
    document.documentElement.classList.toggle('va-lib-pending', library === 'pending' && (verifying || state === 'signed_in'));
    note.textContent = state === 'signed_in' && library === 'account'
      ? text('lib.synced', 'Favoris, listes, notes et historique synchronisés avec ce compte.')
      : state === 'signed_in' && library
        ? text(library === 'pending' ? 'lib.loading' : 'lib.unavailable', 'Bibliothèque du compte indisponible.')
        : verifying
          ? text('auth.verifying_note', 'Vérification en cours : tes données s’afficheront ensuite.')
          : text('auth.deviceData', 'Statistiques, favoris, listes et notes : suivi sur cet appareil, non synchronisé avec un compte.');

    if (state === 'signed_in') {
      label.textContent = text('auth.connected', 'Connecté avec Pi') + ' · @' + user.username;
      button(text('auth.logout', 'Se déconnecter'), async (e) => {
        const b = e.currentTarget;
        b.disabled = true;
        // Attendre la fin des enregistrements ; en cas d'échec on reste connecté
        if (await (window.VALib?.settle() ?? true)) window.piAuth.logout();
        else b.disabled = false;
      });
    } else if (state === 'connecting') {
      label.textContent = text('auth.connecting', 'Connexion à Pi…');
      button(text('auth.cancel', 'Annuler'), () => window.piAuth.logout());
    } else if (state === 'checking') {
      label.textContent = text('auth.checking', 'Vérification de la connexion Pi…');
    } else if (state === 'outside_sandbox') {
      label.textContent = text('auth.sandbox', 'Test Sandbox : ouvre l’adresse Sandbox fournie par le portail Pi.');
    } else if (state === 'outside_pi') {
      label.textContent = text('auth.outside', 'Compte gratuit : ouvre VoirAnime dans Pi Browser pour te connecter.');
    } else if (state === 'disabled') {
      label.textContent = text('auth.disabled', 'Connexion Pi désactivée dans cet environnement.');
    } else {
      label.textContent = state === 'error'
        ? text('auth.error', 'Connexion impossible pour le moment.')
        : text('auth.signedOut', 'Compte gratuit, sans abonnement.');
      button(text('auth.login', 'Se connecter avec Pi'), () => connect());
      // Reprise impossible : permettre de revenir au mode invité
      if (state === 'error' && pref.get()) button(text('auth.logout', 'Se déconnecter'), () => window.piAuth.logout());
    }
    box.appendChild(note);
  }

  function resume() {
    if (available && pref.get()) return void connect({ silent: true });
    // Première visite dans Pi Browser uniquement (jamais Chrome ni le cadre Sandbox) : proposer la connexion une seule fois.
    // Un refus, un abandon ou une déconnexion volontaire sont mémorisés ; le bouton « Se connecter avec Pi » reste disponible.
    if (available && isPiBrowser && state === 'signed_out' && !offered.get()) {
      offered.set();
      setTimeout(() => { if (state === 'signed_out') connect({ auto: true }); }, 1200);
    }
  }

  function start() {
    render();
    if (!checking) return resume();
    window.VA_ENV.resolvePi().then((config) => {
      available = config.enabled && (isPiBrowser || embedded);
      setState(available ? 'signed_out' : config.enabled ? 'outside_sandbox' : 'disabled');
      resume();
    });
  }

  // Déconnexion dans un autre onglet ou avant un retour arrière
  window.addEventListener('storage', (e) => { if (e.key === PREF && !pref.get()) disconnect(); });
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    if (state === 'connecting') {          // tentative figée par le retour arrière : on repart
      disconnect();
      if (pref.get()) connect({ silent: true });
    } else if (state === 'signed_in' && !pref.get()) {
      disconnect();
    }
  });

  document.addEventListener('va:library', render);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
