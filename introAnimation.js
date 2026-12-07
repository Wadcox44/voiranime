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

  function _easeOut(t)  { return 1 - Math.pow(1 - t, 4); }
  function _smooth(t)   { return t * t * (3 - 2 * t); }

  /* ── Injection CSS ── */
  function _injectStyles() {
    if (document.getElementById('va-intro-styles')) return;
    var s = document.createElement('style');
    s.id = 'va-intro-styles';
    s.textContent = [
      '#va-intro-overlay {',
        'position:fixed !important;',
        'top:0 !important; left:0 !important;',
        'right:0 !important; bottom:0 !important;',
        'width:100% !important; height:100% !important;',
        'z-index:999999 !important;',
        'background:#000 !important;',
        'overflow:hidden !important;',
        'transform:none !important;',
        'animation:none !important;',
        'margin:0 !important; padding:0 !important;',
        'cursor:pointer;',
        'transition:opacity 0.5s ease;',
      '}',
      '#va-intro-bg {',
        'position:absolute; inset:0; pointer-events:none;',
        'background:radial-gradient(circle 65vw at 50% 50%, rgba(30,4,42,0.5) 0, rgba(0,0,0,0) 100%);',
        'opacity:0; transition:opacity 0.6s linear;',
      '}',
      '#va-intro-bg.on { opacity:1; }',
      /* Le site, masqué sous l'intro, ne fait aucun travail d'animation pendant celle-ci */
      'html.va-intro-on body, html.va-intro-on body * { animation-play-state:paused !important; }',
      '#va-intro-canvas {',
        'position:absolute; inset:0;',
        'width:100%; height:100%;',
        'pointer-events:none;',
      '}',
      '#va-intro-logo {',
        'position:absolute;',
        'left:50%; top:50%;',
        'transform:translate(-50%,-50%) scale(1.2);',
        'text-align:center;',
        'z-index:10;',
        'pointer-events:none;',
        'opacity:0;',
        'filter:blur(4px);',
        'white-space:nowrap;',
        'will-change:opacity,transform,filter;',
      '}',
      '#va-intro-logo.visible {',
        'opacity:1;',
        'transform:translate(-50%,-50%) scale(1);',
        'filter:blur(0px);',
        'transition:opacity 1.2s cubic-bezier(0.16,1,0.3,1),',
          'transform 1.3s cubic-bezier(0.16,1,0.3,1),',
          'filter 1.1s ease;',
      '}',
      '#va-intro-wordmark {',
        'font-family:Outfit,system-ui,-apple-system,sans-serif;',
        'font-size:clamp(1.8rem,7vw,3rem);',
        'font-weight:900;',
        'letter-spacing:-0.5px;',
        'display:inline-block;',
        'transform:skewX(-4deg);',
        'line-height:1;',
      '}',
      '#va-intro-voir  { color:#ffffff; display:inline-block; }',
      '#va-intro-anime {',
        'color:#22d3ee; display:inline-block;',
        'transition:text-shadow 1s ease;',
      '}',
      '#va-intro-tagline {',
        'display:block;',
        'font-family:Outfit,system-ui,-apple-system,sans-serif;',
        'font-size:0.72rem;',
        'font-weight:600;',
        'letter-spacing:0.35em;',
        'text-transform:uppercase;',
        'color:#22d3ee;',
        'opacity:0.85;',
        'margin-top:14px;',
        'text-shadow:0 0 12px rgba(34,211,238,0.6),0 0 28px rgba(34,211,238,0.25);',
      '}',
    ].join('\n');
    document.head.appendChild(s);
  }

  /* ── Construction overlay ── */
  function _buildOverlay() {
    var ov = document.createElement('div');
    ov.id = 'va-intro-overlay';
    ov.setAttribute('aria-hidden', 'true');
    ov.innerHTML = [
      '<div id="va-intro-bg"></div>',
      '<canvas id="va-intro-canvas"></canvas>',
      '<div id="va-intro-logo">',
        '<div id="va-intro-wordmark">',
          '<span id="va-intro-voir">Voir</span>',
          '<span id="va-intro-anime">Anime</span>',
        '</div>',
        '<span id="va-intro-tagline">' + (window.I18N ? window.t('nav.tagline').replace(/\.$/, '') : 'Découvre autrement') + '</span>',
      '</div>',
    ].join('');
    return ov;
  }

  /* ── Séquence ── */
  function _run(ov, onDone) {
    var cv      = document.getElementById('va-intro-canvas');
    var ctx     = cv.getContext('2d');
    if (!ctx) throw new Error('canvas indisponible');
    var logo    = document.getElementById('va-intro-logo');
    var anime   = document.getElementById('va-intro-anime');

    var W, H;
    function resize() {
      W = cv.width  = window.innerWidth;
      H = cv.height = window.innerHeight;
    }
    resize();
    window.addEventListener('resize', resize, { passive: true });

    /* Pétales */
    var petals = (function() {
      var arr = [];
      for (var i = 0; i < 32; i++) {
        arr.push({
          x: Math.random() * window.innerWidth,
          y: -20 - Math.random() * window.innerHeight * 0.5,
          r: 2 + Math.random() * 2.8,
          vx: (Math.random() - 0.5) * 0.7,
          vy: 1.3 + Math.random() * 1.6,
          rot: Math.random() * Math.PI * 2,
          vrot: (Math.random() - 0.5) * 0.05,
          o: 0, maxO: 0.25 + Math.random() * 0.32,
          born: Math.random() * 250,
          hue: 338 + Math.random() * 25,
          fill: '',
        });
        arr[i].fill = 'hsl(' + arr[i].hue + ',72%,82%)';
      }
      return arr;
    })();

    var dur     = CONFIG.duration;
    var start   = performance.now();
    var animId  = null;
    var logoShown = false;
    var timers  = [];
    var bgOn = false, glowSet = false, lastT = 0, frames = 0, slow = 0;

    var T_BLADE  = 300;
    var T_IMPACT = 720;
    var T_LOGO   = 1020;
    var T_GLOW   = 2200;

    function tick(now) {
      var el = now - start;
      var p  = Math.min(el / dur, 1);

      ctx.clearRect(0, 0, W, H);
      if (!bgOn) { bgOn = true; document.getElementById('va-intro-bg').classList.add('on'); }

      /* Qualité adaptative : si les 20 premières images sont lentes (téléphone modeste), moins de pétales */
      if (lastT) {
        if (frames < 20) { slow += now - lastT; frames++; if (frames === 20 && slow / 20 > 28) petals.length = Math.min(petals.length, 14); }
      }
      lastT = now;

      /* Pétales */
      petals.forEach(function(pt) {
        if (el < pt.born) return;
        pt.y += pt.vy;
        pt.x += pt.vx + Math.sin(el * 0.001 + pt.rot) * 0.3;
        pt.rot += pt.vrot;
        pt.o = Math.min(pt.o + 0.008, pt.maxO);
        if (pt.y > H + 12) { pt.y = -12; pt.x = Math.random() * W; pt.o = 0; pt.born = el + 150; }
        var cs = Math.cos(pt.rot), sn = Math.sin(pt.rot);
        ctx.setTransform(cs, sn, -sn, cs, pt.x, pt.y);
        ctx.globalAlpha = pt.o;
        ctx.beginPath();
        ctx.ellipse(0, 0, pt.r, pt.r * 1.65, 0, 0, Math.PI * 2);
        ctx.fillStyle = pt.fill;
        ctx.fill();
      });
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;

      /* Lame horizontale */
      if (el >= T_BLADE && el < T_IMPACT + 150) {
        var bp  = _easeOut(Math.min((el - T_BLADE) / 400, 1));
        var cx  = (-W * 0.05) + (W * 1.1) * bp;
        var cy  = H / 2;
        var trl = W * 0.38;
        var tx  = Math.max(-W * 0.05, cx - trl);

        /* traîne large */
        var tg = ctx.createLinearGradient(tx, 0, cx, 0);
        tg.addColorStop(0,    'rgba(200,230,255,0)');
        tg.addColorStop(0.5,  'rgba(220,240,255,0.07)');
        tg.addColorStop(0.85, 'rgba(255,255,255,0.25)');
        tg.addColorStop(1,    'rgba(255,255,255,0)');
        ctx.fillStyle = tg;
        ctx.fillRect(tx, cy - 10, cx - tx, 20);

        /* fils de lame */
        [[0, 0.95], [3, 0.5], [-3, 0.35]].forEach(function(l) {
          var off = l[0], alpha = l[1];
          var lg2 = ctx.createLinearGradient(tx, 0, cx, 0);
          lg2.addColorStop(0,   'rgba(200,230,255,0)');
          lg2.addColorStop(0.6, 'rgba(255,255,255,' + (alpha * 0.5) + ')');
          lg2.addColorStop(1,   'rgba(255,255,255,' + alpha + ')');
          ctx.beginPath();
          ctx.moveTo(tx, cy + off);
          ctx.lineTo(cx, cy + off);
          ctx.strokeStyle = lg2;
          ctx.lineWidth = off === 0 ? 1.5 : 0.6;
          ctx.stroke();
        });

        /* éclat au front */
        if (bp < 0.98) {
          var eg = ctx.createRadialGradient(cx, cy, 0, cx, cy, 28);
          eg.addColorStop(0,    'rgba(255,255,255,0.95)');
          eg.addColorStop(0.35, 'rgba(220,240,255,0.45)');
          eg.addColorStop(1,    'rgba(255,255,255,0)');
          ctx.fillStyle = eg;
          ctx.beginPath();
          ctx.arc(cx, cy, 28, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      /* Flash d'impact */
      if (el >= T_IMPACT) {
        var fp = _smooth(Math.min((el - T_IMPACT) / 160, 1));
        if (fp < 1) {
          ctx.fillStyle = 'rgba(255,255,255,' + (fp * (1 - fp) * 4) + ')';
          ctx.fillRect(0, 0, W, H);
        }
      }

      /* Ligne de coupure persistante */
      if (el >= T_IMPACT) {
        var la = 1 - _smooth(Math.min((el - T_IMPACT) / 950, 1));
        if (la > 0) {
          var lc = ctx.createLinearGradient(0, 0, W, 0);
          lc.addColorStop(0,   'rgba(220,240,255,0)');
          lc.addColorStop(0.2, 'rgba(255,255,255,' + (la * 0.7) + ')');
          lc.addColorStop(0.8, 'rgba(220,240,255,' + (la * 0.7) + ')');
          lc.addColorStop(1,   'rgba(220,240,255,0)');
          ctx.strokeStyle = lc;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(0, H / 2);
          ctx.lineTo(W, H / 2);
          ctx.stroke();
        }

        /* écartement subtil */
        var sp   = _easeOut(Math.min((el - T_IMPACT) / 600, 1));
        var fade = 1 - _smooth(Math.min((el - T_IMPACT) / 900, 1));
        if (fade > 0 && sp > 0) {
          var gap = sp * 10 * fade;
          ctx.fillStyle = 'rgba(200,230,255,' + (fade * 0.12) + ')';
          ctx.fillRect(0, H / 2 - gap, W, gap * 2);
        }
      }

      /* Logo */
      if (el >= T_LOGO && !logoShown) {
        logoShown = true;
        logo.classList.add('visible');
      }

      /* Glow cyan */
      if (el >= T_GLOW && !glowSet) {
        glowSet = true;
        anime.style.textShadow = '0 0 35px rgba(34,211,238,0.55),0 0 70px rgba(34,211,238,0.18)';
      }

      if (p < 1) {
        animId = requestAnimationFrame(tick);
      } else {
        window.removeEventListener('resize', resize);
        onDone();
      }
    }

    animId = requestAnimationFrame(tick);

    return function cancel() {
      cancelAnimationFrame(animId);
      window.removeEventListener('resize', resize);
    };
  }

  /* ── Teardown ── */
  function _teardown(ov) {
    ov.style.opacity = '0';
    setTimeout(function() {
      if (ov && ov.parentNode) ov.parentNode.removeChild(ov);
      var s = document.getElementById('va-intro-styles');
      if (s && s.parentNode) s.parentNode.removeChild(s);
      document.documentElement.classList.remove('va-intro-on');
      document.documentElement.style.overflow = '';
      document.body.style.overflow = '';
      // Révéler le body une fois l'overlay totalement supprimé
      document.body.style.visibility = 'visible';
    }, 520);
  }

  /* ── Play ── */
  function play() {
    return new Promise(function(resolve) {
      /* Préférence « réduire les animations » : pas d'intro, le site s'affiche tout de suite */
      try { if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { _markPlayed(); resolve(); return; } } catch (e) {}
      _injectStyles();
      document.documentElement.classList.add('va-intro-on');
      var ov = _buildOverlay();
      document.documentElement.appendChild(ov);
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';

      var cancelFn = null, finished = false, failsafe = null;

      /* Sortie UNIQUE (fin normale, clic, Échap, délai de sécurité) : idempotente, nettoie minuteries et écouteurs */
      function finish() {
        if (finished) return;
        finished = true;
        clearTimeout(failsafe);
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
      failsafe = setTimeout(finish, CONFIG.duration + 1500);

      try {
        cancelFn = _run(ov, finish);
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
    document.body.style.visibility = 'visible';
  }

  if (_shouldPlay()) {
    play().then(_revealBody, _revealBody);
  } else {
    _revealBody();
  }

})();
