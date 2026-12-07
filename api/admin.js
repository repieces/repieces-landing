// POST /api/admin — fonctions d'administration qui ont besoin du serveur.
//   'whoami'  : droits de l'admin connecté (owner / support / catalogue / finance) et état 2FA
//   'status'  : état des intégrations (présence des variables, jamais leurs valeurs)
//   'imports' : imports de stock de tous les vendeurs (catalogue), avec erreurs ligne par ligne
//   'log'     : journal des actions administratives, paginé et filtré côté serveur
//   'wa-list' / 'wa-send' / 'wa-ia' / 'wa-lu' : messagerie WhatsApp (lire, répondre en humain, pause / reprise de l'IA)
const C = require('../lib/common');

const set = (k) => !!(process.env[k] && String(process.env[k]).trim());

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  const perms = C.adminPermsOf(user, me);
  if (!perms.length) throw C.httpErr(403, me && me.role === 'admin' && me.mfa === true ? 'Validez votre code de double authentification pour accéder à l’administration.' : 'Réservé à l’équipe Repieces.');
  const b = req.json || {};
  const can = (p) => perms.includes('owner') || perms.includes(p);

  if (b.action === 'whoami') return res.status(200).json({ perms, mfa: me && me.mfa === true, aal: user.aal });

  if (b.action === 'status') {
    const sk = process.env.STRIPE_SECRET_KEY || '';
    return res.status(200).json({
      stripe: { ok: !!sk, live: /^sk_live_/.test(sk), webhook: set('STRIPE_WEBHOOK_SECRET') },
      boxtal: { ok: set('BOXTAL_ACCESS_KEY') && set('BOXTAL_SECRET_KEY'), env: process.env.BOXTAL_ENV || 'non précisé', etiquettes: set('BOXTAL_LABELS') },
      plaque: { ok: set('REGCHECK_USERNAME') },
      email: { ok: set('SMTP_HOST') && set('SMTP_USER') && set('SMTP_PASS'), hook: set('SEND_EMAIL_HOOK_SECRET') },
      ia: { ok: set('ANTHROPIC_API_KEY') },
      whatsapp: { ok: set('WHATSAPP_TOKEN') && set('WHATSAPP_PHONE_ID'), verify: set('WHATSAPP_VERIFY_TOKEN'), signature: set('WHATSAPP_APP_SECRET'), secretForme: (() => { const v = String(process.env.WHATSAPP_APP_SECRET || ''); return { longueur: v.length, espaces: v !== v.trim(), hex32: /^[0-9a-f]{32}$/.test(v.trim()), debut: v.trim().slice(0, 4) }; })() },
      cron: { secret: set('CRON_SECRET') },
      leads: { secret: set('LEAD_SECRET') },
    });
  }

  if (b.action === 'imports') {
    if (!can('catalogue') && !can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « catalogue ».');
    const { data, error } = await sb.from('vehicules').select('id,data').like('id', 'import:%').order('id', { ascending: false }).limit(300);
    if (error) throw C.httpErr(500, error.message);
    const imports = (data || []).map((r) => { const [, sid] = r.id.split(':'); return { ...r.data, key: r.id, sellerId: sid }; })
      .sort((a, b2) => (b2.at || 0) - (a.at || 0));
    return res.status(200).json({ imports });
  }

  if (b.action === 'log') {
    const page = Math.max(0, +b.page || 0), per = Math.min(100, Math.max(10, +b.per || 50));
    let q = sb.from('admin_log').select('*', { count: 'exact' }).order('id', { ascending: false }).range(page * per, page * per + per - 1);
    if (b.cible) q = q.eq('cible', String(b.cible));
    if (b.cibleId) q = q.eq('cible_id', String(b.cibleId));
    if (b.action2) q = q.eq('action', String(b.action2));
    const { data, count, error } = await q;
    if (error) throw C.httpErr(500, error.message);
    return res.status(200).json({ rows: data || [], total: count || 0, page, per });
  }

  // Messagerie WhatsApp Repieces : conversations de l'assistant, reprise par un humain
  if (b.action === 'wa-list') {
    if (!can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « support ».');
    const { data, error } = await sb.from('vehicules').select('id,data').like('id', 'wa:%').limit(300);
    if (error) throw C.httpErr(500, error.message);
    const convs = (data || []).map((r) => ({ num: r.id.slice(3), ...r.data })).sort((x, y) => (y.updated || 0) - (x.updated || 0));
    return res.status(200).json({ convs, configure: set('WHATSAPP_TOKEN') && set('WHATSAPP_PHONE_ID') });
  }
  // Abonne l'app Meta au compte WhatsApp Business (webhooks), avec le jeton du serveur
  if (b.action === 'wa-subscribe') {
    if (!can('owner')) throw C.httpErr(403, 'Réservé au propriétaire.');
    const waba = String(b.waba || '').replace(/\D/g, ''); if (!waba || !set('WHATSAPP_TOKEN')) throw C.httpErr(400, 'Compte WhatsApp ou jeton manquant');
    const G = `https://graph.facebook.com/${process.env.WHATSAPP_API_VERSION || 'v23.0'}`; const H = { authorization: `Bearer ${String(process.env.WHATSAPP_TOKEN).trim()}` };
    const r1 = await fetch(`${G}/${waba}/subscribed_apps`, { method: 'POST', headers: H }); const j1 = await r1.json().catch(() => ({}));
    const r2 = await fetch(`${G}/${waba}/subscribed_apps`, { headers: H }); const j2 = await r2.json().catch(() => ({}));
    const r3 = await fetch(`${G}/${process.env.WHATSAPP_PHONE_ID}?fields=display_phone_number,verified_name,status,platform_type`, { headers: H }); const j3 = await r3.json().catch(() => ({}));
    await C.adminLog(sb, user, me, 'whatsapp-abonnement', 'whatsapp', waba, { ok: !!j1.success });
    return res.status(200).json({ subscribe: j1, apps: j2, numero: j3 });
  }
  if (b.action === 'wa-send' || b.action === 'wa-ia' || b.action === 'wa-lu') {
    if (!can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « support ».');
    const num = String(b.num || '').replace(/\D/g, ''); if (!num) throw C.httpErr(400, 'Numéro manquant');
    const id = `wa:${num}`; const { data: row } = await sb.from('vehicules').select('data').eq('id', id).maybeSingle();
    const conv = (row && row.data) || null; if (!conv) throw C.httpErr(404, 'Conversation introuvable');
    const now = Date.now();
    if (b.action === 'wa-lu') { conv.unread = 0; await sb.from('vehicules').upsert({ id, data: conv }); return res.status(200).json({ conv: { num, ...conv } }); }
    if (b.action === 'wa-ia') { conv.humanUntil = b.pause ? now + 24 * 3600e3 : null; conv.unread = 0; await sb.from('vehicules').upsert({ id, data: conv });
      await C.adminLog(sb, user, me, b.pause ? 'whatsapp-pause-ia' : 'whatsapp-reprise-ia', 'whatsapp', num, {}); return res.status(200).json({ conv: { num, ...conv } }); }
    const text = String(b.text || '').trim().slice(0, 3000); if (!text) throw C.httpErr(400, 'Message vide');
    // Meta n'autorise un message libre que dans les 24 h qui suivent le dernier message du client
    if (!conv.lastIn || now - conv.lastIn > 24 * 3600e3) throw C.httpErr(409, 'Plus de 24 h depuis le dernier message du client : WhatsApp n’autorise plus de réponse libre. Attendez qu’il réécrive.');
    const sent = await require('./whatsapp').send(num, text);
    if (sent !== true) throw C.httpErr(502, 'WhatsApp a refusé l’envoi' + (sent ? ' : ' + sent : ' (numéro pas encore relié à Meta)'));
    conv.turns = [...(conv.turns || []), { role: 'assistant', content: text, at: now, par: (me && me.nom) || 'Repieces' }].slice(-30);
    conv.humanUntil = now + 24 * 3600e3; conv.unread = 0; conv.updated = now;
    await sb.from('vehicules').upsert({ id, data: conv });
    await C.adminLog(sb, user, me, 'whatsapp-reponse', 'whatsapp', num, { extrait: text.slice(0, 120) });
    return res.status(200).json({ conv: { num, ...conv } });
  }

  throw C.httpErr(400, 'Action inconnue');
});
