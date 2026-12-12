// POST /api/equipe — comptes collaborateurs d'un magasin (table « membres », écrite uniquement ici).
//   Titulaire (compte pro) : 'list' | 'invite' { email, role } | 'role' { id, role } | 'remove' { id }
//   Employé : 'mine' (invitations et magasins) | 'accept' { id } | 'remove' { id } (quitter)
// Rôles : gestion (annonces + commandes + messages), vendeur (annonces + messages), expedition (commandes + messages).
// L'argent (virements, Stripe, factures, infos fiscales) reste toujours réservé au titulaire.
const crypto = require('crypto');
const C = require('../lib/common');

const ROLES = { gestion: 'Gestion', vendeur: 'Vendeur', expedition: 'Expédition' };
const MAX = 15;
const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  if (!me) throw C.httpErr(403, 'Compte introuvable');
  const b = req.json || {};
  const email = String(user.email || me.email || '').toLowerCase();
  const rows = async (col, val) => { const { data } = await sb.from('membres').select('id,data').eq(`data->>${col}`, val).limit(100); return (data || []).map((r) => ({ id: r.id, ...r.data })); };
  const pub = (m) => ({ id: m.id, shopId: m.shopId, shopNom: m.shopNom, email: m.email, nom: m.nom || '', role: m.role, statut: m.statut, invitedAt: m.invitedAt, acceptedAt: m.acceptedAt || null });

  if (b.action === 'mine') {
    const actifs = await rows('uid', user.id);
    const invites = email ? (await rows('email', email)).filter((m) => m.statut === 'invite') : [];
    const all = [...actifs, ...invites.filter((x) => !actifs.some((y) => y.id === x.id))];
    return res.status(200).json({ shops: all.map(pub) });
  }

  if (b.action === 'accept') {
    const m = await C.getDoc(sb, 'membres', String(b.id || ''));
    if (!m || m.statut !== 'invite' || String(m.email).toLowerCase() !== email) throw C.httpErr(404, 'Invitation introuvable ou déjà utilisée');
    if (m.shopId === user.id) throw C.httpErr(400, 'Vous êtes déjà titulaire de ce compte');
    await C.patchDoc(sb, 'membres', m.id, { uid: user.id, nom: me.nom || '', statut: 'actif', acceptedAt: Date.now() });
    const shop = await C.getDoc(sb, 'comptes', m.shopId);
    if (shop && shop.email) await C.sendMail({ to: shop.email, subject: `${me.nom || email} a rejoint votre équipe Repieces`, title: 'Invitation acceptée',
      html: `<p><b>${C.esc(me.nom || email)}</b> travaille désormais avec vous sur REpieces (rôle : ${ROLES[m.role] || m.role}).</p><p>Vous pouvez changer son rôle ou le retirer à tout moment dans Compte → Mon équipe.</p>` }).catch(() => {});
    return res.status(200).json({ ok: true, shopId: m.shopId });
  }

  if (b.action === 'remove' && b.id) {
    const m = await C.getDoc(sb, 'membres', String(b.id));
    if (!m) throw C.httpErr(404, 'Membre introuvable');
    if (m.shopId !== user.id && m.uid !== user.id && String(m.email).toLowerCase() !== email) throw C.httpErr(403, 'Accès refusé');
    await C.delDoc(sb, 'membres', m.id);
    return res.status(200).json({ ok: true });
  }

  // ---- actions du titulaire ----
  if (C.actingSeller && req.headers['x-repieces-shop'] && req.headers['x-repieces-shop'] !== user.id) throw C.httpErr(403, 'Seul le titulaire du compte gère l’équipe.');
  if (me.type === 'particulier' && !C.isAdminUser(user, me)) throw C.httpErr(403, 'Les comptes collaborateurs sont réservés aux professionnels.');

  if (b.action === 'list') return res.status(200).json({ membres: (await rows('shopId', user.id)).map(pub) });

  if (b.action === 'invite') {
    const em = String(b.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em) || em.length > 120) throw C.httpErr(400, 'Adresse e-mail invalide');
    if (em === email) throw C.httpErr(400, 'Vous êtes déjà titulaire du compte');
    const role = ROLES[b.role] ? b.role : 'vendeur';
    const list = await rows('shopId', user.id);
    if (list.length >= MAX) throw C.httpErr(400, `${MAX} collaborateurs maximum`);
    if (list.some((m) => String(m.email).toLowerCase() === em)) throw C.httpErr(409, 'Cette personne est déjà invitée');
    const id = 'm_' + crypto.createHash('sha256').update(user.id + ':' + em).digest('hex').slice(0, 24);
    const d = { shopId: user.id, shopNom: me.nom || '', email: em, role, statut: 'invite', invitedAt: Date.now(), invitedBy: user.id };
    const { error } = await sb.from('membres').upsert({ id, owner: user.id, data: d });
    if (error) throw C.httpErr(500, error.message);
    await C.sendMail({ to: em, subject: `${me.nom || 'Un magasin'} vous invite sur Repieces`, title: 'Invitation à rejoindre une équipe',
      html: `<p><b>${C.esc(me.nom || 'Un magasin')}</b> vous invite à gérer son compte REpieces avec le rôle <b>${ROLES[role]}</b>.</p><p>Connectez-vous (ou créez votre compte) avec cette adresse e-mail : <b>${C.esc(em)}</b>, puis acceptez l’invitation dans Compte.</p>${C.mailBtn('Accepter l’invitation', `${C.APP_URL}/#compte`)}<p style="font-size:12px;color:#888">Vous n’aurez jamais accès à l’argent du magasin (virements, factures, coordonnées bancaires).</p>` }).catch(() => {});
    return res.status(200).json({ membre: pub({ id, ...d }) });
  }

  if (b.action === 'role') {
    const m = await C.getDoc(sb, 'membres', String(b.id || ''));
    if (!m || m.shopId !== user.id) throw C.httpErr(404, 'Membre introuvable');
    if (!ROLES[b.role]) throw C.httpErr(400, 'Rôle inconnu');
    await C.patchDoc(sb, 'membres', m.id, { role: b.role });
    return res.status(200).json({ ok: true });
  }

  throw C.httpErr(400, 'Action inconnue');
});
