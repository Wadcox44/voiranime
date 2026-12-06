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
      paths: [/^\/series\/[A-Z0-9]{6,12}(\/[a-z0-9-]{1,100})?$/i, /^\/watch\/[A-Z0-9]{6,12}(\/[a-z0-9-]{1,100})?$/i], // fiche série d'abord
      search: (q) => `https://www.crunchyroll.com/search?q=${q}`,
      home: 'https://www.crunchyroll.com/',
    },
    netflix: {
      hosts: ['netflix.com'],
      paths: [/^\/title\/\d{5,10}$/],
      search: (q) => `https://www.netflix.com/search?q=${q}`,
      home: 'https://www.netflix.com/',
    },
    // Motif de recherche du site ADN non vérifié : jamais inventé. Fiche directe seulement si les données la fournissent.
    adn: {
      hosts: ['animationdigitalnetwork.com', 'animationdigitalnetwork.fr'],
      paths: [/^\/[a-z0-9_\/-]{1,120}$/i],
      search: null,
      home: 'https://animationdigitalnetwork.com/',
    },
  };
  const JUSTWATCH_CLICK = 'click.justwatch.com';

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
    if (u.hostname === JUSTWATCH_CLICK) {
      u = parseHttps(u.searchParams.get('r')); // jamais de lien vers JustWatch lui-même
      if (!u) return null;
    } else if (/(^|\.)justwatch\.com$/.test(u.hostname)) return null;
    for (const [platform, def] of Object.entries(PLATFORMS)) {
      if (!def.hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) continue;
      const rank = def.paths.findIndex((re) => re.test(u.pathname));
      if (rank === -1) return null;
      return { platform, rank, country: /^[a-z]{2}$/.test(country) ? country : '', url: `https://${u.hostname}${u.pathname}` };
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
