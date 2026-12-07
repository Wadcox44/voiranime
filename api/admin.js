// api/admin.js
// Endpoint admin unique — toutes les actions sur users et paiements
// POST { action, ...params } + Authorization: Bearer <secret admin>
//
// Actions disponibles :
//   user_list         → liste users avec filtre optionnel
//   user_get          → détail complet d'un user
//   user_block        → bloquer un user (bloque l'accès Premium + features)
//   user_unblock      → débloquer
//   user_premium_set  → activer/désactiver Premium manuellement
//   user_reset_stats  → effacer watchStatus, history, ratings
//   user_feature_flag → activer/désactiver un flag pour un user
//   payment_list      → historique paiements avec filtre status
//   payment_repair    → relancer activation d'un payment_id
//   payment_refund_log→ enregistrer remboursement manuel (pas d'API Pi pour ça)
//   test_premium      → simuler Premium (mode test, daysLeft fictif)
//   admin_reset       → reset compte admin test

import { requireService, PAYMENTS, originAllowed } from './_env.js';
import { sendAlert } from './_alerts.js';
import { getFirestore, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { checkRateLimit } from './_rateLimit.js';
import { applyCors } from './_http.js';
import { requirePiUser } from './_auth.js';
import { bearerMatches } from './_secret.js';

const ADMIN_SECRET   = process.env.ADMIN_SECRET;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const ADMIN_EMAIL    = 'voiranime.admin@gmail.com';

// ── Logger actions critiques ──────────────────────────────────────────────────
async function logAction(db, action, params, result) {
  try {
    await db.collection('logs').add({
      type:      'admin_action',
      action,
      params:    JSON.stringify(params),
      result:    JSON.stringify(result).slice(0, 500),
      timestamp: FieldValue.serverTimestamp(),
    });
  } catch(e) {}
}


// ── buildStats — calcule toutes les stats pour la page admin ─────────────
async function buildStats(db, range = '7d') {
  const now = Date.now();
  const rangeMs = { '24h': 86400000, '7d': 604800000, '30d': 2592000000, '90d': 7776000000, 'all': null };
  const ms    = rangeMs[range] ?? rangeMs['7d'];
  const since = new Date(ms ? now - ms : 0);

  // ── Users ──────────────────────────────────────────────────────────────
  const usersSnap = await db.collection('users').get();
  const allUsers  = usersSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const total     = allUsers.length;

  // Nouveaux dans la période
  const newInRange = allUsers.filter(u => {
    const t = u.firstSeenAt?.toMillis?.() || u.createdAt?.toMillis?.() || 0;
    return t >= since.getTime();
  }).length;

  // Premium actifs
  const premium = allUsers.filter(u => u.isPremium === true);

  // Churners : ont déjà eu un abonnement mais ne sont plus premium
  const churned = allUsers.filter(u => !u.isPremium && u.expiresAt);

  // Utilisateurs ayant annulé (willCancel = true mais encore actifs)
  const willCancelCount = allUsers.filter(u => u.isPremium && u.willCancel === true).length;

  // CORRECTION taux de conversion : exclure les users inscrits depuis moins de 24h
  const eligibleForConversion = allUsers.filter(u => {
    const t = u.firstSeenAt?.toMillis?.() || u.createdAt?.toMillis?.() || 0;
    return t > 0 && (now - t) >= 86400000; // au moins 24h d'ancienneté
  });
  const conversionRate = eligibleForConversion.length > 0
    ? Math.round(premium.length / eligibleForConversion.length * 100) + '%'
    : '0%';

  // CORRECTION taux de churn : inclut willCancel
  const effectiveChurned = churned.length + willCancelCount;
  const churnBase = premium.length + churned.length;
  const churnRate = churnBase > 0
    ? Math.round(effectiveChurned / churnBase * 100) + '%'
    : '0%';

  // Funnel : inscription → première interaction → premium
  const hadAnyActivity = allUsers.filter(u => u.lastSeenAt && u.firstSeenAt &&
    u.lastSeenAt?.toMillis?.() > u.firstSeenAt?.toMillis?.()
  ).length;
  const funnelAuth       = total;
  const funnelActive     = hadAnyActivity;
  const funnelPremium    = premium.length;
  const funnelAuthToActive   = total > 0 ? Math.round(hadAnyActivity / total * 100) + '%' : '0%';
  const funnelActiveToPremium = hadAnyActivity > 0 ? Math.round(premium.length / hadAnyActivity * 100) + '%' : '0%';

  // DAU/MAU (approximation via lastSeenAt)
  const dau24h = allUsers.filter(u => {
    const t = u.lastSeenAt?.toMillis?.() || 0;
    return t >= now - 86400000;
  }).length;
  const mau30d = allUsers.filter(u => {
    const t = u.lastSeenAt?.toMillis?.() || 0;
    return t >= now - 2592000000;
  }).length;
  const dauMauRatio = mau30d > 0 ? Math.round(dau24h / mau30d * 100) + '%' : '0%';

  // Top raisons d'annulation
  const cancelReasons = {};
  allUsers.forEach(u => {
    if (u.cancelReason) {
      cancelReasons[u.cancelReason] = (cancelReasons[u.cancelReason] || 0) + 1;
    }
  });
  const topCancelReasons = Object.entries(cancelReasons)
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({ reason, count }));

  // Temps médian free → premium (en jours)
  const conversionTimes = premium
    .filter(u => u.firstSeenAt && u.activatedAt)
    .map(u => (u.activatedAt?.toMillis?.() - u.firstSeenAt?.toMillis?.()) / 86400000)
    .filter(d => d >= 0 && d < 365);
  const medianConversionDays = conversionTimes.length > 0
    ? Math.round(conversionTimes.sort((a,b) => a-b)[Math.floor(conversionTimes.length / 2)])
    : null;

  // ── Subscriptions ──────────────────────────────────────────────────────
  const subsSnap   = await db.collection('subscriptions').get();
  const allSubs    = subsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const activeSubs = allSubs.filter(s => s.status === 'active');
  const newSubs    = allSubs.filter(s => {
    const t = s.activatedAt?.toMillis?.() || 0;
    return t >= since.getTime();
  });

  const activeMonthly = activeSubs.filter(s => s.plan === 'monthly').length;
  const activeAnnual  = activeSubs.filter(s => s.plan === 'annual').length;

  // Upgrades/downgrades
  const subsByUser = {};
  allSubs.forEach(s => {
    if (!subsByUser[s.piUserId]) subsByUser[s.piUserId] = [];
    subsByUser[s.piUserId].push(s);
  });
  let upgrades = 0, downgrades = 0;
  Object.values(subsByUser).forEach(subs => {
    if (subs.length < 2) return;
    subs.sort((a, b) => (a.activatedAt?.toMillis?.() || 0) - (b.activatedAt?.toMillis?.() || 0));
    for (let i = 1; i < subs.length; i++) {
      if (subs[i-1].plan === 'monthly' && subs[i].plan === 'annual') upgrades++;
      if (subs[i-1].plan === 'annual'  && subs[i].plan === 'monthly') downgrades++;
    }
  });

  // ── Paiements / Transactions ───────────────────────────────────────────
  const txSnap    = await db.collection('transactions').get();
  const allTx     = txSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  const activated = allTx.filter(t => t.status === 'activated');
  const needsRepair = allTx.filter(t => t.status === 'paid_not_activated').length;
  const activatedInRange = activated.filter(t => {
    const ts = t.activatedAt?.toMillis?.() || t.completedAt?.toMillis?.() || 0;
    return ts >= since.getTime();
  }).length;
  const successRate = allTx.length > 0
    ? Math.round(activated.length / allTx.length * 100) + '%' : '0%';

  // ── Revenus ────────────────────────────────────────────────────────────
  const subTx   = activated.filter(t => t.plan === 'monthly' || t.plan === 'annual');
  const donTx   = activated.filter(t => !t.plan || t.plan === 'donation');
  const periodSubTx = subTx.filter(t => {
    const ts = t.activatedAt?.toMillis?.() || t.completedAt?.toMillis?.() || 0;
    return ts >= since.getTime();
  });
  const periodDonTx = donTx.filter(t => {
    const ts = t.activatedAt?.toMillis?.() || t.completedAt?.toMillis?.() || 0;
    return ts >= since.getTime();
  });

  const sumPi = arr => arr.reduce((acc, t) => acc + (parseFloat(t.amount) || 0), 0);
  const allTimeSubscriptions = sumPi(subTx);
  const allTimeDonations     = sumPi(donTx);
  const periodSubscriptions  = sumPi(periodSubTx);
  const periodDonations      = sumPi(periodDonTx);
  const periodTotal          = periodSubscriptions + periodDonations;

  // CORRECTION ARPU : sur abonnés uniques ayant payé, pas juste les actifs
  const uniquePayingUsers = new Set(subTx.map(t => t.piUserId).filter(Boolean)).size;
  const arpu = uniquePayingUsers > 0
    ? Math.round(allTimeSubscriptions / uniquePayingUsers * 100) / 100 : 0;

  // MRR estimé (Monthly Recurring Revenue)
  const mrrMonthly = activeMonthly * 2.49;
  const mrrAnnual  = activeAnnual  * (24.99 / 12);
  const mrr        = Math.round((mrrMonthly + mrrAnnual) * 100) / 100;

  // ── Top animes (vues) ──────────────────────────────────────────────────
  let topAnimes = [];
  try {
    const viewsSnap = await db.collection('stats').doc('views').collection('anime')
      .orderBy('total', 'desc').limit(10).get();
    topAnimes = viewsSnap.docs.map(d => ({ animeId: d.id, views: d.data().total || 0 }));
  } catch(e) {}

  // ── Top favoris ────────────────────────────────────────────────────────
  const favCounts = {};
  allUsers.forEach(u => {
    (u.favorites || []).forEach(f => {
      if (f.id) favCounts[f.id] = { count: (favCounts[f.id]?.count || 0) + 1, title: f.title || f.id };
    });
  });
  const topFavorites = Object.entries(favCounts)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 10)
    .map(([id, v]) => ({ animeId: id, title: v.title, count: v.count }));

  // ── Logs récents ───────────────────────────────────────────────────────
  let recentLogs = [];
  try {
    const logsSnap = await db.collection('logs')
      .orderBy('timestamp', 'desc').limit(20).get();
    recentLogs = logsSnap.docs.map(d => ({ id: d.id, ...d.data() }));
  } catch(e) {}

  return {
    users: {
      total,
      newInRange,
      premiumTotal:       premium.length,
      churnedTotal:       churned.length,
      willCancelCount,
      conversionRate,
      churnRate,
      eligibleCount:      eligibleForConversion.length,
      medianConversionDays,
    },
    funnel: {
      auth:              funnelAuth,
      active:            funnelActive,
      premium:           funnelPremium,
      authToActiveRate:  funnelAuthToActive,
      activeToPremiumRate: funnelActiveToPremium,
    },
    retention: {
      dau: dau24h,
      mau: mau30d,
      dauMauRatio,
    },
    behavior: {
      topAnimes,
      topFavorites,
      topCancelReasons,
    },
    subscriptions: {
      activeTotal:   activeSubs.length,
      activeMonthly,
      activeAnnual,
      newInRange:    newSubs.length,
      upgrades,
      downgrades,
    },
    payments: {
      activatedInRange,
      needsRepair,
      successRate,
    },
    revenue: {
      periodTotal,
      periodSubscriptions,
      periodDonations,
      allTimeTotal:          allTimeSubscriptions + allTimeDonations,
      allTimeSubscriptions,
      allTimeDonations,
      monthlyTxTotal:        subTx.filter(t => t.plan === 'monthly').length,
      annualTxTotal:         subTx.filter(t => t.plan === 'annual').length,
      donsTxTotal:           donTx.length,
      arpu,
      mrr,
    },
    logs: { recent: recentLogs },
  };
}


// ── Anti-spam : store en mémoire (reset à chaque cold start) ─────────────
// Pour un anti-spam persistant, utiliser Firestore. Ici on utilise _rateLimit.js
// qui gère déjà la limite par IP.
// Marge sous les 100 e-mails/jour de l'offre gratuite Resend
const CONTACT_DAILY_CAP = 40;
const CONTACT_SUBJECTS = [
  'bug_technique','probleme_video','anime_manquant','suggestion',
  'probleme_abonnement','compte_pi','partenariat','business','autre'
];
const SUBJECT_LABELS = {
  bug_technique:        '🐛 Bug technique',
  probleme_video:       '📺 Problème lecture vidéo',
  anime_manquant:       '🎌 Anime manquant',
  suggestion:           '💡 Suggestion d\'amélioration',
  probleme_abonnement:  '💳 Problème abonnement / paiement',
  compte_pi:            '⚡ Compte Pi / connexion',
  partenariat:          '🤝 Partenariat',
  business:             '📊 Business',
  autre:                '✏️ Autre',
};
const PRIORITY_LABELS = { low: '🟢 Faible', medium: '🟡 Normale', high: '🔴 Urgente' };

async function actionContact(req, res) {
  // Action publique : seule l'origine du site est admise (navigateurs ; ne remplace pas la limitation)
  const origin = req.headers?.origin;
  if (origin && !originAllowed(origin)) return res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
  const body = req.body || {};

  // Piège à robots : champ invisible rempli = réponse de succès sans aucun envoi ni écriture
  if (typeof body.website === 'string' && body.website.trim() !== '') return res.status(200).json({ ok: true });
  // Délai minimal entre l'affichage du formulaire et l'envoi (un humain met plus de 3 s)
  const elapsed = Number(body.elapsed);
  if (!Number.isFinite(elapsed) || elapsed < 3000) {
    return res.status(400).json({ error: 'Trop rapide.', code: 'TOO_FAST' });
  }

  // ── Limitation : 3 messages / heure et 8 / jour par IP (empreinte non réversible) ──
  if (await checkRateLimit(req, 'contact', 3, 3600, { failClosed: true })
      || await checkRateLimit(req, 'contactday', 8, 86400, { failClosed: true })) {
    return res.status(429).json({ error: 'Trop de messages envoyés. Réessaie plus tard.', code: 'RATE_LIMITED' });
  }

  const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const esc  = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const oneLine = (v) => v.replace(/[\r\n]+/g, ' ');

  // Utilisateur Pi seulement si un jeton est fourni ET vérifié
  let user = null;
  if (req.headers?.authorization) {
    user = await requirePiUser(req, res);
    if (!user) return;
  }
  const subject   = text(body.subject, 64);
  const priority  = ['low', 'medium', 'high'].includes(body.priority) ? body.priority : 'low';
  const message   = typeof body.message === 'string' ? body.message : '';
  const piUserId   = user?.uid || null;
  const piUsername = user?.username || null;
  const firstname = oneLine(text(body.firstname, 80));
  const lastname  = oneLine(text(body.lastname, 80));
  const email     = text(body.email, 200);
  const anime     = text(body.anime, 200);

  // ── Validation ─────────────────────────────────────────────────────────
  const isPiUser = !!user;
  if (!isPiUser && (!firstname || !lastname || !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(email))) {
    return res.status(400).json({ error: 'Prénom, nom et email requis.', code: 'IDENTITY' });
  }
  if (!CONTACT_SUBJECTS.includes(subject)) {
    return res.status(400).json({ error: 'Sujet invalide.', code: 'SUBJECT' });
  }
  const msgClean = message.trim();
  if (!msgClean || msgClean.length < 10) {
    return res.status(400).json({ error: 'Message trop court (min 10 caractères).', code: 'TOO_SHORT' });
  }
  if (msgClean.length > 3000) {
    return res.status(400).json({ error: 'Message trop long (max 3000 caractères).', code: 'TOO_LONG' });
  }

  // ── Anti-spam basique : détecter les URLs multiples ────────────────────
  const urlCount = (msgClean.match(/https?:\/\//g) || []).length;
  if (urlCount > 2) {
    return res.status(400).json({ error: 'Message rejeté (spam détecté).', code: 'SPAM' });
  }

  // ── Construire l'email ─────────────────────────────────────────────────
  const now       = new Date().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  const fromLabel = isPiUser
    ? esc(`@${piUsername || piUserId}`)
    : `${esc(firstname)} ${esc(lastname)} &lt;${esc(email)}&gt;`;
  const subjectLabel  = SUBJECT_LABELS[subject] || subject;
  const priorityLabel = PRIORITY_LABELS[priority] || priority;
  const priorityColor = priority === 'high' ? '#ef4444' : priority === 'medium' ? '#f59e0b' : '#22c55e';

  const html = `
    <div style="font-family:sans-serif;max-width:580px;margin:0 auto;padding:24px;background:#f8fafc;border-radius:12px">
      <h2 style="margin:0 0 4px;color:#0f172a">✉️ Nouveau message — VoirAnime</h2>
      <p style="margin:0 0 20px;color:#64748b;font-size:13px">${now}</p>

      <table style="width:100%;border-collapse:collapse;font-size:14px;margin-bottom:20px">
        <tr style="background:#fff;border-radius:8px">
          <td style="padding:10px 14px;color:#64748b;width:140px">Expéditeur</td>
          <td style="padding:10px 14px;font-weight:700;color:#0f172a">${fromLabel}</td>
        </tr>
        ${isPiUser ? `<tr><td style="padding:10px 14px;color:#64748b">Pi UID</td><td style="padding:10px 14px;font-family:monospace;font-size:12px;color:#7c4dff">${esc(piUserId)}</td></tr>` : `<tr><td style="padding:10px 14px;color:#64748b">Email</td><td style="padding:10px 14px"><a href="mailto:${esc(email)}" style="color:#7c4dff">${esc(email)}</a></td></tr>`}
        <tr>
          <td style="padding:10px 14px;color:#64748b">Sujet</td>
          <td style="padding:10px 14px;font-weight:600">${subjectLabel}</td>
        </tr>
        ${anime ? `<tr><td style="padding:10px 14px;color:#64748b">Anime</td><td style="padding:10px 14px">${esc(anime)}</td></tr>` : ''}
        <tr>
          <td style="padding:10px 14px;color:#64748b">Urgence</td>
          <td style="padding:10px 14px;font-weight:700;color:${priorityColor}">${priorityLabel}</td>
        </tr>
      </table>

      <div style="background:#fff;border-radius:8px;padding:16px;font-size:14px;line-height:1.7;color:#1e293b;white-space:pre-wrap">${esc(msgClean)}</div>

      <hr style="margin:24px 0;border:none;border-top:1px solid #e2e8f0"/>
      <p style="font-size:12px;color:#94a3b8;margin:0">
        VoirAnime · Message reçu via le formulaire de contact
        ${isPiUser ? '· Utilisateur Pi authentifié ✅' : ''}
      </p>
    </div>
  `;

  // ── Envoyer via Resend ─────────────────────────────────────────────────
  if (!RESEND_API_KEY) {
    console.warn('[contact] RESEND_API_KEY manquant');
    return res.status(503).json({ error: 'Service email non configuré.', code: 'UNAVAILABLE' });
  }

  // Plafond global quotidien (offre gratuite Resend : 100 e-mails/jour) ; ne compte que des messages valides, juste avant l'envoi
  if (await checkRateLimit(req, 'contactglobal', CONTACT_DAILY_CAP, 86400, { failClosed: true, global: true })) {
    return res.status(429).json({ error: 'Limite quotidienne atteinte.', code: 'DAILY_CAP' });
  }

  let r;
  try { r = await fetch('https://api.resend.com/emails', {
    signal: AbortSignal.timeout(8000),
    method:  'POST',
    headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from:    'VoirAnime Contact <onboarding@resend.dev>',
      to:      [ADMIN_EMAIL],
      reply_to: isPiUser ? undefined : email,
      subject: `[${priorityLabel}] ${subjectLabel} — ${isPiUser ? '@'+piUsername : firstname+' '+lastname}`,
      html,
    }),
  }); } catch (e) { console.error('[contact] Resend injoignable'); return res.status(502).json({ error: 'Erreur envoi email.', code: 'SEND_FAILED' }); }

  if (!r.ok) {
    console.error('[contact] Resend status', r.status);
    return res.status(502).json({ error: 'Erreur envoi email.', code: 'SEND_FAILED' });
  }

  // ── Log dans Firestore (optionnel, pour historique) ────────────────────
  try {
    const db = getFirestore();
    await db.collection('contacts').add({
      // Métadonnées sans identité, conformément à la politique de confidentialité
      subject, priority,
      messageLength: msgClean.length,
      sentAt: FieldValue.serverTimestamp(),
    });
  } catch(e) { /* non bloquant */ }

  return res.status(200).json({ ok: true });
}

export default async function handler(req, res) {
  if (applyCors(req, res, 'GET, POST')) return;

  // Aucun accès aux données ni appel externe sans configuration valide
  const a2uRequested = req.method === 'POST' && typeof req.body?.action === 'string' && /^a2u_(status|join|advance|approve|revoke|selftest)$/.test(req.body.action);
  const cockpitRequested = req.method === 'POST' && typeof req.body?.action === 'string' && /^cockpit_(reset_(prepare|apply)|whoami|overview)$/.test(req.body.action);
  const hitRequested = req.method === 'POST' && req.body?.action === 'hit';   // mesure d'audience agrégée (aucun secret, aucune donnée personnelle)
  const service = a2uRequested || cockpitRequested || hitRequested ? 'data' : req.method === 'POST' && req.body?.action === 'contact' ? 'contact' : 'admin';
  if (!requireService(res, service)) return;
  // A2U : identité Pi vérifiée côté serveur + liste blanche Firestore ; jamais le secret admin
  if (a2uRequested) {
    const { a2uAction } = await import('./_a2u.js');   // chargé à la demande : stellar-base jamais chargé pour le contact ni en production
    return a2uAction(req, res, req.body.action);
  }

  // Cockpit : identité Pi vérifiée + liste blanche Firestore (config/cockpit) ; jamais le secret admin
  if (cockpitRequested) {
    const { cockpitAction } = await import('./_cockpit.js');
    return cockpitAction(req, res, req.body.action);
  }

  if (hitRequested) {
    const { recordHit } = await import('./_audience.js');
    return recordHit(req, res);
  }

  // ── Handler GET — appelé par la page admin pour login + stats ──────────
  if (req.method === 'GET') {
    const { action, range = '7d' } = req.query || {};
    if (!bearerMatches(req, ADMIN_SECRET))
      return res.status(401).json({ error: 'Unauthorized' });

    try {
      const db = getFirestore();

      if (action === 'stats') {
        const result = await buildStats(db, range);
        return res.status(200).json({ ok: true, ...result });
      }

      return res.status(400).json({ error: `Unknown GET action: ${action}` });
    } catch(e) {
      console.error('[admin GET]', e);
      return res.status(500).json({ error: 'Server error' });
    }
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { action, secret: _ignored, ...params } = req.body || {};

  // ── Action contact — publique, pas de secret requis ───────────────────
  if (action === 'contact') {
    return actionContact(req, res);
  }

  // Auth — toutes les autres actions nécessitent le secret
  if (!bearerMatches(req, ADMIN_SECRET)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!action) return res.status(400).json({ error: 'action required' });

  try {
    const db = getFirestore();
    let result;

    // ── USERS ────────────────────────────────────────────────────────────────
    if (action === 'user_list') {
      const { limit = 50, onlyPremium, onlyBlocked } = params;
      let q = db.collection('users').limit(limit);
      if (onlyPremium) q = q.where('isPremium', '==', true);
      if (onlyBlocked) q = q.where('blocked', '==', true);
      const snap = await q.get();
      result = snap.docs.map(d => ({ id: d.id, ...pick(d.data(),
        ['isPremium','plan','expiresAt','blocked','piUsername','activatedAt','createdAt']
      )}));
    }

    else if (action === 'user_get') {
      const { piUserId } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      const doc = await db.collection('users').doc(piUserId).get();
      if (!doc.exists) return res.status(404).json({ error: 'User not found' });
      // Récupérer aussi ses paiements
      const txSnap = await db.collection('transactions')
        .where('piUserId', '==', piUserId).orderBy('createdAt', 'desc').limit(10).get();
      result = {
        user:     doc.data(),
        payments: txSnap.docs.map(d => ({ id: d.id, ...d.data() })),
      };
    }

    else if (action === 'user_block') {
      const { piUserId, reason } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      await db.collection('users').doc(piUserId).set(
        { blocked: true, blockedAt: FieldValue.serverTimestamp(), blockReason: reason || '' },
        { merge: true }
      );
      result = { ok: true, piUserId, blocked: true };
      sendAlert('users_spike', { newUsers: 1, period: 'action manuelle', piUserId }).catch(() => {});
    }

    else if (action === 'user_unblock') {
      const { piUserId } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      await db.collection('users').doc(piUserId).set(
        { blocked: false, blockReason: null },
        { merge: true }
      );
      result = { ok: true, piUserId, blocked: false };
    }

    else if (action === 'user_premium_set') {
      const { piUserId, enable, plan = 'monthly', days = 30 } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      const expiresAt = enable
        ? Timestamp.fromMillis(Date.now() + days * 86400000)
        : null;
      await db.collection('users').doc(piUserId).set({
        isPremium:   !!enable,
        plan:        enable ? plan : null,
        expiresAt,
        manualOverride: true,
        overrideAt:  FieldValue.serverTimestamp(),
      }, { merge: true });
      result = { ok: true, piUserId, isPremium: !!enable, expiresAt: expiresAt?.toMillis() };
      if (enable) sendAlert('new_subscriber', { piUserId, plan }).catch(() => {});
      else        sendAlert('new_churn',      { piUserId, plan }).catch(() => {});
    }

    else if (action === 'user_reset_stats') {
      // Reset côté Firestore uniquement — localStorage est côté client
      const { piUserId } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      await db.collection('users').doc(piUserId).set(
        { resetAt: FieldValue.serverTimestamp() },
        { merge: true }
      );
      result = { ok: true, piUserId, note: 'resetAt updated — client clears localStorage on next load' };
    }

    else if (action === 'user_feature_flag') {
      const { piUserId, flag, enable } = params;
      if (!piUserId || !flag) return res.status(400).json({ error: 'piUserId and flag required' });
      await db.collection('users').doc(piUserId).set(
        { [`flags.${flag}`]: !!enable },
        { merge: true }
      );
      result = { ok: true, piUserId, flag, enabled: !!enable };
    }

    // ── PAIEMENTS ────────────────────────────────────────────────────────────
    else if (action === 'payment_list') {
      const { status, limit = 50, piUserId } = params;
      let q = db.collection('transactions').orderBy('createdAt', 'desc').limit(limit);
      if (status)   q = db.collection('transactions').where('status', '==', status).limit(limit);
      if (piUserId) q = db.collection('transactions').where('piUserId', '==', piUserId).limit(limit);
      const snap = await q.get();
      result = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    }

    else if (action === 'payment_repair') {
      if (!PAYMENTS.subscriptions) return res.status(503).json({ error: 'SERVICE_DISABLED', service: 'subscriptions' });
      const { paymentId } = params;
      if (!paymentId) return res.status(400).json({ error: 'paymentId required' });
      // La route pi-repair n'existe pas : aucune délégation, aucun secret transmis
      return res.status(501).json({ error: 'NOT_IMPLEMENTED' });
    }

    else if (action === 'payment_refund_log') {
      // Pi Network n'a pas d'API de remboursement — on log manuellement
      const { paymentId, piUserId, amount, reason } = params;
      if (!paymentId) return res.status(400).json({ error: 'paymentId required' });
      await db.collection('transactions').doc(paymentId).set(
        { status: 'refunded', refundedAt: FieldValue.serverTimestamp(), refundReason: reason || '', amount: amount || null },
        { merge: true }
      );
      // Désactiver le Premium si concerné
      if (piUserId) {
        await db.collection('users').doc(piUserId).set(
          { isPremium: false, plan: null },
          { merge: true }
        );
      }
      result = { ok: true, paymentId, refunded: true };
      sendAlert('payment_failed', { paymentId, piUserId, plan: 'refund' }).catch(() => {});
    }

    // ── MODE TEST ────────────────────────────────────────────────────────────
    else if (action === 'test_premium') {
      const { piUserId, days = 1 } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      const expiresAt = Timestamp.fromMillis(Date.now() + days * 86400000);
      await db.collection('users').doc(piUserId).set({
        isPremium: true, plan: 'monthly', expiresAt,
        testMode: true, testSetAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      result = { ok: true, piUserId, testPremium: true, expiresIn: `${days}d` };
    }

    else if (action === 'admin_reset') {
      const { piUserId } = params;
      if (!piUserId) return res.status(400).json({ error: 'piUserId required' });
      await db.collection('users').doc(piUserId).set({
        isPremium: false, plan: null, expiresAt: null,
        blocked: false, testMode: false, resetAt: FieldValue.serverTimestamp(),
      }, { merge: true });
      result = { ok: true, piUserId, reset: true };
    }

    // ── STATS RAPIDES (lit stats/global pré-agrégé) ────────────────────────────
    else if (action === 'stats_quick') {
      const statsDoc = await db.collection('stats').doc('global').get();
      result = statsDoc.exists ? statsDoc.data() : { error: 'No stats yet — run cron-stats first' };
    }

    else {
      return res.status(400).json({ error: `Unknown action: ${action}` });
    }

    // Logger toutes les actions critiques
    const CRITICAL = ['user_block','user_unblock','user_premium_set','payment_refund_log','admin_reset'];
    if (CRITICAL.includes(action)) await logAction(db, action, params, result);

    return res.status(200).json({ ok: true, action, result });

  } catch(e) {
    console.error('[admin]', action, e);
    return res.status(500).json({ error: 'Server error' });
  }
}

function pick(obj, keys) {
  const r = {};
  keys.forEach(k => { if (obj[k] !== undefined) r[k] = obj[k]; });
  return r;
}
