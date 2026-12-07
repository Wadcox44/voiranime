// api/rss-proxy.js — VoirAnime (ESM)
import { applyCors } from './_http.js';

const ALLOWED_DOMAINS = [
  'myanimelist.net',
  'animenewsnetwork.com',
  'nautiljon.com',
  'otakuusamagazine.com',
  'crunchyroll.com',
  'animationmagazine.net',
  'animeplanet.com',
];

const MAX_REDIRECTS = 3;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 8000; // durée totale, redirections comprises

// HTTPS, port standard, sans identifiants, domaine de la liste : vérifié à chaque saut
export function checkUrl(value, base) {
  let u;
  try { u = new URL(value, base); } catch { return null; }
  const host = u.hostname;
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  return ALLOWED_DOMAINS.some(d => host === d || host.endsWith('.' + d)) ? u : null;
}

async function fetchUrl(start) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Accept': 'application/rss+xml, application/xml, text/xml, */*',
        'Accept-Language': 'fr,en;q=0.9',
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      url = location && checkUrl(location, url);
      if (!url) throw new Error('redirect refused');
      continue;
    }
    if (res.status !== 200) throw new Error('HTTP ' + res.status);
    const chunks = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > MAX_BYTES) throw new Error('response too large');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  throw new Error('too many redirects');
}

// Entités : un flux RSS est du XML. Le texte hors CDATA est décodé une fois (XML) ; les titres, souvent
// doublement encodés par les éditeurs (&amp;#8217;), sont ensuite ramenés en texte brut. Le client échappe à l'affichage.
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', hellip: '…', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', eacute: 'é', egrave: 'è', agrave: 'à', ccedil: 'ç' };
function decodeEntities(str, named = true) {
  return String(str).replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|(\w{2,8}));/gi, (m, dec, hex, name) => {
    if (dec || hex) {
      const cp = dec ? parseInt(dec, 10) : parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    const v = NAMED[name.toLowerCase()];
    return v !== undefined && (named || /^(amp|lt|gt|quot|apos)$/i.test(name)) ? v : m;
  });
}
const decodeXml = (str) => decodeEntities(str, false);
const plainText = (str) => decodeEntities(decodeEntities(String(str).replace(/<[^>]*>/g, ' ')))
  .replace(/\s+/g, ' ').trim();

function getText(raw, tag) {
  const mC = new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`, 'i').exec(raw);
  if (mC) return mC[1].trim();                       // CDATA : littéral, jamais décodé en XML
  const mP = new RegExp(`<${tag}[^>]*>([^<]*)<\\/${tag}>`, 'i').exec(raw);
  return mP ? decodeXml(mP[1]).trim() : '';
}

function getAttr(raw, tag, attr) {
  const m = new RegExp(`<${tag}[^>]+${attr}=["']([^"']+)["']`, 'i').exec(raw);
  return m ? decodeXml(m[1]) : '';
}

function extractImage(raw) {
  const thumb = getAttr(raw, 'media:thumbnail', 'url')
    || getAttr(raw, 'media:content', 'url')
    || getAttr(raw, 'enclosure', 'url');
  if (thumb) return thumb;
  const desc = getText(raw, 'description') || getText(raw, 'content:encoded') || '';
  const m = desc.match(/<img[^>]+src=["']([^"']+)["']/i);
  return m ? decodeXml(m[1]) : '';
}

export function parseRSS(xml, count) {
  const items = [];
  const re = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml)) !== null && items.length < count) {
    const raw = m[1];
    items.push({
      title:       plainText(getText(raw, 'title')),
      link:        getText(raw, 'link') || getText(raw, 'guid'),
      pubDate:     getText(raw, 'pubDate') || getText(raw, 'dc:date'),
      description: getText(raw, 'description'),
      thumbnail:   extractImage(raw),
    });
  }
  return items;
}

export default async function handler(req, res) {
  if (applyCors(req, res, 'GET')) return;

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const { url, count = '30' } = req.query || {};
  if (typeof url !== 'string' || !url || url.length > 500) return res.status(400).json({ error: 'invalid url' });

  const target = checkUrl(url);
  if (!target) return res.status(403).json({ error: 'url not allowed' });

  const n = Math.min(Math.max(parseInt(count, 10) || 30, 1), 100);

  try {
    const xml = await fetchUrl(target);
    const items = parseRSS(xml, n);
    res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
    return res.status(200).json({ status: 'ok', items, count: items.length });
  } catch (err) {
    console.error('[rss-proxy]', err.message);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(502).json({ error: 'feed unavailable' });
  }
}
