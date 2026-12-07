// Traductions FR / EN / ES / DE. Dictionnaire local (js/i18n-dict.js) chargé avant ce fichier :
// aucun appel réseau, t() est disponible immédiatement. Aucun HTML n'est injecté (texte seul).
(() => {
  const LANGS = { fr: '🇫🇷 Français', en: '🇬🇧 English', es: '🇪🇸 Español', de: '🇩🇪 Deutsch' };
  const KEY = 'va_lang';
  const dicts = window.VA_DICT || {};

  // Le choix manuel ne dépend pas d'un seul mécanisme : certains navigateurs (webview, cadre,
  // stockage plein ou bloqué) refusent localStorage. Aucune donnée personnelle : le code langue seul.
  const attempt = (fn) => { try { return fn(); } catch (e) { return null; } };
  const readers = {
    url: () => new URLSearchParams(window.location.search).get('lang'),
    local: () => localStorage.getItem(KEY),
    cookie: () => (document.cookie.match(/(?:^|;\s*)va_lang=([a-z]{2})(?:;|$)/) || [])[1],
  };
  const supported = (v) => typeof v === 'string' && Object.hasOwn(LANGS, v);
  const read = (source) => { const v = attempt(readers[source]); return supported(v) ? v : null; };

  // Renvoie true si le choix sera retrouvé par une nouvelle page, même ouverte plus tard
  function remember(value) {
    attempt(() => localStorage.setItem(KEY, value));
    // Écriture refusée : ne pas laisser un ancien choix prendre le dessus
    if (read('local') !== value) attempt(() => localStorage.removeItem(KEY));
    attempt(() => {
      const secure = window.location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${KEY}=${value}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    });
    return read('local') === value || read('cookie') === value;
  }

  // Choix manuel, sinon première langue prise en charge du navigateur, sinon anglais
  function detect() {
    for (const source of ['url', 'local', 'cookie']) {
      const value = read(source);
      if (value) return value;
    }
    const nav = window.navigator || {};
    for (const tag of nav.languages?.length ? nav.languages : [nav.language]) {
      const primary = String(tag || '').toLowerCase().split('-')[0];
      if (supported(primary)) return primary;
    }
    return 'en';
  }

  // Lu tout de suite : certaines pages réécrivent ensuite leur adresse
  const fromUrl = read('url');
  const lang = detect();
  const dict = dicts[lang] || {};
  const fallback = dicts.en || {};

  const fill = (text, params) => {
    if (params === undefined || params === null) return text;
    const map = typeof params === 'object' ? params : { 0: params };
    // {0} accepte aussi les anciens noms ({n}, {r}, {title}…)
    return text.replace(/\{(\w+)\}/g, (m, k) => map[k] ?? map[0] ?? m);
  };
  // Jamais de clé brute à l'écran : à défaut, dernier segment lisible
  const readable = (key) => String(key).split('.').pop().replace(/_/g, ' ');
  const t = (key, params) => fill(dict[key] ?? fallback[key] ?? readable(key), params);
  const has = (key) => (dict[key] ?? fallback[key]) !== undefined;

  window.I18N = { lang, locale: { fr: 'fr-FR', en: 'en-GB', es: 'es-ES', de: 'de-DE' }[lang], t, has,
    setLang(next) {
      if (!supported(next) || next === lang) return;
      // Recharger après la fin des enregistrements du compte ; en cas d'échec, rester
      if (window.VALib?.pending) {
        window.VALib.settle().then((ok) => {
          if (ok) window.I18N.setLang(next);
          else document.querySelectorAll('.va-lang select').forEach((s) => { s.value = lang; });
        });
        return;
      }
      const url = new URL(window.location.href);
      // Sans stockage durable, le choix voyage dans l'adresse
      if (remember(next)) url.searchParams.delete('lang');
      else url.searchParams.set('lang', next);
      // Rechargement : tous les contenus dynamiques sont reconstruits sans course
      if (url.href === window.location.href) window.location.reload();
      else window.location.replace(url.href);
    },
  };
  window.t = t;

  if (!window.VA_DICT || typeof document === 'undefined' || !document.querySelectorAll) return;
  document.documentElement.lang = lang;

  // Textes écrits en dur (HTML ou scripts) : reconnus par leur version FR ou EN exacte
  const exact = new Map();
  const patterns = [];
  const norm = (s) => String(s).replace(/[’]/g, "'").replace(/\s+/g, ' ').trim();
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // ui.json (préfixes courts) d'abord : ses formulations prévalent
  const ordered = Object.keys(dicts.fr || {}).sort((a, b) => (/^(ux|x|g|c|a|d|n|s|p)\./.test(b) ? 1 : 0) - (/^(ux|x|g|c|a|d|n|s|p)\./.test(a) ? 1 : 0));
  for (const source of ['fr', 'en']) {
    for (const key of ordered) {
      const value = norm(dicts[source]?.[key] ?? '');
      if (value.length < 2) continue;
      if (/\{\w+\}/.test(value)) {
        const parts = value.split(/\{\w+\}/);
        const literal = parts.join('').trim().length;
        if (literal < 3) continue;
        const group = literal < 10 ? '([\\d][\\d.,\\u00a0\\u202f ]*?)' : '(.+?)';
        patterns.push({ re: new RegExp(`^${parts.map(escape).join(group)}$`), key });
      } else if (!exact.has(value)) exact.set(value, key);
    }
  }

  function translate(raw) {
    const value = norm(raw);
    if (value.length < 2) return null;
    let out = null;
    const key = exact.get(value);
    if (key) out = t(key);
    else {
      for (const p of patterns) {
        const m = value.match(p.re);
        if (m) { out = fill(t(p.key), Object.assign({}, m.slice(1))); break; }
      }
    }
    if (out === null || norm(out) === value) return null;
    return raw.match(/^\s*/)[0] + out + raw.match(/\s*$/)[0];
  }

  // Contenus externes ou saisis : jamais traduits
  const SKIP = [
    'script', 'style', 'textarea', 'code', '[translate="no"]', '.logo-glitch', '.profile-name', '.va-lang',
    '.anime-title', '.anime-title-jp', '.anime-synopsis', '.adj-title', '.adj-synopsis', '.card-title',
    '.pt-card-title', '.visited-card-title', '.news-card-title', '.news-card-excerpt',
    '.news-spotlight-title', '.news-spotlight-excerpt', '.duel-title', '.duel-winner-title',
    '.eng-row-title', '.pstats-top-title', '.avatar-option-name', '.thanks-name', '.c-pi-name',
  ].join(',');
  const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  const skipped = (el) => !el || el.closest(SKIP);

  function translateText(node) {
    if (skipped(node.parentElement)) return;
    const out = translate(node.nodeValue);
    if (out !== null) node.nodeValue = out;
  }

  function translateAttrs(el) {
    if (el.closest('.va-lang')) return;
    for (const name of ATTRS) {
      const declared = el.getAttribute(`data-i18n-${name}`);
      const value = el.getAttribute(name);
      const out = declared && has(declared) ? t(declared) : (value ? translate(value) : null);
      if (out !== null && out !== value) el.setAttribute(name, out);
    }
  }

  // data-i18n : remplace uniquement le texte, les icônes et éléments enfants restent en place
  function applyKey(el) {
    const key = el.getAttribute('data-i18n');
    if (!has(key) || el.matches('.profile-name[data-va-user]')) return;
    const value = t(key);
    if (/\{\w+\}/.test(value)) return;
    if (!el.firstElementChild) { if (el.textContent !== value) el.textContent = value; return; }
    const texts = [...el.childNodes].filter(n => n.nodeType === 3 && n.nodeValue.trim());
    if (texts.length === 1 && texts[0].nodeValue.trim() !== value) texts[0].nodeValue = ` ${value} `;
  }

  function apply(root) {
    if (root.nodeType === 3) return translateText(root);
    if (root.nodeType !== 1) return;
    const all = [root, ...root.querySelectorAll('*')];
    for (const el of all) {
      if (el.hasAttribute('data-i18n')) applyKey(el);
      translateAttrs(el);
    }
    const walker = document.createTreeWalker(root, 4);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(translateText);
  }

  function selector() {
    const host = document.querySelector('.navbar .nav-right, .c-navbar-spacer');
    if (!host || host.querySelector('.va-lang')) return;
    const box = document.createElement('label');
    box.className = 'va-lang';
    const flag = document.createElement('span');
    flag.setAttribute('aria-hidden', 'true');
    flag.textContent = LANGS[lang].split(' ')[0];
    const select = document.createElement('select');
    select.id = 'vaLang';
    select.setAttribute('aria-label', t('ux.language'));
    for (const [code, name] of Object.entries(LANGS)) {
      const option = new Option(name, code, false, code === lang);
      option.lang = code;
      select.append(option);
    }
    select.addEventListener('change', () => window.I18N.setLang(select.value));
    box.append(flag, select);
    host.append(box);
  }

  // Choix porté par l'adresse (stockage indisponible) : le suivre sur les liens internes
  function keepInLinks() {
    if (fromUrl !== lang || remember(lang)) return;
    document.addEventListener('click', (event) => {
      const link = event.target.closest?.('a[href]');
      if (!link) return;
      const url = attempt(() => new URL(link.getAttribute('href'), window.location.href));
      if (!url || url.origin !== window.location.origin || link.getAttribute('href').startsWith('#')) return;
      url.searchParams.set('lang', lang);
      link.setAttribute('href', url.href);
    }, true);
  }

  // Liens CGU, confidentialité et contact en pied de page (documents juridiques en FR, EN, ES et DE)
  function legalLinks() {
    const footer = document.querySelector('.site-footer');
    if (!footer || footer.querySelector('.va-legal')) return;
    const nav = document.createElement('nav');
    nav.className = 'va-legal';
    for (const [href, key] of [['terms.html', 'legal.terms'], ['privacy.html', 'legal.privacy'], ['contact.html', 'legal.contact']]) {
      const a = document.createElement('a');
      a.href = key === 'legal.contact' ? href : `${href}#${['fr', 'en', 'es', 'de'].includes(lang) ? lang : 'en'}`;
      a.textContent = t(key);
      nav.append(a);
    }
    footer.append(nav);
  }

  // Titre d'onglet et description par langue (clés littérales ; la fiche anime fixe son titre elle-même)
  const TITLES = { index: 'title.index', catalogue: 'title.catalogue', news: 'title.news', favorites: 'title.favorites', history: 'title.history',
    ratings: 'title.ratings', profile: 'title.profile', soutenir: 'title.soutenir', contact: 'title.contact', engagement: 'title.engagement',
    visited: 'title.visited', watching: 'title.watching' };
  const METAS = { index: 'meta.index', catalogue: 'meta.catalogue', anime: 'meta.anime', news: 'meta.news', favorites: 'meta.favorites',
    history: 'meta.history', ratings: 'meta.ratings', profile: 'meta.profile', soutenir: 'meta.soutenir', contact: 'meta.contact',
    engagement: 'meta.engagement', visited: 'meta.visited', watching: 'meta.watching' };
  function pageMeta() {
    const page = (window.location.pathname.split('/').pop() || 'index').replace(/\.html$/, '') || 'index';
    if (TITLES[page] && has(TITLES[page])) {
      document.title = t(TITLES[page]);
      const og = document.querySelector('meta[property="og:title"]');
      if (og) og.setAttribute('content', document.title);
    }
    if (METAS[page] && has(METAS[page])) {
      for (const sel of ['meta[name="description"]', 'meta[property="og:description"]']) {
        const m = document.querySelector(sel);
        if (m) m.setAttribute('content', t(METAS[page]));
      }
    }
  }

  function start() {
    keepInLinks();
    legalLinks();
    // Retour arrière vers une page restaurée avec l'ancienne langue
    window.addEventListener('pageshow', (event) => { if (event.persisted && detect() !== lang) window.location.reload(); });
    selector();
    pageMeta();
    apply(document.body);
    // Contenus ajoutés ensuite par les scripts (menus, états, messages)
    new MutationObserver((changes) => {
      for (const c of changes) {
        if (c.type === 'childList') c.addedNodes.forEach(apply);
        else if (c.type === 'characterData') translateText(c.target);
        else if (c.target.nodeType === 1 && !skipped(c.target)) translateAttrs(c.target);
      }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
