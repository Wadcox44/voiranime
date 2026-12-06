// api/environment.js — état public de l'environnement (aucun secret, aucune donnée personnelle, aucun appel Pi).
// Preview dev : confirme au navigateur qu'il est sur la Preview. Production : indique si l'authentification
// Pi et les dons sont ouverts. L'interrupteur Firestore (config/donations) est lu avec un cache de 30 s.

import { envName, appOrigin, allowedOrigins, serviceAllowed, requireService, piSandboxEnabled, donationContext, donationSwitchOpen } from './_env.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const name = envName();
  if (!name || !appOrigin() || !serviceAllowed('data')) return res.status(503).json({ error: 'SERVICE_DISABLED' });

  // Les dons ne sont annoncés que si toutes les conditions sont réunies (échec fermé)
  let donations = false;
  if (donationContext(req) !== null && requireService({ setHeader() {}, status() { return this; }, json() {} }, 'data')) {
    donations = await donationSwitchOpen();
  }
  if (name === 'production') {
    return res.status(200).json({ name: 'production', origin: appOrigin(), allowedOrigins: allowedOrigins(), piAuth: true, piDonations: donations });
  }
  return res.status(200).json({ name: 'development', origin: appOrigin(), piSandbox: piSandboxEnabled(req), piDonations: donations });
}
