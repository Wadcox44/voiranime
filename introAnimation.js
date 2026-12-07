/* ═══════════════════════════════════════════════════════════════
   introAnimation.js — VoirAnime
   Intro : pétales sakura + frappe katana horizontale + logo zoom.

   Mode    : 'session' → une fois par session (recommandé)
             'once'    → une seule fois à vie
             'always'  → à chaque chargement

   API :
     VA_Intro.play()    → rejoue
     VA_Intro.skip()    → passe immédiatement
     VA_Intro.reset()   → remet le compteur à zéro
     VA_Intro.setMode() → 'session' | 'once' | 'always'
   ═══════════════════════════════════════════════════════════════ */

(function () {
  'use strict';

  var CONFIG = {
    mode:     'session',
    duration: 4500,
  };

  var KEYS = {
    once:    'VA_INTRO_SEEN',
    session: 'VA_INTRO_SESSION',
  };

  function _shouldPlay() {
    if (CONFIG.mode === 'always')  return true;
    try {
      if (CONFIG.mode === 'once')    return !localStorage.getItem(KEYS.once);
      if (CONFIG.mode === 'session') return !sessionStorage.getItem(KEYS.session);
    } catch (e) { return false; }   // stockage indisponible : pas d'intro, le site s'affiche
    return true;
  }

  function _markPlayed() {
    try {
      if (CONFIG.mode === 'once')    localStorage.setItem(KEYS.once, '1');
      if (CONFIG.mode === 'session') sessionStorage.setItem(KEYS.session, '1');
    } catch (e) {}
  }

  /* ── Injection CSS ──
     Toute la séquence visuelle est pilotée par le compositeur (animations CSS / Web Animations sur transform et opacity) :
     elle ne dépend plus du fil principal, donc ne saccade plus quand la page charge ou se peint derrière l'intro. */
  function _injectStyles(W) {
    if (document.getElementById('va-intro-styles')) return;
    var s = document.createElement('style');
    s.id = 'va-intro-styles';
    s.textContent = [
      '#va-intro-overlay {',
        'position:fixed !important; top:0 !important; left:0 !important; right:0 !important; bottom:0 !important;',
        'width:100% !important; height:100% !important; z-index:999999 !important;',
        'background:#000 !important; overflow:hidden !important; transform:none !important; animation:none !important;',
        'margin:0 !important; padding:0 !important; cursor:pointer; transition:opacity 0.5s ease;',
        '--W:' + W + 'px;',
      '}',
      '#va-intro-bg {',
        'position:absolute; inset:0; pointer-events:none;',
        'background:radial-gradient(circle 65vw at 50% 50%, rgba(30,4,42,0.5) 0, rgba(0,0,0,0) 100%);',
        'opacity:0; animation:va-in-bg 0.6s linear forwards;',
      '}',
      '@keyframes va-in-bg { to { opacity:1; } }',
      /* Le site, masqué sous l'intro, ne fait aucun travail d'animation pendant celle-ci */
      'html.va-intro-on body, html.va-intro-on body * { animation-play-state:paused !important; }',
      '#va-intro-petals { position:absolute; inset:0; pointer-events:none; overflow:hidden; }',
      '.va-ip { position:absolute; left:0; top:0; border-radius:50%; opacity:0; will-change:transform,opacity; }',
      /* Lame horizontale (300 → 700 ms), éclat d'impact (720 ms), ligne de coupure, écartement */
      '.va-blade { position:absolute; left:0; top:50%; width:calc(var(--W)*0.38); height:20px; margin-top:-10px; pointer-events:none;',
        'background:linear-gradient(90deg,rgba(200,230,255,0) 0,rgba(220,240,255,0.07) 50%,rgba(255,255,255,0.25) 85%,rgba(255,255,255,0) 100%);',
        'transform:translate3d(calc(var(--W)*-0.43),0,0); will-change:transform;',
        'animation:va-blade 0.4s cubic-bezier(0.165,0.84,0.44,1) 0.3s forwards; }',
      '.va-blade i { position:absolute; left:0; right:0; height:1px; top:9.5px; background:linear-gradient(90deg,rgba(200,230,255,0) 0,rgba(255,255,255,0.47) 60%,rgba(255,255,255,0.95) 100%); }',
      '.va-blade i + i { top:12.5px; opacity:0.5; } .va-blade i + i + i { top:6.5px; opacity:0.36; }',
      '.va-blade b { position:absolute; right:-28px; top:-18px; width:56px; height:56px; border-radius:50%;',
        'background:radial-gradient(circle,rgba(255,255,255,0.95) 0,rgba(220,240,255,0.45) 35%,rgba(255,255,255,0) 100%); }',
      '@keyframes va-blade { 0% { opacity:1; } 88% { opacity:1; } 100% { opacity:0; transform:translate3d(calc(var(--W)*0.67),0,0); } }',
      '.va-flash { position:absolute; inset:0; background:#fff; opacity:0; pointer-events:none; animation:va-flash 0.16s ease-in-out 0.72s forwards; }',
      '@keyframes va-flash { 0% { opacity:0; } 50% { opacity:1; } 100% { opacity:0; } }',
      '.va-cut { position:absolute; left:0; right:0; top:50%; height:1px; opacity:0; pointer-events:none;',
        'background:linear-gradient(90deg,rgba(220,240,255,0) 0,rgba(255,255,255,0.7) 20%,rgba(220,240,255,0.7) 80%,rgba(220,240,255,0) 100%);',
        'animation:va-cut 0.95s ease-in-out 0.72s forwards; }',
      '@keyframes va-cut { 0% { opacity:1; } 100% { opacity:0; } }',
      '.va-gap { position:absolute; left:0; right:0; top:50%; height:10px; margin-top:-5px; opacity:0; pointer-events:none; background:rgba(200,230,255,0.12);',
        'transform:scaleY(0); animation:va-gap 0.9s ease-out 0.72s forwards; }',
      '@keyframes va-gap { 0% { opacity:1; transform:scaleY(0); } 28% { opacity:0.75; transform:scaleY(0.9); } 100% { opacity:0; transform:scaleY(0.2); } }',
      '#va-intro-logo {',
        'position:absolute; left:50%; top:50%; transform:translate(-50%,-50%) scale(1.2);',
        'text-align:center; z-index:10; pointer-events:none; opacity:0; filter:blur(4px); white-space:nowrap;',
        'will-change:opacity,transform,filter;',
        'animation:va-logo 1.3s cubic-bezier(0.16,1,0.3,1) 1.02s forwards;',
      '}',
      '@keyframes va-logo { to { opacity:1; transform:translate(-50%,-50%) scale(1); filter:blur(0); } }',
      '#va-intro-wordmark {',
        'font-family:Outfit,system-ui,-apple-system,sans-serif; font-size:clamp(1.8rem,7vw,3rem); font-weight:900;',
        'letter-spacing:-0.5px; display:inline-block; transform:skewX(-4deg); line-height:1;',
      '}',
      '#va-intro-voir  { color:#ffffff; display:inline-block; }',
      '#va-intro-anime { color:#22d3ee; display:inline-block; animation:va-glow 1s ease 2.2s forwards; }',
      '@keyframes va-glow { to { text-shadow:0 0 35px rgba(34,211,238,0.55),0 0 70px rgba(34,211,238,0.18); } }',
      '#va-intro-tagline {',
        'display:block; font-family:Outfit,system-ui,-apple-system,sans-serif; font-size:0.72rem; font-weight:600;',
        'letter-spacing:0.35em; text-transform:uppercase; color:#22d3ee; opacity:0.85; margin-top:14px;',
        'text-shadow:0 0 12px rgba(34,211,238,0.6),0 0 28px rgba(34,211,238,0.25);',
      '}',
    ].join('\n');
    (document.head || document.documentElement).appendChild(s);
  }

  /* ── Construction overlay ── */
  function _tagline() {
    try { var t = window.I18N && window.t ? window.t('nav.tagline') : ''; if (t && t !== 'nav.tagline') return t.replace(/\.$/, ''); } catch (e) {}
    return 'Découvre autrement';
  }
  function _buildOverlay() {
    var ov = document.createElement('div');
    ov.id = 'va-intro-overlay';
    ov.setAttribute('aria-hidden', 'true');
    ov.innerHTML = [
      '<div id="va-intro-bg"></div>',
      '<div id="va-intro-petals"></div>',
      '<div class="va-blade"><i></i><i></i><i></i><b></b></div>',
      '<div class="va-flash"></div><div class="va-cut"></div><div class="va-gap"></div>',
      '<div id="va-intro-logo">',
        '<div id="va-intro-wordmark">',
          '<span id="va-intro-voir">Voir</span>',
          '<span id="va-intro-anime">Anime</span>',
        '</div>',
        '<span id="va-intro-tagline">' + _tagline() + '</span>',
      '</div>',
    ].join('');
    return ov;
  }

  /* ── Pétales : même mouvement qu'avant (calculé une fois, 60 images/s simulées), rejoué par le compositeur ── */
  function _petals(ov, W, H, total) {
    var host = ov.querySelector('#va-intro-petals');
    if (!host || typeof host.animate !== 'function') return;     // pas de Web Animations : l'intro reste belle sans pétales
    var STEP = 1000 / 60, SAMPLE = 6;                              // un point toutes les 100 ms
    for (var i = 0; i < 32; i++) {
      var r = 2 + Math.random() * 2.8;
      var pt = { x: Math.random() * W, y: -20 - Math.random() * H * 0.5, vx: (Math.random() - 0.5) * 0.7, vy: 1.3 + Math.random() * 1.6,
                 rot: Math.random() * Math.PI * 2, vrot: (Math.random() - 0.5) * 0.05, o: 0, maxO: 0.25 + Math.random() * 0.32, born: Math.random() * 250 };
      var el = document.createElement('i');
      el.className = 'va-ip';
      el.style.cssText = 'width:' + (2 * r).toFixed(2) + 'px;height:' + (3.3 * r).toFixed(2) + 'px;margin:' + (-1.65 * r).toFixed(2) + 'px 0 0 ' + (-r).toFixed(2) + 'px;background:hsl(' + (338 + Math.random() * 25).toFixed(0) + ',72%,82%)';
      var frames = [], n = 0, t, tf = function () { return 'translate3d(' + pt.x.toFixed(1) + 'px,' + pt.y.toFixed(1) + 'px,0) rotate(' + pt.rot.toFixed(3) + 'rad)'; };
      frames.push({ offset: 0, transform: tf(), opacity: 0 });
      for (t = 0; t <= total; t += STEP, n++) {
        if (t >= pt.born) {
          pt.y += pt.vy;
          pt.x += pt.vx + Math.sin(t * 0.001 + pt.rot) * 0.3;
          pt.rot += pt.vrot;
          pt.o = Math.min(pt.o + 0.008, pt.maxO);
          if (pt.y > H + 12) {
            frames.push({ offset: Math.min(t / total, 1), transform: tf(), opacity: pt.o });
            pt.y = -12; pt.x = Math.random() * W; pt.o = 0; pt.born = t + 150;
            frames.push({ offset: Math.min((t + 1) / total, 1), transform: tf(), opacity: 0 });
          }
        }
        if (n % SAMPLE === 0 && t > 0) frames.push({ offset: Math.min(t / total, 1), transform: tf(), opacity: pt.o });
      }
      for (var k = 1; k < frames.length; k++) if (frames[k].offset < frames[k - 1].offset) frames[k].offset = frames[k - 1].offset;
      host.appendChild(el);
      try { el.animate(frames, { duration: total, easing: 'linear', fill: 'forwards' }); } catch (e) { host.removeChild(el); }
    }
  }

  /* ── Séquence : plus aucune image calculée par le fil principal ── */
  function _run(ov, onDone) {
    var W = window.innerWidth || 360, H = window.innerHeight || 640;
    _petals(ov, W, H, CONFIG.duration);
    var tagTimer = setTimeout(function () { var t = document.getElementById('va-intro-tagline'); if (t) t.textContent = _tagline(); }, 900);   // dictionnaire éventuellement chargé depuis
    var endTimer = setTimeout(onDone, CONFIG.duration);
    return function cancel() { clearTimeout(tagTimer); clearTimeout(endTimer); };
  }

  /* ── Teardown ──
     1) le site est révélé et PEINT sous l'intro encore opaque (le coût de première peinture n'est plus visible) ;
     2) seulement ensuite l'intro s'efface (opacité, compositeur) ;
     3) enfin on retire l'intro et on reprend les animations de la page. */
  function _teardown(ov) {
    function cleanup() {
      if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
      var s = document.getElementById('va-intro-styles');
      if (s && s.parentNode) s.parentNode.removeChild(s);
      document.documentElement.classList.remove('va-intro-on');
      document.documentElement.style.overflow = '';
      if (document.body) document.body.style.overflow = '';
    }
    function fade() { ov.style.opacity = '0'; setTimeout(cleanup, 520); }
    function reveal() {
      if (!document.body) return fade();
      document.body.style.visibility = 'visible';
      var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
      raf(function () { raf(function () { setTimeout(fade, 80); }); });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', reveal, { once: true }); else reveal();
  }

  /* ── Play ── */
  function play() {
    return new Promise(function(resolve) {
      /* Préférence « réduire les animations » : pas d'intro, le site s'affiche tout de suite */
      try { if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { _markPlayed(); resolve(); return; } } catch (e) {}
      _injectStyles(window.innerWidth || 360);
      document.documentElement.classList.add('va-intro-on');
      var ov = _buildOverlay();
      document.documentElement.appendChild(ov);
      document.documentElement.style.overflow = 'hidden';
      if (document.body) document.body.style.overflow = 'hidden';

      var cancelFn = null, finished = false, failsafe = null, earlyReveal = null;
      /* Sortie UNIQUE (fin normale, clic, Échap, délai de sécurité) : idempotente, nettoie minuteries et écouteurs */
      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(failsafe); clearTimeout(earlyReveal);
        document.removeEventListener('keydown', onKey);
        ov.removeEventListener('click', finish);
        try { if (cancelFn) cancelFn(); } catch (e) {}
        _markPlayed();
        _teardown(ov);
        resolve();
      }
      function onKey(e) { if (e.key === 'Escape') finish(); }

      ov.addEventListener('click', finish);
      document.addEventListener('keydown', onKey);
      failsafe = setTimeout(finish, CONFIG.duration + 1500);   // délai de sécurité si le minuteur principal est retardé

      try {
        cancelFn = _run(ov, finish);
        /* Peinture de l'accueil déplacée PENDANT l'intro (overlay opaque) : évite la tâche longue en toute fin */
        earlyReveal = setTimeout(function () { if (!finished && document.body) { document.body.style.visibility = 'visible'; document.documentElement.classList.remove('va-intro-on'); } }, 1500);
      } catch (e) {            // canvas indisponible, etc. : le site doit rester affiché
        finish();
      }
    });
  }

  /* ── API publique ── */
  window.VA_Intro = {
    play:    play,
    skip:    function() { var o = document.getElementById('va-intro-overlay'); if (o) o.click(); },
    reset:   function() { localStorage.removeItem(KEYS.once); sessionStorage.removeItem(KEYS.session); },
    setMode: function(m) { if (['always','once','session'].indexOf(m) >= 0) CONFIG.mode = m; },
  };

  /* ── Auto-play ── */
  /* Le body est caché dès le <head> via style inline (visibility:hidden).
     On le révèle ici : soit après l'animation, soit immédiatement si déjà vue. */
  function _revealBody() {
    if (document.body) { document.body.style.visibility = 'visible'; return; }
    document.addEventListener('DOMContentLoaded', function () { document.body.style.visibility = 'visible'; }, { once: true });
  }

  if (_shouldPlay()) {
    play().then(_revealBody, _revealBody);
  } else {
    _revealBody();
  }

})();
