// POST /api/stripe/release — clôture une commande et verse le net au vendeur (Stripe Transfer).
// Qui peut : l'acheteur qui confirme la réception (commande expédiée), le vendeur qui saisit le code de retrait,
// l'admin (arbitrage). body : { orderId, code?, action?: 'payout' (re-tenter un virement en attente) }
const C = require('../../lib/common');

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
  let how = null;
  if (action === 'payout') {
    if (!adm && !isOwner) throw C.httpErr(403, 'Accès refusé.');
    if (o.status !== 'terminee' || !o.payoutPending) throw C.httpErr(409, 'Aucun virement en attente sur cette commande.');
    how = 'payout';
  } else if (o.status === 'expediee' && (isBuyer || adm)) how = 'reception';
  else if (o.status === 'payee' && o.mode === 'retrait' && ((isSeller && o.mode === 'retrait' && String(code || '').trim() !== '' && String(code || '').trim() === String(await C.getRetraitCode(sb, o) || '')) || adm)) how = 'retrait';
  else if (adm && ['payee', 'expediee', 'litige'].includes(o.status)) how = 'admin';
  else if (o.status === 'payee' && o.mode === 'retrait' && isSeller) throw C.httpErr(400, 'Code de retrait incorrect : demandez-le à l’acheteur.');
  else throw C.httpErr(409, 'Cette commande ne peut pas être clôturée maintenant.');

  const cfg = await C.loadCfg(sb);
  const seller = await C.getDoc(sb, 'comptes', o.sellerId);
  const now = Date.now();
  let payout = o.payout || null, payoutPending = false, payoutError = null;
  if (o.test || !(o.net > 0)) { /* commande test ou rien à verser */ }
  else if (!o.stripe || !o.stripe.paymentIntent) { payoutPending = true; payoutError = 'Paiement Stripe introuvable'; }
  else if (!seller || !seller.stripeAccountId || !seller.stripePayoutsOk) { payoutPending = true; payoutError = 'Le vendeur n’a pas encore activé ses virements Stripe'; }
  else if (cfg.kycObligatoire && seller.kyc !== 'verified' && !seller.stripePayoutsOk) { payoutPending = true; payoutError = 'Identité du vendeur non vérifiée'; }
  else {
    try {
      const stripe = C.stripeClient();
      let chargeId = o.stripe.chargeId;
      if (!chargeId) { const pi = await stripe.paymentIntents.retrieve(o.stripe.paymentIntent, { expand: ['latest_charge'] }); chargeId = pi.latest_charge ? (pi.latest_charge.id || pi.latest_charge) : null; }
      const tr = await stripe.transfers.create({
        amount: C.cents(o.net), currency: 'eur', destination: seller.stripeAccountId, transfer_group: o.id,
        source_transaction: chargeId || undefined, description: `Repieces ${C.invoiceNo(o)} — ${o.titre}`.slice(0, 200), metadata: { orderId: o.id, sellerId: o.sellerId },
      }, { idempotencyKey: 'transfer_' + o.id });
      payout = { transferId: tr.id, amount: o.net, at: now };
    } catch (e) { payoutPending = true; payoutError = e.message; }
  }

  const patch = { status: 'terminee', termineeAt: o.termineeAt || now, updatedAt: now, payout, payoutPending, payoutError, releasedBy: how };
  if (how === 'retrait') patch.remisAt = now;
  if (how === 'reception') patch.recuAt = now;
  const upd = await C.patchDoc(sb, 'commandes', o.id, patch);

  if (seller && seller.email) {
    const no = C.invoiceNo(o);
    if (payout && !payoutPending) {
      await C.sendMail({ to: seller.email, subject: `Vente ${no} terminée — ${C.eur(o.net)} versés`, title: 'Vos fonds sont libérés',
        html: `<p>La vente « ${C.esc(o.titre)} » est terminée. <b>${C.eur(o.net)}</b> (prix ${C.eur(o.prix)} − commission ${C.eur(o.commission || 0)}) sont transférés sur votre compte Stripe et arriveront sur votre compte bancaire selon votre calendrier de virement.</p>` });
    } else if (payoutPending && how !== 'payout') {
      await C.sendMail({ to: seller.email, subject: `Vente ${no} terminée — ${C.eur(o.net)} en attente`, title: 'Activez vos virements pour recevoir vos fonds',
        html: `<p>La vente « ${C.esc(o.titre)} » est terminée. <b>${C.eur(o.net)}</b> vous attendent : ${C.esc(payoutError || '')}.</p><p><a href="${C.APP_URL}/#compte" style="display:inline-block;background:#5B21B6;color:#fff;text-decoration:none;padding:10px 16px;border-radius:10px;font-weight:700">Activer mes virements</a></p>` });
    }
  }
  if (adm && !isBuyer && !isSeller) await C.adminLog(sb, user, me, how === 'payout' ? 'virement-relance' : 'liberation-fonds', 'commandes', o.id, { mode: how, net: o.net != null ? o.net : o.prix });
  res.status(200).json({ order: upd });
});
