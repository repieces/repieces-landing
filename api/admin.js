// POST /api/admin — fonctions d'administration qui ont besoin du serveur.
//   'whoami'  : droits de l'admin connecté (owner / support / catalogue / finance) et état 2FA
//   'status'  : état des intégrations (présence des variables, jamais leurs valeurs)
//   'imports' : imports de stock de tous les vendeurs (catalogue), avec erreurs ligne par ligne
//   'order-mails' : renvoyer les e-mails de confirmation d'une commande
//   'log'     : journal des actions administratives, paginé et filtré côté serveur
//   'registre' / 'registre-ecarter' / 'registre-fusion' / 'registre-rebuild' : registre des demandes non satisfaites
//   'wa-list' / 'wa-send' / 'wa-ia' / 'wa-lu' : messagerie WhatsApp (lire, répondre en humain, pause / reprise de l'IA)
const C = require('../lib/common');
const R = require('../lib/registre');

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

  if (b.action === 'order-mails') {
    // Renvoie les e-mails de confirmation d'une commande payée (acheteur + vendeur) et note le résultat.
    if (!can('support')) throw C.httpErr(403, 'Réservé au support.');
    const o = await C.getDoc(sb, 'commandes', String(b.orderId || ''));
    if (!o) throw C.httpErr(404, 'Commande introuvable');
    if (['attente_paiement', 'annulee'].includes(o.status)) throw C.httpErr(409, 'Commande non payée');
    const seller = await C.getDoc(sb, 'comptes', o.sellerId); const buyer = await C.getDoc(sb, 'comptes', o.buyerId);
    const r = await require('./stripe/webhook').orderMails(sb, o, seller, buyer && buyer.email);
    await C.adminLog(sb, user, me, 'order-mails', 'commande', o.id, r).catch(() => {});
    return res.status(200).json(r);
  }
  if (b.action === 'misses') {
    if (!can('catalogue') && !can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « catalogue ».');
    const days = Math.min(90, Math.max(1, parseInt(b.days, 10) || 30));
    const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const { data, error } = await sb.from('vehicules').select('id,data').like('id', 'miss:%').limit(20000);
    if (error) throw C.httpErr(500, error.message);
    const agg = new Map();
    for (const r of data || []) { const [, day, type, ...rest] = r.id.split(':'); if (day < since) continue; const k = type + ':' + rest.join(':'); const d = r.data || {};
      const a = agg.get(k) || { type, q: d.q, n: 0, jours: 0, last: 0, veh: [] }; a.n += d.n || 0; a.jours += 1; if ((d.last || 0) > a.last) { a.last = d.last; a.q = d.q || a.q; }
      for (const v of d.veh || []) if (!a.veh.includes(v) && a.veh.length < 5) a.veh.push(v); agg.set(k, a); }
    const list = [...agg.values()].sort((x, y) => y.n - x.n || y.last - x.last).slice(0, 200);
    return res.status(200).json({ days, total: list.reduce((s, x) => s + x.n, 0), list });
  }

  if (b.action === 'registre' || b.action === 'registre-rebuild') {
    // Registre des demandes non satisfaites : besoins (sans donnée personnelle) + indicateurs de satisfaction.
    if (!can('catalogue') && !can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « catalogue ».');
    const list = b.action === 'registre-rebuild' ? await R.rebuild(sb) : await R.load(sb);
    if (b.action === 'registre-rebuild') await C.adminLog(sb, user, me, 'registre-rebuild', 'registre', null, { besoins: list.length });
    const { data: dm } = await sb.from('demandes').select('data').limit(5000);
    const D = (dm || []).map((r) => r.data || {});
    const now = Date.now(); const mois = [];
    for (let i = 0; i < 6; i++) { const d = new Date(now); d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); d.setUTCMonth(d.getUTCMonth() - i); const f = new Date(d); f.setUTCMonth(f.getUTCMonth() + 1);
      mois.push({ mois: d.toISOString().slice(0, 7), ...R.stats(D, d.getTime(), Math.min(f.getTime(), now + 1)) }); }
    const parStatut = {}; for (const n of list) parStatut[n.statut] = (parStatut[n.statut] || 0) + 1;
    return res.status(200).json({ besoins: list.slice(0, 1000), total: list.length, parStatut, mois, semaine: R.stats(D, now - 7 * R.DAY, now + 1), majAt: Math.max(0, ...list.map((n) => n.majAt || 0)) });
  }
  if (b.action === 'registre-ecarter') {
    // Écarter (pièce interdite, test, absurde) ou réactiver un besoin ; tracé dans le journal d'audit.
    if (!can('catalogue') && !can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « catalogue ».');
    const key = String(b.key || '').slice(0, 120); const id = 'need:' + key;
    const { data: row } = await sb.from('vehicules').select('data').eq('id', id).maybeSingle();
    if (!row) throw C.httpErr(404, 'Besoin introuvable (lancez « Mettre à jour » d’abord)');
    const n = row.data || {};
    const next = b.reactiver ? { ...n, statut: (n.offres || []).length ? 'offre_dispo' : 'ouvert', ecarte: null, fusionneDans: null }
      : { ...n, statut: 'ecarte', ecarte: { raison: String(b.raison || 'écarté').slice(0, 200), par: (me && me.nom) || user.email || '', at: Date.now() } };
    await sb.from('vehicules').upsert({ id, data: next });
    await C.adminLog(sb, user, me, b.reactiver ? 'registre-reactiver' : 'registre-ecarter', 'besoin', key, { raison: b.raison || '' });
    return res.status(200).json({ ok: true, besoin: next });
  }
  if (b.action === 'registre-fusion') {
    // Deux besoins identiques : « de » est écarté et pointe vers « vers » ; ses signaux restent comptés dans les indicateurs.
    if (!can('catalogue') && !can('support')) throw C.httpErr(403, 'Réservé aux administrateurs « catalogue ».');
    const de = String(b.de || '').slice(0, 120), vers = String(b.vers || '').slice(0, 120);
    if (!de || !vers || de === vers) throw C.httpErr(400, 'Deux besoins différents attendus');
    const [{ data: r1 }, { data: r2 }] = await Promise.all([sb.from('vehicules').select('data').eq('id', 'need:' + de).maybeSingle(), sb.from('vehicules').select('data').eq('id', 'need:' + vers).maybeSingle()]);
    if (!r1 || !r2) throw C.httpErr(404, 'Besoin introuvable');
    const a = r1.data || {}, v = r2.data || {};
    const somme = (x, y) => ({ recherche: (+x.recherche || 0) + (+y.recherche || 0), wa: (+x.wa || 0) + (+y.wa || 0), demande: (+x.demande || 0) + (+y.demande || 0), alerte: (+x.alerte || 0) + (+y.alerte || 0) });
    const v2 = { ...v, src: somme(v.src || {}, a.src || {}), signaux: (+v.signaux || 0) + (+a.signaux || 0), refs: [...new Set([...(v.refs || []), ...(a.refs || [])])].slice(0, 5), veh: [...new Set([...(v.veh || []), ...(a.veh || [])])].slice(0, 5), fusions: [...new Set([...(v.fusions || []), de])] };
    const a2 = { ...a, statut: 'ecarte', fusionneDans: vers, ecarte: { raison: 'fusionné', par: (me && me.nom) || user.email || '', at: Date.now() } };
    await sb.from('vehicules').upsert([{ id: 'need:' + vers, data: v2 }, { id: 'need:' + de, data: a2 }]);
    await C.adminLog(sb, user, me, 'registre-fusion', 'besoin', vers, { de });
    return res.status(200).json({ ok: true });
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
    // « Suivi conseiller » 24 h : l'IA continue de répondre 24/24 (règle métier), elle sait seulement qu'un conseiller suit la conversation.
    if (b.action === 'wa-ia') { conv.humanUntil = b.pause ? now + 24 * 3600e3 : null; conv.unread = 0; await sb.from('vehicules').upsert({ id, data: conv });
      await C.adminLog(sb, user, me, b.pause ? 'whatsapp-pause-ia' : 'whatsapp-reprise-ia', 'whatsapp', num, {}); return res.status(200).json({ conv: { num, ...conv } }); }
    const text = String(b.text || '').trim().slice(0, 3000); if (!text) throw C.httpErr(400, 'Message vide');
    // Meta n'autorise un message libre que dans les 24 h qui suivent le dernier message du client
    if (!conv.lastIn || now - conv.lastIn > 24 * 3600e3) throw C.httpErr(409, 'Plus de 24 h depuis le dernier message du client : WhatsApp n’autorise plus de réponse libre. Attendez qu’il réécrive.');
    const sent = await require('./whatsapp').send(num, text);
    if (sent !== true) throw C.httpErr(502, 'WhatsApp a refusé l’envoi' + (sent ? ' : ' + sent : ' (numéro pas encore relié à Meta)'));
    conv.turns = [...(conv.turns || []), { role: 'assistant', content: text, at: now, par: (me && me.nom) || 'Repieces' }].slice(-30);
    conv.unread = 0; conv.updated = now;
    await sb.from('vehicules').upsert({ id, data: conv });
    await C.adminLog(sb, user, me, 'whatsapp-reponse', 'whatsapp', num, { extrait: text.slice(0, 120) });
    return res.status(200).json({ conv: { num, ...conv } });
  }

  throw C.httpErr(400, 'Action inconnue');
});
