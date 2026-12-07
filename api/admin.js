// POST /api/admin — fonctions d'administration qui ont besoin du serveur.
//   'whoami'  : droits de l'admin connecté (owner / support / catalogue / finance) et état 2FA
//   'status'  : état des intégrations (présence des variables, jamais leurs valeurs)
//   'imports' : imports de stock de tous les vendeurs (catalogue), avec erreurs ligne par ligne
//   'log'     : journal des actions administratives, paginé et filtré côté serveur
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
      whatsapp: { ok: set('WHATSAPP_TOKEN') && set('WHATSAPP_PHONE_ID'), verify: set('WHATSAPP_VERIFY_TOKEN'), signature: set('WHATSAPP_APP_SECRET') },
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

  throw C.httpErr(400, 'Action inconnue');
});
