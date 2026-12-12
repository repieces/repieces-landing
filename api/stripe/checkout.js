// POST /api/stripe/checkout — crée la commande (en attente de paiement) et la session Stripe Checkout.
// Tous les prix sont recalculés côté serveur à partir des annonces et de la config.
const C = require('../../lib/common');
const P = require('../../lib/poids');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin(); const stripe = C.stripeClient();
  const user = await C.requireUser(req, sb);
  const cfg = await C.loadCfg(sb);
  const body = req.json || {};
  const buyer = await C.getDoc(sb, 'comptes', user.id);
  if (!buyer) throw C.httpErr(400, 'Complétez votre profil avant de commander.');
  if (!buyer.nom) {
    const nomReq = String(body.nom || (body.adresse && body.adresse.nom) || '').trim().slice(0, 80);
    if (nomReq.length < 2) throw C.httpErr(400, 'Indiquez votre nom complet avant de commander.');
    buyer.nom = nomReq;
    await C.patchDoc(sb, 'comptes', user.id, { nom: nomReq });
  }
  if (buyer.statut === 'bloque') throw C.httpErr(403, 'Compte suspendu.');
  if (!cfg.paiementsActifs && !C.isAdminUser(user, buyer)) throw C.httpErr(403, 'Les paiements ouvrent le jour du lancement.');

  const b = req.json || {};
  const mode = ['relay', 'dom', 'retrait'].includes(b.mode) ? b.mode : null;
  if (!mode) throw C.httpErr(400, 'Mode de livraison invalide.');
  const items = (Array.isArray(b.items) ? b.items : []).filter((x) => x && x.aid)
    .map((x) => ({ aid: String(x.aid), qte: Math.max(1, Math.min(10000, parseInt(x.qte, 10) || 1)) }));
  if (!items.length) throw C.httpErr(400, 'Panier vide.');

  const ann = [];
  for (const it of items) {
    const a = await C.getDoc(sb, 'annonces', it.aid);
    if (!a || a.status !== 'active') throw C.httpErr(409, `« ${a ? a.titre : 'Cette pièce'} » n'est plus disponible.`);
    if ((a.qte || 1) < it.qte) throw C.httpErr(409, `Il ne reste que ${a.qte || 1} exemplaire(s) de « ${a.titre} ».`);
    { const held = await reservedQty(sb, it.aid, user.id); const dispo = (a.qte || 1) - held;
      if (dispo < it.qte) throw C.httpErr(409, dispo <= 0
        ? `Un autre acheteur est en train de payer « ${a.titre} ». La pièce lui est réservée pendant son paiement (30 min maximum) : réessayez un peu plus tard, ou ajoutez-la à vos favoris pour être prévenu.`
        : `Il ne reste que ${dispo} exemplaire(s) disponible(s) de « ${a.titre} » : d'autres sont en cours de paiement.`); }
    if (a.sellerId === user.id) throw C.httpErr(400, 'Vous ne pouvez pas acheter votre propre pièce.');
    if (a.visibilite === 'pro' && !C.isVerifiedPro(buyer) && !C.isAdminUser(user, buyer)) throw C.httpErr(403, `« ${a.titre} » est réservée aux professionnels vérifiés.`);
    if ((+a.minQte || 1) > it.qte) throw C.httpErr(400, `« ${a.titre} » se commande par ${+a.minQte} minimum.`);
    ann.push({ ...it, a });
  }
  const sellerId = ann[0].a.sellerId;
  if (ann.some((x) => x.a.sellerId !== sellerId)) throw C.httpErr(400, 'Une commande = un seul vendeur.');
  const seller = await C.getDoc(sb, 'comptes', sellerId);
  const sType = (seller && seller.type) || (ann[0].a.vendeur && ann[0].a.vendeur.type) || 'particulier';

  let offer = null;
  if (b.offerId) {
    offer = await C.getDoc(sb, 'offres', String(b.offerId));
    const okStatus = offer && ['acceptee', 'contre'].includes(offer.status);
    if (!offer || offer.buyerId !== user.id || offer.sellerId !== sellerId || offer.used || !okStatus || !ann.some((x) => x.aid === offer.aid)) throw C.httpErr(400, 'Offre invalide ou expirée.');
  }
  const offerPrice = offer ? C.r2(offer.status === 'acceptee' ? +offer.prix : +offer.contre) : null;
  if (offer && !(offerPrice > 0)) throw C.httpErr(400, 'Offre invalide.');

  const lines = ann.map((x) => ({ aid: x.aid, titre: x.a.titre, prix: (offer && x.aid === offer.aid) ? offerPrice : C.unitPrice(x.a, x.qte), qte: x.qte }));
  const sub = C.r2(lines.reduce((s, x) => s + x.prix * x.qte, 0));
  if (!(sub > 0)) throw C.httpErr(400, 'Montant invalide.');
  // Poids déclaré (emballage compris) et tranche de prix du port : même calcul que l'étiquette Boxtal (lib/poids.js).
  const { poids, taille } = P.colis(ann.map((x) => ({ a: x.a, qte: x.qte })));

  const onlyPickup = ann.some((x) => C.pickupOnly(x.a));
  if (onlyPickup && mode !== 'retrait') throw C.httpErr(400, 'Pièce encombrante ou vitrage : remise en main propre uniquement.');
  if (mode !== 'retrait' && poids > P.MAX_ENVOI) throw C.httpErr(400, `Colis estimé à ${String(poids).replace('.', ',')} kg : au-delà de ${P.MAX_ENVOI} kg, l’envoi n’est pas possible. Commandez en plusieurs fois${sType === 'particulier' ? '' : ' ou choisissez le retrait en magasin'}.`);
  if (mode === 'retrait' && !onlyPickup && (sType === 'particulier' || !ann.every((x) => x.a.retrait))) throw C.httpErr(400, 'Retrait en magasin indisponible pour cette pièce.');
  const adr = b.adresse || {};
  if (mode === 'dom' && !(adr.nom && adr.rue && adr.cp && adr.ville)) throw C.httpErr(400, 'Adresse de livraison incomplète.');
  if (mode === 'relay' && !(b.relais && b.relais.nom)) throw C.httpErr(400, 'Choisissez un point relais.');

  const ship = C.shipPrice(cfg, poids, mode); // palier de poids (comme Boxtal) + marge Repieces sur l'envoi
  const f = C.fee(cfg, sub);
  let promo = null, remise = 0;
  if (b.promoCode) {
    const code = String(b.promoCode).trim().toUpperCase();
    promo = await C.findByPath(sb, 'promos', 'data->>code', code);
    if (!promo) throw C.httpErr(400, 'Code promo inconnu.');
    if (!promo.actif) throw C.httpErr(400, 'Code promo désactivé.');
    if (promo.expireAt && promo.expireAt < Date.now()) throw C.httpErr(400, 'Code promo expiré.');
    if (promo.max && (promo.used || 0) >= promo.max) throw C.httpErr(400, 'Code promo épuisé.');
    if (promo.min && sub < promo.min) throw C.httpErr(400, `Code valable dès ${C.eur(promo.min)} d'achat.`);
    remise = C.r2(Math.min(sub, promo.type === 'pct' ? sub * (+promo.valeur || 0) / 100 : (+promo.valeur || 0)));
  }
  const total = C.r2(sub + ship + f - remise);
  if (total < 0.5) throw C.httpErr(400, 'Montant trop faible.');
  const comm = C.commOf(cfg, sub, sType); const net = C.r2(sub - comm);

  const id = C.uid('c'); const a0 = ann[0].a; const now = Date.now();
  const cl = b.client || {};
  const sl = (v, n) => String(v == null ? '' : v).slice(0, n);
  const doc = {
    id, test: false, aid: a0.id, items: lines, offreId: offer ? offer.id : null,
    titre: lines.length > 1 ? `${lines.length} pièces · ${a0.titre}` : a0.titre, cat: a0.cat, photo: (a0.photos && a0.photos[0]) || '',
    prix: sub, commission: comm, net, ship, shipCout: mode === 'retrait' ? 0 : C.portCout(cfg, poids, mode), fee: f, remise, promo: promo ? promo.code : null, promoId: promo ? promo.id : null, total, mode,
    relais: mode === 'relay' ? { id: sl(b.relais.id, 20), nom: sl(b.relais.nom, 80), adr: sl(b.relais.adr, 160), cp: sl(b.relais.cp, 5), ville: sl(b.relais.ville, 60), reseau: sl(b.relais.reseau, 10) } : null,
    adresse: mode === 'dom' ? { nom: sl(adr.nom, 80), rue: sl(adr.rue, 160), cp: sl(adr.cp, 10), ville: sl(adr.ville, 80) } : null,
    pose: !!b.pose, prixRef: a0.prixRef || null,
    client: (cl.nom || cl.plaque || cl.devis) ? { nom: sl(cl.nom, 80), plaque: sl(cl.plaque, 12), devis: sl(cl.devis, 40) } : null,
    dossier: (() => { const d = b.dossier || {}; const v = d.vehicule || {};
      return { at: Date.now(), ref: sl((a0.refs || [])[0] || '', 40), marque: sl(a0.marque || '', 40), etat: a0.etat || '', eurocode: sl(a0.eurocode || '', 20),
        vehicule: v.label ? { label: sl(v.label, 120), plaque: sl(v.plaque, 12), key: sl(v.key, 60) } : null,
        compat: ['ok', 'verif', 'non'].includes(d.compat) ? d.compat : 'inconnu', source: sl(d.source, 120), sourceDate: sl(d.sourceDate, 30),
        criteres: sl(d.criteres, 300), acheteurVerifie: !!d.acheteurVerifie, vendeurCompat: (a0.compat || []).length ? 'déclarée par le vendeur' : '' }; })(),
    buyerId: user.id, sellerId,
    vendeur: { nom: (seller && seller.nom) || (a0.vendeur && a0.vendeur.nom) || '', ville: (seller && seller.ville) || (a0.vendeur && a0.vendeur.ville) || '', cp: (seller && seller.cp) || (a0.vendeur && a0.vendeur.cp) || '' },
    acheteurNom: mode === 'dom' ? sl(adr.nom, 80) : buyer.nom,
    status: 'attente_paiement', carrier: mode === 'relay' ? 'Mondial Relay' : mode === 'dom' ? 'Colissimo' : null, tracking: null,
    codeRetrait: null, retraitCode: mode === 'retrait',
    taille, poids, createdAt: now, updatedAt: now, stripe: {},
  };
  await C.putDoc(sb, 'commandes', id, user.id, doc);
  if (mode === 'retrait') await C.setRetraitCode(sb, id, user.id);

  const line_items = lines.map((x) => {
    const a = ann.find((y) => y.aid === x.aid).a; const img = a.photos && a.photos[0];
    return { quantity: x.qte, price_data: { currency: 'eur', unit_amount: C.cents(x.prix), product_data: { name: x.titre.slice(0, 120), ...(img && /^https:\/\//.test(img) ? { images: [img] } : {}) } } };
  });
  if (ship > 0) line_items.push({ quantity: 1, price_data: { currency: 'eur', unit_amount: C.cents(ship), product_data: { name: mode === 'dom' ? 'Livraison Colissimo à domicile' : 'Livraison en point relais' } } });
  if (f > 0) line_items.push({ quantity: 1, price_data: { currency: 'eur', unit_amount: C.cents(f), product_data: { name: 'Protection acheteur Repieces' } } });
  let discounts;
  if (remise > 0) {
    const coupon = await stripe.coupons.create({ amount_off: C.cents(remise), currency: 'eur', duration: 'once', name: ('Code ' + promo.code).slice(0, 40), max_redemptions: 1 });
    discounts = [{ coupon: coupon.id }];
  }
  const session = await stripe.checkout.sessions.create({
    mode: 'payment', line_items, discounts, locale: 'fr', client_reference_id: id, customer_email: user.email,
    metadata: { orderId: id, buyerId: user.id, sellerId },
    payment_intent_data: { transfer_group: id, description: `Repieces ${C.invoiceNo(doc)} — ${doc.titre}`.slice(0, 900), metadata: { orderId: id, buyerId: user.id, sellerId } },
    success_url: `${C.APP_URL}/?paid=${id}`, cancel_url: `${C.APP_URL}/?cancelled=${id}`,
    expires_at: Math.floor(Date.now() / 1000) + 30 * 60,
  });
  await C.patchDoc(sb, 'commandes', id, { stripe: { sessionId: session.id } });
  res.status(200).json({ url: session.url, orderId: id, total });
});

/* Réservation pendant le paiement : une commande « attente_paiement » de moins de 31 min bloque ses exemplaires
   (la session Stripe expire à 30 min, et le webhook checkout.session.expired supprime la commande). */
async function reservedQty(sb, aid, exceptBuyer) {
  const since = Date.now() - 31 * 60 * 1000;
  const { data, error } = await sb.from('commandes').select('data').contains('data', { status: 'attente_paiement', items: [{ aid }] }).limit(100);
  if (error) { console.error('reservedQty', error.message); return 0; }
  let n = 0;
  for (const r of data || []) { const d = r.data || {}; if ((d.createdAt || 0) < since || (exceptBuyer && d.buyerId === exceptBuyer)) continue; const x = (d.items || []).find((y) => y.aid === aid); if (x) n += +x.qte || 1; }
  return n;
}
