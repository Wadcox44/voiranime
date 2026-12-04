/* ═══════════════════════════════════════════════════════
   firebase.js — VoirAnime
   Aucun accès Firestore depuis le navigateur (règles deny-all).
   Les exports sont conservés pour les pages existantes ; ils seront
   reliés à des API serveur lors d'une mission ultérieure.
   ═══════════════════════════════════════════════════════ */

export async function trackView() {}
export async function trackClick() {}
export async function getTopAnime() { return []; }
export async function getTrendingAnime() { return []; }
export async function getDuelData() { return null; }
export async function getTopDuelWinners() { return []; }

// Rejet explicite : duel.html affiche alors son résultat local
export async function voteDuel() {
  throw new Error('Vote serveur indisponible');
}
