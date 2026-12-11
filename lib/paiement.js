// Logique d'argent partagée : virement au vendeur (clôture), annulation d'une commande non expédiée, stock.
// Utilisée par /api/stripe/release, /api/stripe/webhook et la tâche planifiée /api/cron/paiements.
const C = require('./common');

const JOUR = 24 * 3600 * 1000;
const DELAI_LIBERATION = 3 * JOUR;   // fonds libérés 3 jours après la livraison sans réclamation (CGV)
const DELAI_ANNULATION = 5 * JOUR;   // commande annulée et remboursée sans expédition sous 5 jours (règle métier)
const DELAI_RAPPEL = 3 * JOUR;       // rappel au vendeur avant l'annulation
const ADMIN_TO = () => process.env.NOTIFY_TO || 'contact@repieces.fr';

// Contestation bancaire (chargeback) : tant qu'elle n'est pas gagnée, on ne verse rien au vendeur.
function disputeBloque(o) { return !!(o && o.dispute && !['won', 'warning_closed'].includes(o.dispute.status)); }

// Une seule fois par clé (verrou dans la table clé/valeur `vehicules`, comme les autres notifications).
async function premiereFois(sb, key) {
  const { error } = await sb.from('vehicules').insert({ id: 'notif:' + key, data: { at: Date.now() } });
  return !error;
}

// Retire n exemplaires d'une annonce sans risque de double décompte : l'écriture n'a lieu que si la quantité
// n'a pas bougé depuis la lecture (compare-and-set), sinon on relit et on recommence.
async function decStock(sb, aid, n) {
  for (let i = 0; i < 5; i++) {
    const a = await C.getDoc(sb, 'annonces', aid);
    if (!a) return false;
    const cur = a.qte == null ? 1 : +a.qte;
    if (a.status === 'vendue' || !(cur >= n)) return false;
    const left = cur - n;
    const { _owner, ...d } = a;
    const next = { ...d, ...(left > 0 ? { qte: left } : { status: 'vendue', qte: 0 }), id: aid };
    let q = sb.from('annonces').update({ data: next }).eq('id', aid);
    q = a.qte == null ? q.is('data->qte', null) : q.eq('data->>qte', String(a.qte));
    const { data, error } = await q.select('id');
    if (error) throw C.httpErr(500, error.message);
    if (data && data.length) return true;
  }
  return false;
}

// Remet en stock (annulation, vente en double). Une annonce « vendue » redevient active ; une annonce retirée
// par le vendeur reste retirée.
async function restock(sb, items) {
  for (const it of items || []) {
    try {
      const a = await C.getDoc(sb, 'annonces', it.aid); if (!a) continue;
      await C.patchDoc(sb, 'annonces', a.id, { qte: (+a.qte || 0) + (+it.qte || 1), ...(a.status === 'vendue' ? { status: 'active' } : {}) });
    } catch (e) { console.error('restock', it.aid, e.message); }
  }
}

// Virement du net au vendeur (Stripe Transfer). Réutilise un virement déjà fait pour cette commande
// (transfer_group = id de commande) : jamais deux virements, même après plus de 24 h.
async function virer(o, seller, cfg) {
  if (o.test || !(o.net > 0)) return { payout: o.payout || null, payoutPending: false, payoutError: null };
  if (o.payout && o.payout.transferId && !o.payout.reversed) return { payout: o.payout, payoutPending: false, payoutError: null };
  const pend = (msg) => ({ payout: o.payout || null, payoutPending: true, payoutError: msg });
  if (disputeBloque(o)) return pend('Contestation bancaire en cours : virement suspendu');
  if (!o.stripe || !o.stripe.paymentIntent) return pend('Paiement Stripe introuvable');
  if (!seller || !seller.stripeAccountId || !seller.stripePayoutsOk) return pend('Le vendeur n’a pas encore activé ses virements Stripe');
  if (cfg.kycObligatoire && seller.kyc !== 'verified' && !seller.stripePayoutsOk) return pend('Identité du vendeur non vérifiée');
  try {
    const stripe = C.stripeClient();
    const prev = await stripe.transfers.list({ transfer_group: o.id, limit: 10 }).catch(() => ({ data: [] }));
    const deja = (prev.data || []).find((t) => !t.reversed && t.destination === seller.stripeAccountId);
    if (deja) return { payout: { transferId: deja.id, amount: deja.amount / 100, at: deja.created * 1000 }, payoutPending: false, payoutError: null };
    let chargeId = o.stripe.chargeId;
    if (!chargeId) { const pi = await stripe.paymentIntents.retrieve(o.stripe.paymentIntent, { expand: ['latest_charge'] }); chargeId = pi.latest_charge ? (pi.latest_charge.id || pi.latest_charge) : null; }
    const tr = await stripe.transfers.create({
      amount: C.cents(o.net), currency: 'eur', destination: seller.stripeAccountId, transfer_group: o.id,
      source_transaction: chargeId || undefined, description: `Repieces ${C.invoiceNo(o)} — ${o.titre}`.slice(0, 200), metadata: { orderId: o.id, sellerId: o.sellerId },
    }, { idempotencyKey: 'transfer_' + o.id });
    return { payout: { transferId: tr.id, amount: o.net, at: Date.now() }, payoutPending: false, payoutError: null };
  } catch (e) { return pend(e.message); }
}

// Clôture une commande et verse le net au vendeur. how : reception | retrait | admin | payout | auto.
// L'écriture du statut est atomique : si deux clôtures arrivent en même temps, une seule envoie les e-mails.
// Renvoie la commande à jour, ou null si elle avait déjà changé de statut.
async function liberer(sb, o, how) {
  const cfg = await C.loadCfg(sb);
  const seller = await C.getDoc(sb, 'comptes', o.sellerId);
  const now = Date.now();
  const { payout, payoutPending, payoutError } = await virer(o, seller, cfg);
  const patch = { status: 'terminee', termineeAt: o.termineeAt || now, updatedAt: now, payout, payoutPending, payoutError, releasedBy: how === 'payout' ? (o.releasedBy || how) : how };
  if (how === 'retrait') patch.remisAt = now;
  if (how === 'reception') patch.recuAt = now;
  if (how === 'auto') patch.recuAt = o.recuAt || now;
  const upd = await C.patchDocIf(sb, 'commandes', o.id, o.status, patch);
  if (!upd) return null;

  const no = C.invoiceNo(o);
  if (seller && seller.email) {
    if (payout && !payoutPending && !(o.payout && o.payout.transferId === payout.transferId)) {
      await C.sendMail({ to: seller.email, subject: `Vente ${no} terminée — ${C.eur(o.net)} versés`, title: 'Vos fonds sont libérés',
        html: `<p>La vente « ${C.esc(o.titre)} » est terminée${how === 'auto' ? ' (3 jours après la livraison, sans réclamation de l’acheteur)' : ''}. <b>${C.eur(o.net)}</b> (prix ${C.eur(o.prix)} − commission ${C.eur(o.commission || 0)}) sont transférés sur votre compte Stripe et arriveront sur votre compte bancaire selon votre calendrier de virement.</p>` });
    } else if (payoutPending && how !== 'payout') {
      await C.sendMail({ to: seller.email, subject: `Vente ${no} terminée — ${C.eur(o.net)} en attente`, title: 'Vos fonds sont en attente',
        html: `<p>La vente « ${C.esc(o.titre)} » est terminée. <b>${C.eur(o.net)}</b> vous attendent : ${C.esc(payoutError || '')}.</p>${disputeBloque(o) ? '' : `<p><a href="${C.APP_URL}/#compte" style="display:inline-block;background:#5B21B6;color:#fff;text-decoration:none;padding:10px 16px;border-radius:10px;font-weight:700">Activer mes virements</a></p>`}` });
    }
  }
  if (how === 'auto') {
    const buyer = await C.getDoc(sb, 'comptes', o.buyerId);
    if (buyer && buyer.email) {
      await C.sendMail({ to: buyer.email, subject: `Commande ${no} clôturée`, title: 'Votre commande est terminée',
        html: `<p>Votre colis « ${C.esc(o.titre)} » a été livré il y a plus de 3 jours sans réclamation : la commande est clôturée et le vendeur est payé, comme prévu par nos conditions.</p><p>Un souci avec la pièce ? Écrivez-nous à <a href="mailto:contact@repieces.fr">contact@repieces.fr</a>.</p>${C.mailBtn('Laisser un avis', `${C.APP_URL}/#commandes`)}` });
    }
  }
  return upd;
}

// Annule et rembourse une commande payée que le vendeur n'a pas expédiée à temps, puis remet la pièce en stock.
async function annulerNonExpediee(sb, o) {
  const now = Date.now();
  const motif = 'Non expédiée sous 5 jours';
  const claimed = await C.patchDocIf(sb, 'commandes', o.id, 'payee', { status: 'annulee', annulePar: 'auto', annuleMotif: motif, annuleAt: now, updatedAt: now });
  if (!claimed) return null;
  let refund = null, refundError = null;
  if (!o.test && o.stripe && o.stripe.paymentIntent) {
    try {
      const rf = await C.stripeClient().refunds.create({ payment_intent: o.stripe.paymentIntent, reason: 'requested_by_customer', metadata: { orderId: o.id, motif: 'non_expediee' } }, { idempotencyKey: 'refund_' + o.id });
      refund = { id: rf.id, amount: (rf.amount || 0) / 100, at: now, reason: motif };
    } catch (e) { refundError = String(e.message || e).slice(0, 200); }
  } else refund = { id: null, amount: o.total, at: now, reason: motif, test: true };
  const upd = await C.patchDoc(sb, 'commandes', o.id, { refund, refundError });
  await restock(sb, o.items);

  const no = C.invoiceNo(o);
  const buyer = await C.getDoc(sb, 'comptes', o.buyerId); const seller = await C.getDoc(sb, 'comptes', o.sellerId);
  if (buyer && buyer.email) {
    await C.sendMail({ to: buyer.email, bcc: 'contact@repieces.fr', subject: `Commande ${no} annulée et remboursée`, title: 'Le vendeur n’a pas expédié votre pièce',
      html: `<p>Le vendeur n’a pas expédié « ${C.esc(o.titre)} » dans les 5 jours. Votre commande est annulée et <b>vous êtes remboursé intégralement</b> (${C.eur(o.total)}) sur la carte utilisée, sous 5 à 10 jours selon votre banque.</p>${C.mailBtn('Chercher une autre offre', C.APP_URL)}` });
  }
  if (seller && seller.email) {
    await C.sendMail({ to: seller.email, subject: `Vente ${no} annulée — colis non expédié`, title: 'Commande annulée',
      html: `<p>La commande « ${C.esc(o.titre)} » n’a pas été expédiée dans les 5 jours : elle est annulée et l’acheteur est remboursé. La pièce est remise en vente${o.boxtal && o.boxtal.labelUrl ? ' ; n’utilisez plus l’étiquette de cette commande' : ''}.</p>` });
  }
  if (refundError) {
    await C.sendMail({ to: ADMIN_TO(), subject: `À faire : remboursement échoué ${no}`, title: 'Remboursement automatique échoué',
      html: `<p>La commande ${no} (« ${C.esc(o.titre)} », ${C.eur(o.total)}) a été annulée faute d’expédition, mais le remboursement Stripe a échoué : ${C.esc(refundError)}.</p><p>Relancez-le depuis l’administration (Commandes → Rembourser).</p>` });
  }
  return upd;
}

module.exports = { JOUR, DELAI_LIBERATION, DELAI_ANNULATION, DELAI_RAPPEL, ADMIN_TO, disputeBloque, premiereFois, decStock, restock, virer, liberer, annulerNonExpediee };
