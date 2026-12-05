// api/environment.js — confirme au navigateur qu'il se trouve sur la Preview "dev".
// Aucun secret, aucun accès aux données, aucun appel externe.

import { envName, appOrigin, serviceAllowed, piSandboxEnabled, donationContext } from './_env.js';

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  if (envName() !== 'development' || !appOrigin() || !serviceAllowed('data')) {
    return res.status(503).json({ error: 'SERVICE_DISABLED' });
  }
  return res.status(200).json({ name: 'development', origin: appOrigin(), piSandbox: piSandboxEnabled(req), piDonations: donationContext(req) !== null });
}
