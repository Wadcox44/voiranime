// pi-auth.js — Initialisation SDK Pi Network

const isPiBrowser = /PiBrowser/i.test(navigator.userAgent);
const hasPiSDK = typeof window.Pi !== "undefined";

/* ════════════════════════════════
   MODE HORS PI BROWSER (SAFE)
════════════════════════════════ */
const piEnabled = !!window.VA_ENV?.pi.enabled;

if (!isPiBrowser || !hasPiSDK || !piEnabled) {
  console.log("[Pi Auth] désactivé (hors Pi Browser ou environnement non validé)");

  window.piAuth = {
    user: null,

    authFetch() {
      return Promise.reject(new Error('Authentification Pi indisponible'));
    },

    init() {
      return null;
    },

    authenticate() {
      return Promise.resolve(null);
    },

    getUser() {
      const stored = localStorage.getItem("pi_user");
      return stored ? JSON.parse(stored) : null;
    },

    isInPiBrowser() {
      return false;
    }
  };
}

/* ════════════════════════════════
   MODE PI BROWSER (ACTIF)
════════════════════════════════ */
else {
  // Jeton gardé en mémoire de la page uniquement : jamais dans localStorage, l'URL ou les journaux.
  // Chaque page se ré-authentifie ; le serveur vérifie le jeton auprès de Pi.
  let accessToken = null;
  let pending = null;

  window.piAuth = {
    user: null,

    // Requête API authentifiée ; échoue si aucun jeton n'a été obtenu
    async authFetch(path, options = {}) {
      if (pending) await pending;
      if (!accessToken) throw new Error('Authentification Pi requise');
      return window.VA_ENV.fetch(path, {
        ...options,
        headers: { ...(options.headers || {}), Authorization: `Bearer ${accessToken}` },
      });
    },

    init() {
      if (typeof Pi === "undefined") return;

      try {
        window.VA_ENV.initPi();
        pending = this.authenticate();
        return pending;
      } catch (e) {
        console.warn("[Pi Auth] init error:", e);
        return null;
      }
    },

    async authenticate() {
      try {
        const auth = await Pi.authenticate(
          ["username", "payments"],
          () => {}
        );

        accessToken = auth.accessToken || null;

        this.user = {
          username: auth.user.username,
          uid: auth.user.uid
        };

        localStorage.setItem("pi_user", JSON.stringify(this.user));

        // Enregistrer le visiteur (crée doc free si nouveau)
        // pending est résolu après ce bloc : appel différé pour ne pas s'attendre soi-même
        setTimeout(() => this.authFetch("/api/premium", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({ action: "register" }),
        }).catch(() => {}), 0); // silencieux — non bloquant

        return this.user;
      } catch (e) {
        console.warn("[Pi Auth] Échec authentification:", e);
        return null;
      }
    },

    getUser() {
      if (this.user) return this.user;

      const stored = localStorage.getItem("pi_user");
      return stored ? JSON.parse(stored) : null;
    },

    isInPiBrowser() {
      return true;
    }
  };

  // Attendre que la page soit chargée avant d'init Pi
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => window.piAuth.init());
  } else {
    window.piAuth.init();
  }
}
