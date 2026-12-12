// Tests des cas critiques du paiement. Lancer : npm test (aucun accès réseau, base et Stripe simulés).
const test = require('node:test');
const assert = require('node:assert/strict');
const { install, fakeRes, jsonReq, rawReq } = require('./fakes');
const C = require('../lib/common');

const JOUR = 864e5;
const webhook = () => require('../api/stripe/webhook');
const release = () => require('../api/stripe/release');
const cron = () => require('../api/cron/paiements');

function seed(db, { orderId = 'cA1', aid = 'a1', qte = 1, status = 'attente_paiement', extra = {} } = {}) {
  if (!db.get('annonces', aid)) db.put('annonces', aid, { titre: 'Filtre à huile', prix: 20, qte, status: 'active', sellerId: 'seller' });
  db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur' });
  db.put('comptes', 'seller', { email: 's@test.fr', nom: 'Garage', stripeAccountId: 'acct_1', stripePayoutsOk: true });
  db.put('commandes', orderId, { titre: 'Filtre à huile', items: [{ aid, titre: 'Filtre à huile', prix: 20, qte: 1 }], prix: 20, commission: 1, net: 19, fee: 1.7, ship: 4.49, total: 26.19,
    mode: 'relay', relais: { nom: 'Relais', adr: '1 rue' }, vendeur: { nom: 'Garage' }, buyerId: 'buyer', sellerId: 'seller', status, createdAt: Date.now(), stripe: { sessionId: 'cs_' + orderId }, ...extra });
}
const paidEvent = (orderId, pi = 'pi_' + orderId) => ({ type: 'checkout.session.completed', data: { object: { id: 'cs_' + orderId, payment_status: 'paid', payment_intent: pi, amount_total: 2619, metadata: { orderId }, customer_details: { email: 'b@test.fr' } } } });
async function hook(ev) { const res = fakeRes(); await webhook()(rawReq(ev), res); return res; }
async function rel(body, user) { const res = fakeRes(); await release()(jsonReq(body), res); return res; }

test('webhook livré deux fois en même temps : une seule prise en compte (stock, e-mails)', async () => {
  const { db, mails } = install(); seed(db, { qte: 3 });
  const [r1, r2] = await Promise.all([hook(paidEvent('cA1')), hook(paidEvent('cA1'))]);
  assert.equal(r1.code, 200); assert.equal(r2.code, 200);
  assert.equal(db.get('commandes', 'cA1').status, 'payee');
  assert.equal(db.get('annonces', 'a1').qte, 2, 'stock décompté une seule fois');
  assert.equal(mails.filter((m) => /confirmée/.test(m.subject)).length, 1, 'un seul e-mail acheteur');
});

test('webhook rejoué plus tard : aucun effet', async () => {
  const { db, mails } = install(); seed(db, { qte: 3 });
  await hook(paidEvent('cA1')); const n = mails.length;
  await hook(paidEvent('cA1'));
  assert.equal(db.get('annonces', 'a1').qte, 2); assert.equal(mails.length, n);
});

test('double achat du dernier exemplaire : le second est annulé et remboursé', async () => {
  const { db, stripe } = install(); seed(db, { orderId: 'cA1' }); seed(db, { orderId: 'cB2' });
  db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur' });
  await Promise.all([hook(paidEvent('cA1')), hook(paidEvent('cB2'))]);
  const st = [db.get('commandes', 'cA1').status, db.get('commandes', 'cB2').status].sort();
  assert.deepEqual(st, ['annulee', 'payee']);
  assert.equal(stripe.calls.refunds.length, 1);
  assert.equal(db.get('annonces', 'a1').status, 'vendue'); assert.equal(db.get('annonces', 'a1').qte, 0);
});

test('session expirée : commande non payée supprimée, une seule relance', async () => {
  const { db } = install(); seed(db);
  const ev = { type: 'checkout.session.expired', data: { object: { metadata: { orderId: 'cA1' } } } };
  await Promise.all([hook(ev), hook(ev)]);
  assert.equal(db.get('commandes', 'cA1'), null);
});

test('confirmation de réception en double clic : un seul virement, un seul e-mail', async () => {
  const { db, stripe, mails } = install(); seed(db, { status: 'expediee', extra: { stripe: { paymentIntent: 'pi_1', chargeId: 'ch_1' } } });
  const [a, b] = await Promise.all([rel({ orderId: 'cA1' }), rel({ orderId: 'cA1' })]);
  assert.deepEqual([a.code, b.code].sort(), [200, 409]);
  assert.equal(db.get('commandes', 'cA1').status, 'terminee');
  assert.equal(stripe.calls.transfers.length, 1);
  assert.equal(mails.filter((m) => /fonds sont libérés/.test(m.subject)).length, 1);
});

test('accès non autorisé : un tiers ne peut pas libérer les fonds', async () => {
  const ctx = install(); seed(ctx.db, { status: 'expediee', extra: { stripe: { paymentIntent: 'pi_1' } } });
  ctx.user = { id: 'intrus', email: 'x@test.fr' };
  const r = await rel({ orderId: 'cA1' });
  assert.equal(r.code, 403); assert.equal(ctx.db.get('commandes', 'cA1').status, 'expediee');
  assert.equal(ctx.stripe.calls.transfers.length, 0);
});

test('code de retrait : bloqué après 5 essais erronés', async () => {
  const ctx = install(); seed(ctx.db, { status: 'payee', extra: { mode: 'retrait', stripe: { paymentIntent: 'pi_1' } } });
  await C.setRetraitCode(ctx.db, 'cA1', 'buyer');
  const bon = ctx.db.get('vehicules', 'retrait:cA1') ? ctx.db.tables.vehicules.get('retrait:cA1').data.code : null;
  ctx.user = { id: 'seller', email: 's@test.fr' };
  const faux = bon === '1111' ? '2222' : '1111';
  for (let i = 0; i < 5; i++) assert.equal((await rel({ orderId: 'cA1', code: faux })).code, 400);
  const r = await rel({ orderId: 'cA1', code: bon });
  assert.equal(r.code, 429, 'même le bon code est refusé après 5 erreurs');
  assert.equal(ctx.stripe.calls.transfers.length, 0);
});

test('contestation bancaire : enregistrée, admin prévenu une fois, virement suspendu', async () => {
  const { db, stripe, mails } = install(); seed(db, { status: 'expediee', extra: { stripe: { paymentIntent: 'pi_9', chargeId: 'ch_9' } } });
  const ev = { type: 'charge.dispute.created', data: { object: { id: 'dp_1', payment_intent: 'pi_9', amount: 2619, reason: 'fraudulent', status: 'needs_response', evidence_details: { due_by: 1900000000 } } } };
  await hook(ev); await hook(ev);
  assert.equal(db.get('commandes', 'cA1').dispute.status, 'needs_response');
  assert.equal(mails.filter((m) => /contestation/i.test(m.subject)).length, 1);
  const r = await rel({ orderId: 'cA1' });
  assert.equal(r.code, 200);
  assert.equal(stripe.calls.transfers.length, 0, 'aucun virement pendant la contestation');
  assert.match(db.get('commandes', 'cA1').payoutError, /Contestation/);
});

test('remboursement partiel : noté sans changer le statut', async () => {
  const { db } = install(); seed(db, { status: 'expediee', extra: { stripe: { paymentIntent: 'pi_5' } } });
  await hook({ type: 'charge.refunded', data: { object: { payment_intent: 'pi_5', refunded: false, amount_refunded: 449 } } });
  const o = db.get('commandes', 'cA1');
  assert.equal(o.status, 'expediee'); assert.equal(o.refundPartiel.amount, 4.49);
  await hook({ type: 'charge.refunded', data: { object: { payment_intent: 'pi_5', refunded: true, amount_refunded: 2619 } } });
  assert.equal(db.get('commandes', 'cA1').status, 'remboursee');
});

test('tâche du jour : libère à J+3 après livraison, rappelle à J+3 et annule à J+5 sans expédition', async () => {
  const { db, stripe, mails } = install();
  const now = Date.now();
  seed(db, { orderId: 'cLiv', aid: 'a1', status: 'expediee', extra: { livreAt: now - 3.1 * JOUR, stripe: { paymentIntent: 'pi_l', chargeId: 'ch_l' } } });
  seed(db, { orderId: 'cRec', aid: 'a2', status: 'expediee', extra: { livreAt: now - 1 * JOUR, stripe: { paymentIntent: 'pi_r' } } });
  seed(db, { orderId: 'cOld', aid: 'a3', qte: 0, status: 'payee', extra: { paidAt: now - 5.2 * JOUR, stripe: { paymentIntent: 'pi_o' } } });
  db.put('annonces', 'a3', { titre: 'Disque', qte: 0, status: 'vendue', sellerId: 'seller' });
  seed(db, { orderId: 'cRap', aid: 'a4', status: 'payee', extra: { paidAt: now - 3.5 * JOUR, stripe: { paymentIntent: 'pi_p' } } });
  seed(db, { orderId: 'cMag', aid: 'a5', status: 'payee', extra: { mode: 'retrait', paidAt: now - 9 * JOUR } });

  const dry = fakeRes(); await cron()({ method: 'GET', headers: {}, query: { dry: '1' } }, dry);
  assert.equal(dry.body.liberer.length, 1); assert.equal(dry.body.annuler.length, 1); assert.equal(dry.body.rappeler.length, 1);
  assert.equal(db.get('commandes', 'cLiv').status, 'expediee', 'le mode essai ne change rien');

  const r1 = fakeRes(); const r2 = fakeRes();
  await Promise.all([cron()({ method: 'GET', headers: {}, query: {} }, r1), cron()({ method: 'GET', headers: {}, query: {} }, r2)]);
  assert.equal(db.get('commandes', 'cLiv').status, 'terminee');
  assert.equal(db.get('commandes', 'cRec').status, 'expediee');
  assert.equal(db.get('commandes', 'cOld').status, 'annulee');
  assert.equal(db.get('annonces', 'a3').status, 'active'); assert.equal(db.get('annonces', 'a3').qte, 1);
  assert.equal(db.get('commandes', 'cMag').status, 'payee', 'retrait en magasin : pas d’annulation auto');
  assert.equal(stripe.calls.transfers.length, 1); assert.equal(stripe.calls.refunds.length, 1);
  assert.equal(mails.filter((m) => /^Pensez à expédier/.test(m.subject)).length, 1, 'un seul rappel même si la tâche tourne deux fois');
});

test('tâche du jour : refusée sans le secret cron', async () => {
  install(); process.env.CRON_SECRET = 's3cret';
  const r = fakeRes(); await cron()({ method: 'GET', headers: {}, query: {} }, r);
  assert.equal(r.code, 401); delete process.env.CRON_SECRET;
});

test('commission : 8 % particulier, 5 % pro, l’ancien réglage « lancement » est ignoré', () => {
  const cfg = { ...C.CFG_DEFAULT, lancement: true };
  assert.equal(C.commOf(cfg, 100, 'particulier'), 8);
  assert.equal(C.commOf(cfg, 100, 'garage'), 5);
  assert.equal(C.fee(cfg, 100), 5.7);
});

test('libération J+3 : jamais pour une commande en litige ou contestée, ni quand l’admin a suspendu la règle', async () => {
  const { db, stripe } = install(); const now = Date.now();
  seed(db, { orderId: 'cLit', aid: 'a1', status: 'litige', extra: { livreAt: now - 10 * JOUR, stripe: { paymentIntent: 'pi_a', chargeId: 'ch_a' } } });
  seed(db, { orderId: 'cDis', aid: 'a2', status: 'expediee', extra: { livreAt: now - 4 * JOUR, dispute: { id: 'dp_1', status: 'needs_response' }, stripe: { paymentIntent: 'pi_b', chargeId: 'ch_b' } } });
  await cron()({ method: 'GET', headers: {}, query: {} }, fakeRes());
  assert.equal(db.get('commandes', 'cLit').status, 'litige');
  assert.equal(stripe.calls.transfers.length, 0, 'aucun virement pendant un litige ou une contestation bancaire');
  // Interrupteur admin : autoLiberation false
  const ctx = install(); (ctx.db.tables.config ||= new Map()).set('app', { id: 'app', key: 'app', value: { autoLiberation: false, autoAnnulation: false } });
  seed(ctx.db, { orderId: 'cLiv', status: 'expediee', extra: { livreAt: now - 4 * JOUR, stripe: { paymentIntent: 'pi_l', chargeId: 'ch_l' } } });
  seed(ctx.db, { orderId: 'cOld', aid: 'a3', status: 'payee', extra: { paidAt: now - 6 * JOUR, stripe: { paymentIntent: 'pi_o' } } });
  await cron()({ method: 'GET', headers: {}, query: {} }, fakeRes());
  assert.equal(ctx.db.get('commandes', 'cLiv').status, 'expediee'); assert.equal(ctx.db.get('commandes', 'cOld').status, 'payee');
  assert.equal(ctx.stripe.calls.transfers.length + ctx.stripe.calls.refunds.length, 0);
});

test('annulation J+5 : une commande expédiée entre-temps n’est pas annulée', async () => {
  const { db, stripe } = install(); const now = Date.now();
  seed(db, { orderId: 'cExp', status: 'payee', extra: { paidAt: now - 6 * JOUR, expedieAt: now - JOUR, stripe: { paymentIntent: 'pi_e' } } });
  await cron()({ method: 'GET', headers: {}, query: {} }, fakeRes());
  assert.equal(db.get('commandes', 'cExp').status, 'payee'); assert.equal(stripe.calls.refunds.length, 0);
});

test('webhook Stripe : signature invalide refusée, aucun effet', async () => {
  const { db, stripe } = install(); seed(db, { qte: 3 });
  stripe.webhooks.constructEvent = () => { throw new Error('No signatures found'); };
  const r = await hook(paidEvent('cA1'));
  assert.equal(r.code, 400); assert.equal(db.get('commandes', 'cA1').status, 'attente_paiement');
});

test('tâches planifiées (baisses, registre) : refusées sans le secret cron', async () => {
  install(); process.env.CRON_SECRET = 's3cret';
  for (const m of ['baisses', 'registre', 'digest']) {
    const r = fakeRes(); await require('../api/cron/' + m)({ method: 'GET', headers: {}, query: { type: 'jour' } }, r);
    assert.equal(r.code, 401, m);
  }
  delete process.env.CRON_SECRET;
});
