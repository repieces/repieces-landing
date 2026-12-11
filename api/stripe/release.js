// POST /api/stripe/release — clôture une commande et verse le net au vendeur (Stripe Transfer).
// Qui peut : l'acheteur qui confirme la réception (commande expédiée), le vendeur qui saisit le code de retrait,
// l'admin (arbitrage). body : { orderId, code?, action?: 'payout' (re-tenter un virement en attente) }
const C = require('../../lib/common');
const P = require('../../lib/paiement');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const { orderId, code, action } = req.json || {};
  const o = await C.getDoc(sb, 'commandes', String(orderId || ''));
  if (!o) throw C.httpErr(404, 'Commande introuvable.');
  const me = await C.getDoc(sb, 'comptes', user.id);
  const adm = C.adminCan(user, me, 'finance');
  const isOwner = o.sellerId === user.id;
  // un employé « expédition » ou « gestion » peut valider une remise en main propre (code de l'acheteur), jamais un virement
  const sid = await C.actingSeller(req, sb, user, 'commandes').catch(() => user.id);
  const isBuyer = o.buyerId === user.id, isSeller = isOwner || (sid !== user.id && o.sellerId === sid);
  if (!adm && !isBuyer && !isSeller) throw C.httpErr(403, 'Accès refusé.');

  if (action === 'code') {
    if (!isBuyer || o.mode !== 'retrait') throw C.httpErr(403, 'Accès refusé.');
    return res.status(200).json({ code: await C.getRetraitCode(sb, o) });
  }
  // Code de retrait à 4 chiffres : 5 essais maximum par commande (sinon un vendeur pourrait le deviner et se faire payer).
  let codeOk = false;
  if (o.status === 'payee' && o.mode === 'retrait' && isSeller && !adm) {
    const k = 'retrait:' + o.id;
    const { data: row } = await sb.from('vehicules').select('data').eq('id', k).maybeSingle();
    const rd = (row && row.data) || {};
    if ((+rd.essais || 0) >= 5) throw C.httpErr(429, 'Trop de codes erronés : contactez Repieces pour valider la remise.');
    const saisi = String(code || '').trim();
    codeOk = saisi !== '' && saisi === String(await C.getRetraitCode(sb, o) || '');
    if (!codeOk && row) await sb.from('vehicules').update({ data: { ...rd, essais: (+rd.essais || 0) + 1 } }).eq('id', k);
  }
  let how = null;
  if (action === 'payout') {
    if (!adm && !isOwner) throw C.httpErr(403, 'Accès refusé.');
    if (o.status !== 'terminee' || !o.payoutPending) throw C.httpErr(409, 'Aucun virement en attente sur cette commande.');
    how = 'payout';
  } else if (o.status === 'expediee' && (isBuyer || adm)) how = 'reception';
  else if (o.status === 'payee' && o.mode === 'retrait' && (codeOk || adm)) how = 'retrait';
  else if (adm && ['payee', 'expediee', 'litige'].includes(o.status)) how = 'admin';
  else if (o.status === 'payee' && o.mode === 'retrait' && isSeller) throw C.httpErr(400, 'Code de retrait incorrect : demandez-le à l’acheteur.');
  else throw C.httpErr(409, 'Cette commande ne peut pas être clôturée maintenant.');

  // Virement + clôture atomique (lib/paiement) : un double clic ou deux appels simultanés ne versent et n'écrivent qu'une fois.
  const upd = await P.liberer(sb, o, how);
  if (!upd) throw C.httpErr(409, 'Cette commande vient d’être traitée : rechargez la page.');
  if (adm && !isBuyer && !isSeller) await C.adminLog(sb, user, me, how === 'payout' ? 'virement-relance' : 'liberation-fonds', 'commandes', o.id, { mode: how, net: o.net != null ? o.net : o.prix });
  res.status(200).json({ order: upd });
});
