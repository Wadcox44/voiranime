// api/_profile.js — profil du compte Pi : avatar choisi (liste fermée, aucune image ni donnée libre). Préfixe "_" : pas une fonction Vercel.
// uid fourni par le serveur uniquement. Ne modifie que users/{uid}.avatarId ; jamais abonnement, plan, droits ni firstSeenAt.

// Personnages proposés : catalogue par série (data/avatars.json → api/_avatar-data.js) + anciens choix déjà enregistrés. Toute autre valeur est refusée.
import { AVATAR_IDS } from './_avatar-data.js';
export { AVATAR_IDS };

export const cleanAvatarId = (v) => (Number.isInteger(v) && AVATAR_IDS.includes(v) ? v : null);

// Requête strictement validée, ou null. id: null = retour à l'avatar par défaut.
export function parseProfileRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.action !== 'setAvatar') return null;
  if (Object.keys(body).some((k) => k !== 'action' && k !== 'id')) return null;
  if (body.id === null) return { action: 'setAvatar', id: null };
  return cleanAvatarId(body.id) === null ? null : { action: 'setAvatar', id: body.id };
}

// Retourne { status, body }
export async function handleProfile(db, uid, request) {
  const ref = db.collection('users').doc(uid);
  return db.runTransaction(async (tx) => {
    const doc = await tx.get(ref);
    if (!doc.exists) return { status: 404, body: { error: 'NO_ACCOUNT' } };   // jamais de création de compte ici
    tx.update(ref, { avatarId: request.id });
    return { status: 200, body: { avatarId: request.id } };
  });
}
