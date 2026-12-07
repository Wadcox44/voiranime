// Liens « Où regarder » : destinations officielles uniquement.
// Les données du fournisseur (data.streaming : [{name, url}]) mêlent plusieurs pays et passent souvent par
// click.justwatch.com (redirection publicitaire/affiliée). On n'utilise JAMAIS ce lien : on en extrait la
// destination (paramètre r), on la valide strictement (https, domaine officiel exact, sans identifiants ni port,
// chemin attendu) puis on supprime requête et fragment (paramètres affiliés/suivi). Une entrée invalide est ignorée.
// Ordre de préférence pour chaque plateforme : fiche directe → recherche officielle → accueil officiel.
// Une fiche issue des données n'est PAS une garantie de disponibilité dans le pays de la personne.
(function (root) {
  'use strict';
  const PLATFORMS = {
    crunchyroll: {
      hosts: ['crunchyroll.com'],
      locale: true, // préfixe de langue éventuel (/fr/series/…) : retiré, Crunchyroll redirige vers la langue de la personne
      paths: [/^\/series\/[A-Z0-9]{6,12}(\/[a-z0-9-]{1,100})?$/i, /^\/watch\/[A-Z0-9]{6,12}(\/[a-z0-9-]{1,100})?$/i], // fiche série d'abord
      search: (q) => `https://www.crunchyroll.com/search?q=${q}`,
      home: 'https://www.crunchyroll.com/',
    },
    netflix: {
      hosts: ['netflix.com'],
      locale: true, // /fr/title/…, /ma-fr/title/… : préfixe pays-langue retiré (Netflix redirige selon le pays)
      paths: [/^\/title\/\d{5,10}$/],
      search: (q) => `https://www.netflix.com/search?q=${q}`,
      home: 'https://www.netflix.com/',
    },
    // Motif de recherche du site ADN non vérifié : jamais inventé. Fiche directe seulement si les données la fournissent.
    adn: {
      hosts: ['animationdigitalnetwork.com', 'animationdigitalnetwork.fr'],
      paths: [/^\/[a-z0-9_\/-]{1,120}$/i],
      deny: /^\/(?:[a-z]{2}\/)?(?:login|connexion|register|inscription|signup|account|compte|abonnement|subscribe|checkout|redeem|offre|gift|cadeau|aide|help|support|contact)(?:\/|$)/i, // pages de compte/paiement jamais proposées
      search: null,
      home: 'https://animationdigitalnetwork.com/',
    },
  };
  // Redirecteurs connus, jamais utilisés comme destination : seule leur destination interne (paramètre indiqué)
  // est extraite puis soumise à la même validation stricte. Au plus 2 niveaux ; hôte exact ; paramètre absent ou invalide ⇒ entrée ignorée.
  // Le redirecteur Impact de Crunchyroll (crunchyroll.pxf.io) utilise le paramètre standard `u` (format non confirmé par un JSON réel
  // dans nos tests : s'il diffère, l'entrée est simplement ignorée et le lien retombe sur la recherche).
  const WRAPPERS = { 'click.justwatch.com': 'r', 'crunchyroll.pxf.io': 'u' };
  const MAX_UNWRAP = 2;

  function parseHttps(value) {
    if (typeof value !== 'string' || value.length > 2000 || /[\s"'<>`\\]/.test(value)) return null;
    let u; try { u = new URL(value); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
    if (!/^[a-z0-9.-]+$/.test(u.hostname) || u.hostname.includes('xn--')) return null; // pas d'IDN ni de caractères exotiques
    return u;
  }

  // Renvoie { platform, url, country } ou null
  function officialEntry(entry) {
    if (!entry || typeof entry.url !== 'string') return null;
    let u = parseHttps(entry.url); if (!u) return null;
    let country = (u.searchParams.get('uct_country') || '').toLowerCase().slice(0, 2);
    for (let depth = 0; WRAPPERS[u.hostname]; depth++) {
      if (depth >= MAX_UNWRAP) return null;
      const inner = parseHttps(u.searchParams.get(WRAPPERS[u.hostname])); // jamais de lien vers le redirecteur lui-même
      if (!inner) return null;
      if (!country) country = (inner.searchParams.get('uct_country') || '').toLowerCase().slice(0, 2);
      u = inner;
    }
    if (/(^|\.)(justwatch\.com|pxf\.io)$/.test(u.hostname)) return null;
    for (const [platform, def] of Object.entries(PLATFORMS)) {
      if (!def.hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) continue;
      const path = def.locale ? u.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,3})?(?=\/)/i, '') : u.pathname;
      if (def.deny && def.deny.test(path)) return null;
      const rank = def.paths.findIndex((re) => re.test(path));
      if (rank === -1) return null;
      return { platform, rank, country: /^[a-z]{2}$/.test(country) ? country : '', url: `https://${u.hostname}${path}` };
    }
    return null;
  }

  // Meilleure fiche directe par plateforme : pays « fr » d'abord, puis type de fiche préféré
  function resolve(streaming, title) {
    const best = {};
    for (const e of Array.isArray(streaming) ? streaming.slice(0, 60) : []) {
      const o = officialEntry(e); if (!o) continue;
      const score = (o.country === 'fr' ? 0 : 10) + o.rank;
      if (!best[o.platform] || score < best[o.platform].score) best[o.platform] = { ...o, score };
    }
    const q = encodeURIComponent(String(title || '').trim().slice(0, 100));
    const out = {};
    for (const [platform, def] of Object.entries(PLATFORMS)) {
      if (best[platform]) out[platform] = { url: best[platform].url, kind: 'direct' };
      else if (def.search && q) out[platform] = { url: def.search(q), kind: 'search' };
      else out[platform] = { url: def.home, kind: 'home' };
    }
    return out;
  }

  const api = { resolve, officialEntry };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VA_STREAM = api;
})(typeof window !== 'undefined' ? window : globalThis);
