// POST /api/stripe/refund — rembourse l'acheteur (admin uniquement : litige, retour, annulation).
// body : { orderId, reason?, restock?: true }
const C = require('../../lib/common');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  if (!C.adminCan(user, me, 'finance')) throw C.httpErr(403, 'Réservé aux administrateurs « finance ».');
  const { orderId, reason, restock } = req.json || {};
  const o = await C.getDoc(sb, 'commandes', String(orderId || ''));
  if (!o) throw C.httpErr(404, 'Commande introuvable.');
  if (o.status === 'remboursee') throw C.httpErr(409, 'Commande déjà remboursée.');
  if (o.status === 'attente_paiement') throw C.httpErr(409, 'Commande non payée.');

  const now = Date.now();
  let refund = o.refund || null, payout = o.payout || null;
  if (!o.test && o.stripe && o.stripe.paymentIntent) {
    const stripe = C.stripeClient();
    if (payout && payout.transferId && !payout.reversed) {
      await stripe.transfers.createReversal(payout.transferId, { metadata: { orderId: o.id } }, { idempotencyKey: 'reversal_' + o.id });
      payout = { ...payout, reversed: true, reversedAt: now };
    }
    const rf = await stripe.refunds.create({ payment_intent: o.stripe.paymentIntent, reason: 'requested_by_customer', metadata: { orderId: o.id, motif: String(reason || '').slice(0, 200) } }, { idempotencyKey: 'refund_' + o.id });
    refund = { id: rf.id, amount: (rf.amount || 0) / 100, at: now, reason: String(reason || '').slice(0, 200) };
  } else {
    refund = { id: null, amount: o.total, at: now, reason: String(reason || '').slice(0, 200), test: true };
  }
  // Écriture atomique (statut inchangé depuis la lecture) : un double clic ne rembourse, ne remet en stock et n'écrit qu'une fois
  // (les appels Stripe ci-dessus sont déjà protégés par leurs clés d'idempotence).
  const upd = await C.patchDocIf(sb, 'commandes', o.id, o.status, { status: 'remboursee', refund, payout, payoutPending: false, updatedAt: now });
  if (!upd) throw C.httpErr(409, 'Cette commande vient d’être traitée : rechargez la page.');
  if (restock) {
    for (const it of (o.items || [])) {
      try { const a = await C.getDoc(sb, 'annonces', it.aid); if (a) await C.patchDoc(sb, 'annonces', a.id, { qte: (a.qte || 0) + it.qte, status: 'active' }); } catch (_) {}
    }
  }
  const buyer = await C.getDoc(sb, 'comptes', o.buyerId);
  if (buyer && buyer.email) {
    await C.sendMail({ to: buyer.email, bcc: 'contact@repieces.fr', subject: `Remboursement effectué : ${o.titre}`, title: 'Remboursement effectué',
      html: `<p>Nous vous remboursons <b>${C.eur(refund.amount)}</b> pour la commande « ${C.esc(o.titre)} »${reason ? ` (${C.esc(reason)})` : ''}. Le montant apparaît sur votre compte sous 5 à 10 jours selon votre banque.</p>` });
  }
  await C.adminLog(sb, user, me, 'remboursement', 'commandes', o.id, { montant: o.total, motif: reason || '', remiseEnStock: !!restock, stripe: !!(refund && refund.id) });
  res.status(200).json({ order: upd });
});
