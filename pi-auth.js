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
  window.piAuth = {
    user: null,

    init() {
      if (typeof Pi === "undefined") return;

      try {
        window.VA_ENV.initPi();
        return this.authenticate();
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

        this.user = {
          username: auth.user.username,
          uid: auth.user.uid
        };

        localStorage.setItem("pi_user", JSON.stringify(this.user));

        // Enregistrer le visiteur (crée doc free si nouveau)
        window.VA_ENV.fetch("/api/premium", {
          method:  "POST",
          headers: { "Content-Type": "application/json" },
          body:    JSON.stringify({
            action:     "register",
            piUserId:   this.user.uid,
            piUsername: this.user.username,
          }),
        }).catch(() => {}); // silencieux — non bloquant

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
