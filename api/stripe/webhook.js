// POST /api/stripe/webhook — événements Stripe (signature vérifiée avec STRIPE_WEBHOOK_SECRET).
// Événements à activer sur l'endpoint : checkout.session.completed, checkout.session.async_payment_succeeded,
// checkout.session.expired, charge.refunded, account.updated, charge.dispute.created, charge.dispute.updated, charge.dispute.closed
// Rejeu : Stripe peut livrer deux fois le même événement, parfois en même temps. Chaque changement de statut
// est atomique (C.patchDocIf), donc le second passage ne fait rien (pas de double étiquette, stock ni e-mail).
const C = require('../../lib/common');
const P = require('../../lib/paiement');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ error: 'STRIPE_WEBHOOK_SECRET manquante' });
  let stripe; try { stripe = C.stripeClient(); } catch (e) { return res.status(503).json({ error: e.message }); }
  const raw = await C.readRaw(req);
  let ev;
  try { ev = stripe.webhooks.constructEvent(raw, req.headers['stripe-signature'], secret); }
  catch (e) { return res.status(400).json({ error: 'Signature invalide : ' + e.message }); }

  let sb; try { sb = C.admin(); } catch (e) { return res.status(503).json({ error: e.message }); }
  try {
    switch (ev.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const s = ev.data.object;
        if (s.payment_status === 'paid') await onPaid(sb, stripe, s);
        break;
      }
      case 'checkout.session.expired': {
        const s = ev.data.object; const id = s.metadata && s.metadata.orderId;
        if (id) {
          const o = await C.getDoc(sb, 'commandes', id);
          if (o && o.status === 'attente_paiement') {
            const { data: del } = await sb.from('commandes').delete().eq('id', id).eq('data->>status', 'attente_paiement').select('id');
            if (del && del.length) await relance(sb, o).catch((e) => console.error('relance', e.message));
          }
        }
        break;
      }
      case 'charge.refunded': {
        const ch = ev.data.object;
        const o = ch.payment_intent ? await C.findByPath(sb, 'commandes', 'data->stripe->>paymentIntent', ch.payment_intent) : null;
        const montant = (ch.amount_refunded || 0) / 100;
        if (o && ch.refunded && o.status !== 'remboursee') {
          await C.patchDoc(sb, 'commandes', o.id, { status: 'remboursee', refund: { ...(o.refund || {}), amount: montant, at: Date.now() }, updatedAt: Date.now() });
        } else if (o && !ch.refunded && montant > 0) {
          // Remboursement partiel (fait depuis Stripe) : on le note sans changer le statut de la commande.
          await C.patchDoc(sb, 'commandes', o.id, { refundPartiel: { amount: montant, at: Date.now() }, updatedAt: Date.now() });
          if (await P.premiereFois(sb, `refund-partiel:${o.id}:${ch.amount_refunded}`)) {
            await C.sendMail({ to: P.ADMIN_TO(), subject: `Remboursement partiel ${C.invoiceNo(o)} — ${C.eur(montant)}`, title: 'Remboursement partiel enregistré',
              html: `<p>${C.eur(montant)} remboursés sur ${C.eur(o.total)} pour « ${C.esc(o.titre)} ». La commande reste au statut « ${C.esc(o.status)} ».</p><p>${o.payout && o.payout.transferId && !o.payout.reversed ? '<b>Le vendeur a déjà été payé</b> : décidez s’il faut lui reprendre une partie (annulation partielle du virement dans Stripe).' : `Pensez à ajuster le net vendeur (${C.eur(o.net)}) avant de libérer les fonds si le vendeur doit supporter ce remboursement.`}</p>` });
          }
        }
        break;
      }
      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed': {
        const d = ev.data.object;
        const o = d.payment_intent ? await C.findByPath(sb, 'commandes', 'data->stripe->>paymentIntent', d.payment_intent) : null;
        if (!o) break;
        const due = d.evidence_details && d.evidence_details.due_by ? d.evidence_details.due_by * 1000 : null;
        await C.patchDoc(sb, 'commandes', o.id, { dispute: { id: d.id, amount: (d.amount || 0) / 100, reason: d.reason || '', status: d.status, dueBy: due, at: (o.dispute && o.dispute.at) || Date.now(), majAt: Date.now() }, updatedAt: Date.now() });
        if (ev.type !== 'charge.dispute.updated' && await P.premiereFois(sb, `dispute:${d.id}:${ev.type}`)) {
          const no = C.invoiceNo(o); const paye = o.payout && o.payout.transferId && !o.payout.reversed;
          await C.sendMail({ to: P.ADMIN_TO(),
            subject: ev.type === 'charge.dispute.created' ? `Urgent : contestation bancaire ${no} — ${C.eur((d.amount || 0) / 100)}` : `Contestation ${no} close : ${d.status}`,
            title: ev.type === 'charge.dispute.created' ? 'L’acheteur conteste le paiement auprès de sa banque' : 'Contestation bancaire close',
            html: ev.type === 'charge.dispute.created'
              ? `<p>Commande ${no} (« ${C.esc(o.titre)} », statut « ${C.esc(o.status)} »). Motif : <b>${C.esc(d.reason || '?')}</b>. Stripe a retiré ${C.eur((d.amount || 0) / 100)} du solde.</p><p>${due ? `Preuves à envoyer avant le <b>${new Date(due).toLocaleDateString('fr-FR')}</b> (suivi du colis, preuve de livraison, échanges). ` : ''}${paye ? '<b>Le vendeur a déjà été payé</b> : si la contestation est perdue, la perte est pour Repieces sauf reprise sur son virement.' : 'Le virement au vendeur est suspendu tant que la contestation n’est pas gagnée.'}</p>${C.mailBtn('Ouvrir la contestation dans Stripe', 'https://dashboard.stripe.com/disputes/' + encodeURIComponent(d.id))}`
              : `<p>Commande ${no} (« ${C.esc(o.titre)} ») : la contestation est close avec le résultat <b>${C.esc(d.status)}</b>.${d.status === 'won' ? ' Le virement au vendeur peut reprendre (Admin → Commandes, ou automatiquement à la clôture).' : ''}</p>` });
        }
        break;
      }
      case 'account.updated': {
        const acct = ev.data.object;
        const compte = await C.findByPath(sb, 'comptes', 'data->>stripeAccountId', acct.id);
        if (compte) await C.patchDoc(sb, 'comptes', compte.id, { stripePayoutsOk: !!acct.payouts_enabled || !!(acct.capabilities && acct.capabilities.transfers === 'active'), stripeDetailsSubmitted: !!acct.details_submitted || !!(acct.capabilities && acct.capabilities.transfers === 'active') });
        break;
      }
      default: break;
    }
  } catch (e) {
    console.error('webhook', ev.type, e);
    return res.status(500).json({ error: e.message });
  }
  res.status(200).json({ received: true });
};
module.exports.config = { api: { bodyParser: false } };

// Webhook « sale.created » vers le logiciel du vendeur (Autodecision…), signé HMAC-SHA256 avec apiWebhookSecret.
// En-tête Repieces-Signature: t=<timestamp>,v1=<hex(hmac(secret, t + '.' + body))>
async function notifySeller(seller, o) {
  const url = seller && seller.integrations && seller.integrations.autodecision && seller.integrations.autodecision.webhook;
  if (!url || !/^https:\/\//.test(url) || !seller.apiWebhookSecret) return;
  const body = JSON.stringify({ event: 'sale.created', created: Date.now(), data: {
    order_id: o.id, number: C.invoiceNo(o), delivery: o.mode, pickup_code_required: o.mode === 'retrait',
    items: (o.items || []).map((x) => ({ listing_id: x.aid, designation: x.titre, qty: x.qte, price: x.prix })),
    subtotal: o.prix, commission: o.commission, net_amount: o.net, client: o.client || null } });
  const t = Math.floor(Date.now() / 1000);
  const sig = require('crypto').createHmac('sha256', seller.apiWebhookSecret).update(t + '.' + body).digest('hex');
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 5000);
  try { await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Repieces-Signature': `t=${t},v1=${sig}` }, body, signal: ctl.signal }); }
  finally { clearTimeout(timer); }
}

async function onPaid(sb, stripe, s) {
  const id = s.metadata && s.metadata.orderId; if (!id) return;
  const o = await C.getDoc(sb, 'commandes', id);
  if (!o || o.status !== 'attente_paiement') return; // déjà traité
  let chargeId = null;
  try { const pi = await stripe.paymentIntents.retrieve(s.payment_intent, { expand: ['latest_charge'] }); chargeId = pi.latest_charge ? (pi.latest_charge.id || pi.latest_charge) : null; } catch (_) {}
  const now = Date.now();
  // Prise atomique de la commande : si le même événement arrive deux fois en même temps, un seul passage continue.
  const upd = await C.patchDocIf(sb, 'commandes', id, 'attente_paiement', {
    status: 'payee', paidAt: now, updatedAt: now,
    stripe: { ...(o.stripe || {}), sessionId: s.id, paymentIntent: s.payment_intent, chargeId, amountTotal: (s.amount_total || 0) / 100 },
  });
  if (!upd) return;
  // Stock décompté de façon atomique. Si la pièce a été vendue entre-temps (paiements simultanés), on rembourse tout de suite.
  const pris = [], manque = [];
  for (const it of (o.items || [])) {
    let ok = false; try { ok = await P.decStock(sb, it.aid, +it.qte || 1); } catch (e) { console.error('stock', e.message); }
    (ok ? pris : manque).push(it);
  }
  if (manque.length) { await P.restock(sb, pris); return oversold(sb, stripe, s, upd, manque.map((x) => x.titre)); }
  if (o.offreId) { try { await C.patchDoc(sb, 'offres', o.offreId, { used: true, orderId: id }); } catch (_) {} }
  if (o.promoId) { try { const p = await C.getDoc(sb, 'promos', o.promoId); if (p) await C.patchDoc(sb, 'promos', p.id, { used: (p.used || 0) + 1 }); } catch (_) {} }
  if (o.mode === 'dom' && o.adresse) { try { await C.patchDoc(sb, 'comptes', o.buyerId, { adresse: o.adresse }); } catch (_) {} }

  // Étiquette Boxtal créée automatiquement : le vendeur la trouve prête dans sa commande et par e-mail.
  if (o.mode !== 'retrait' && process.env.BOXTAL_LABELS === 'on') {
    try { await require('../boxtal').createShipment(sb, { ...o, ...upd, status: 'payee' }); }
    catch (e) { console.error('boxtal auto', e && e.message); try { await C.patchDoc(sb, 'commandes', id, { boxtalError: String(e && e.message || e).slice(0, 200) }); } catch (_) {} }
  }
  const buyer = await C.getDoc(sb, 'comptes', o.buyerId); const seller = await C.getDoc(sb, 'comptes', o.sellerId);
  await notifySeller(seller, upd).catch((e) => console.error('webhook vendeur', e && e.message));
  const buyerEmail = (s.customer_details && s.customer_details.email) || (buyer && buyer.email);
  await orderMails(sb, { ...o, ...upd }, seller, buyerEmail).catch((e) => console.error('mails commande', e && e.message));
}

// E-mails de confirmation (acheteur + vendeur). Le résultat est noté sur la commande : l'admin voit si un envoi a échoué et peut renvoyer.
async function orderMails(sb, o, seller, buyerEmail) {
  const no = C.invoiceNo(o); const link = `${C.APP_URL}/#commandes`;
  const btn = (t) => C.mailBtn(t, link);
  const row = (k, v, bold) => `<tr><td style="padding:3px 14px 3px 0;color:${bold ? '#17152A' : '#6E6C82'}">${bold ? '<b>' + k + '</b>' : k}</td><td style="padding:3px 0;text-align:right">${bold ? '<b>' + v + '</b>' : v}</td></tr>`;
  const recap = `<table role="presentation" width="100%" style="border-collapse:collapse;margin:12px 0;background:#F8F8FB;border-radius:12px">${(o.items || []).map((x) => row(C.esc(x.titre) + (x.qte > 1 ? ' × ' + x.qte : ''), C.eur(x.prix * x.qte))).join('')}${o.ship ? row('Livraison', C.eur(o.ship)) : ''}${row('Protection Repieces', C.eur(o.fee))}${o.remise ? row('Code ' + C.esc(o.promo), '− ' + C.eur(o.remise)) : ''}${row('Total payé', C.eur(o.total), true)}</table>`;
  const codeR = o.mode === 'retrait' ? await C.getRetraitCode(sb, o) : null;
  const modeTxt = o.mode === 'retrait'
    ? `Retrait en magasin chez <b>${C.esc(o.vendeur.nom)}</b>${seller && seller.adresseMag ? ` — ${C.esc(seller.adresseMag)}, ${C.esc(seller.cp || '')} ${C.esc(seller.ville || '')}` : ''}.<br>Votre code de retrait : <b style="font-size:22px;letter-spacing:.15em">${C.esc(codeR)}</b><br><span style="color:#6E6C82;font-size:13px">Ne le donnez au vendeur qu'au moment où il vous remet la pièce : c'est ce code qui libère son paiement.</span>`
    : o.mode === 'dom' ? `Livraison Colissimo à domicile : ${C.esc(o.adresse.nom)}, ${C.esc(o.adresse.rue)}, ${C.esc(o.adresse.cp)} ${C.esc(o.adresse.ville)}.`
    : `Livraison en point relais : ${C.esc(o.relais.nom)}, ${C.esc(o.relais.adr)}.`;

  const r = { acheteur: false, vendeur: false, at: Date.now() };
  r.acheteur = await C.sendMail({
    to: buyerEmail, bcc: 'contact@repieces.fr', subject: `Commande ${no} confirmée — ${o.titre}`, title: 'Paiement accepté, merci !',
    html: `<p>Votre paiement de <b>${C.eur(o.total)}</b> est enregistré. L'argent reste bloqué chez Repieces et n'est versé au vendeur qu'une fois la pièce reçue et conforme.</p>${recap}<p>${modeTxt}</p>${btn('Suivre ma commande')}`,
  });
  if (seller && seller.email) {
    r.vendeur = await C.sendMail({
      to: seller.email, subject: `Nouvelle vente ${no} — ${o.titre}`, title: 'Vous avez vendu une pièce',
      html: `<p><b>${C.esc(o.acheteurNom || 'Un acheteur')}</b> vient de payer <b>${C.eur(o.prix)}</b> pour :</p>${recap}<p>${o.mode === 'retrait'
        ? 'L’acheteur viendra retirer la pièce en magasin avec un code à 4 chiffres : saisissez-le dans l’appli au moment de la remise, cela libère vos fonds.'
        : `Préparez le colis (${o.poids ? String(o.poids).replace('.', ',') + ' kg' : 'taille ' + C.esc(o.taille || 'M')}), imprimez l'étiquette depuis l'appli puis marquez la commande « expédiée ». Vos fonds (${C.eur(o.net)} net, commission déduite) sont libérés quand l'acheteur confirme la réception.`}</p>${btn('Voir la commande')}`,
    });
  }
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) r.erreur = 'SMTP non configuré';
  try { await C.patchDoc(sb, 'commandes', o.id, { mails: r }); } catch (_) {}
  return r;
}

async function oversold(sb, stripe, s, o, manque) {
  const now = Date.now(); let refund = null;
  try { const r = await stripe.refunds.create({ payment_intent: s.payment_intent, reason: 'requested_by_customer', metadata: { orderId: o.id, motif: 'stock' } }, { idempotencyKey: 'refund_' + o.id }); refund = { id: r.id, amount: (r.amount || 0) / 100, at: now }; }
  catch (e) { console.error('refund oversold', e.message); }
  await C.patchDoc(sb, 'commandes', o.id, { status: 'annulee', annulePar: 'stock', annuleMotif: 'Pièce vendue entre-temps (stock indisponible)', annuleAt: now, updatedAt: now, refund,
    stripe: { ...(o.stripe || {}), sessionId: s.id, paymentIntent: s.payment_intent, amountTotal: (s.amount_total || 0) / 100 } });
  try {
    const buyer = await C.getDoc(sb, 'comptes', o.buyerId); const to = (s.customer_details && s.customer_details.email) || (buyer && buyer.email);
    if (to) await C.sendMail({ to, subject: 'Commande annulée et remboursée — pièce déjà vendue',
      title: 'Désolé, la pièce venait d’être vendue',
      html: `<p>Un autre acheteur a validé son paiement quelques secondes avant vous pour : <b>${manque.map(C.esc).join(', ')}</b>.</p><p>Votre commande est annulée et <b>vous êtes remboursé intégralement</b> (${C.eur((s.amount_total || 0) / 100)}), sur la carte utilisée. Le remboursement apparaît sous 3 à 5 jours ouvrés selon votre banque.</p><p>Vous pouvez demander à être prévenu dès qu’une pièce identique est remise en vente.</p>${C.mailBtn('Chercher une autre offre', C.APP_URL)}` });
  } catch (e) { console.error('mail oversold', e.message); }
}

// Paiement abandonné : un seul rappel par commande, si la pièce est toujours en vente et si l'acheteur n'a pas refusé
// les rappels (Compte → E-mails). Aucune relance pour un achat déjà payé ailleurs entre-temps.
async function relance(sb, o) {
  const aid = (o.items && o.items[0] && o.items[0].aid) || o.aid; if (!aid || !o.buyerId) return;
  const a = await C.getDoc(sb, 'annonces', aid); if (!a || a.status !== 'active' || !(+a.qte > 0)) return;
  const b = await C.getDoc(sb, 'comptes', o.buyerId); if (!b || !b.email || (b.notifs && b.notifs.relances === false)) return;
  const { data: paid } = await sb.from('commandes').select('id').eq('data->>buyerId', o.buyerId).contains('data', { items: [{ aid }] }).neq('data->>status', 'attente_paiement').limit(1);
  if (paid && paid.length) return;
  const { error: dup } = await sb.from('vehicules').insert({ id: `notif:relance:${o.buyerId}:${aid}`, data: { at: Date.now(), orderId: o.id } });
  if (dup) return; // déjà relancé pour cette pièce
  await C.sendMail({ to: b.email, subject: `Votre pièce vous attend : ${a.titre}`, title: 'Le paiement n’a pas été finalisé',
    html: `<p>Vous étiez sur le point d’acheter <b>${C.esc(a.titre)}</b> à <b>${C.eur(+a.prix)}</b>. Le paiement n’a pas abouti, rien n’a été débité.</p><p>La pièce est toujours disponible${+a.qte === 1 ? ', mais c’est la dernière' : ''}.</p>${C.mailBtn('Reprendre mon achat', `${C.APP_URL}/#annonce-${aid}`)}<p style="font-size:12px;color:#888">Un seul rappel par pièce. Vous pouvez désactiver ces rappels dans Compte → E-mails.</p>` });
}
module.exports.orderMails = orderMails;
