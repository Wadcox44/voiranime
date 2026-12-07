/* ═══════════════════════════════════════════════════════
   firebase.js — VoirAnime
   Aucun accès Firestore depuis le navigateur (règles deny-all).
   Les exports sont conservés pour les pages existantes ; ils seront
   reliés à des API serveur lors d'une mission ultérieure.
   ═══════════════════════════════════════════════════════ */

export async function trackView(id) { try { window.VA_AUDIENCE?.view(id); } catch {} }
export async function trackClick(platform) { try { window.VA_AUDIENCE?.click(platform); } catch {} }
export async function getTopAnime() { return []; }
export async function getTrendingAnime() { return []; }
export async function getDuelData() { return null; }
export async function getTopDuelWinners() { return []; }

// Rejet explicite : duel.html affiche alors son résultat local
export async function voteDuel() {
  throw new Error('Vote serveur indisponible');
}
