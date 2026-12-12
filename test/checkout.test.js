// Création du paiement (api/stripe/checkout) : prix recalculés côté serveur, réservation du dernier exemplaire,
// pièces interdites à l'envoi, port au poids + marge. Base et Stripe simulés (test/fakes.js), aucun appel réseau.
const test = require('node:test');
const assert = require('node:assert/strict');
const { install, fakeRes, jsonReq, rawReq } = require('./fakes');

const checkout = () => require('../api/stripe/checkout');
const webhook = () => require('../api/stripe/webhook');
const MIN = 60e3;

function seed(db, { annonce = {}, seller = {}, cfg = {} } = {}) {
  (db.tables.config ||= new Map()).set('app', { id: 'app', key: 'app', value: { paiementsActifs: true, ...cfg } });
  db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur Un', type: 'particulier' });
  db.put('comptes', 'buyer2', { email: 'b2@test.fr', nom: 'Acheteur Deux', type: 'particulier' });
  db.put('comptes', 'seller', { email: 's@test.fr', nom: 'Garage', type: 'particulier', ...seller });
  db.put('annonces', 'a1', { titre: 'Filtre à huile', prix: 20, qte: 1, status: 'active', sellerId: 'seller', poids: 0.4, poidsSrc: 'article', ...annonce });
}
const relay = { mode: 'relay', relais: { id: '123', nom: 'Relais Tabac', adr: '1 rue X, 92000 Nanterre', cp: '92000', ville: 'Nanterre' } };
async function buy(ctx, userId, body) {
  ctx.user = { id: userId, email: userId + '@test.fr' };
  const res = fakeRes(); await checkout()(jsonReq({ items: [{ aid: 'a1', qte: 1 }], ...relay, ...body }), res); return res;
}

test('prix recalculés côté serveur : pièce + port au poids (palier Boxtal + 1 € de marge) + protection 5 % + 0,70 €', async () => {
  const ctx = install(); seed(ctx.db);
  // Un client malveillant envoie des prix : ils doivent être ignorés.
  const r = await buy(ctx, 'buyer', { items: [{ aid: 'a1', qte: 1, prix: 1 }], total: 1, ship: 0, fee: 0 });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  const o = ctx.db.get('commandes', r.body.orderId);
  // 0,4 kg pièce seule → 0,5 kg déclaré (emballage) → palier ≤ 0,5 kg relais 3,77 € + 1 € de marge
  assert.equal(o.poids, 0.5); assert.equal(o.ship, 4.77); assert.equal(o.shipCout, 3.77);
  assert.equal(o.fee, 1.7); assert.equal(o.prix, 20); assert.equal(o.total, 26.47);
  assert.equal(o.commission, 1.6, '8 % pour un vendeur particulier'); assert.equal(o.net, 18.4);
  assert.equal(o.status, 'attente_paiement');
  const s = ctx.stripe.calls.sessions[0];
  assert.equal(s.line_items.reduce((t, l) => t + l.price_data.unit_amount * l.quantity, 0), 2647, 'Stripe encaisse exactement le total calculé');
  assert.ok(s.expires_at * 1000 - Date.now() <= 30 * MIN + 1000, 'session Stripe de 30 min max');
});

test('commission pro 5 % ; marge sur le port réglable dans l’admin', async () => {
  const ctx = install(); seed(ctx.db, { seller: { type: 'garage' }, cfg: { labelMargin: 2 } });
  const r = await buy(ctx, 'buyer', {});
  const o = ctx.db.get('commandes', r.body.orderId);
  assert.equal(o.commission, 1); assert.equal(o.ship, 5.77);
});

test('dernier exemplaire réservé pendant le paiement d’un autre acheteur, libéré après 31 min', async () => {
  const ctx = install(); seed(ctx.db);
  const a = await buy(ctx, 'buyer', {}); assert.equal(a.code, 200);
  const b = await buy(ctx, 'buyer2', {});
  assert.equal(b.code, 409); assert.match(b.body.error, /Un autre acheteur est en train de payer/);
  const again = await buy(ctx, 'buyer', {}); assert.equal(again.code, 200, 'le même acheteur peut relancer son paiement');
  for (const row of ctx.db.tables.commandes.values()) row.data.createdAt = Date.now() - 32 * MIN;
  const c = await buy(ctx, 'buyer2', {}); assert.equal(c.code, 200, 'réservation expirée : la pièce redevient disponible');
});

test('deux paiements lancés à la même seconde pour le dernier exemplaire : un seul vendu, l’autre remboursé', async () => {
  const ctx = install(); seed(ctx.db);
  ctx.user = { id: 'buyer', email: 'b@test.fr' };
  const r1 = fakeRes(), r2 = fakeRes();
  // Les deux vérifications de réservation se croisent : les deux sessions sont créées…
  const p1 = checkout()(jsonReq({ items: [{ aid: 'a1', qte: 1 }], ...relay }), r1);
  ctx.user = { id: 'buyer2', email: 'b2@test.fr' };
  const p2 = checkout()(jsonReq({ items: [{ aid: 'a1', qte: 1 }], ...relay }), r2);
  await Promise.all([p1, p2]);
  const ids = [r1, r2].filter((r) => r.code === 200).map((r) => r.body.orderId);
  // … et c'est le webhook qui tranche : stock décompté atomiquement, le second payé est remboursé.
  const paid = (id) => ({ type: 'checkout.session.completed', data: { object: { id: 'cs_' + id, payment_status: 'paid', payment_intent: 'pi_' + id, amount_total: 2647, metadata: { orderId: id }, customer_details: { email: 'x@test.fr' } } } });
  await Promise.all(ids.map((id) => webhook()(rawReq(paid(id)), fakeRes())));
  const st = ids.map((id) => ctx.db.get('commandes', id).status);
  assert.equal(st.filter((x) => x === 'payee').length, 1);
  assert.equal(st.filter((x) => x === 'annulee').length, ids.length - 1);
  assert.equal(ctx.stripe.calls.refunds.length, ids.length - 1);
  assert.equal(ctx.db.get('annonces', 'a1').qte, 0);
});

test('refus : sa propre pièce, pièce vendue, quantité trop grande, réservée aux pros', async () => {
  let ctx = install(); seed(ctx.db);
  assert.equal((await buy(ctx, 'seller', {})).code, 400);
  ctx = install(); seed(ctx.db, { annonce: { status: 'vendue' } });
  assert.equal((await buy(ctx, 'buyer', {})).code, 409);
  ctx = install(); seed(ctx.db);
  assert.equal((await buy(ctx, 'buyer', { items: [{ aid: 'a1', qte: 2 }] })).code, 409);
  ctx = install(); seed(ctx.db, { annonce: { visibilite: 'pro' } });
  assert.equal((await buy(ctx, 'buyer', {})).code, 403);
});

test('livraison : encombrant ou vitrage en main propre seulement, plus de 20 kg refusé, pas de retrait chez un particulier', async () => {
  let ctx = install(); seed(ctx.db, { annonce: { cat: 'vitrage', titre: 'Pare-brise' } });
  let r = await buy(ctx, 'buyer', {}); assert.equal(r.code, 400); assert.match(r.body.error, /main propre/);
  ctx = install(); seed(ctx.db, { annonce: { taille: 'XL', titre: 'Capot' } });
  assert.equal((await buy(ctx, 'buyer', {})).code, 400);
  ctx = install(); seed(ctx.db, { annonce: { poids: 25, poidsSrc: 'pese' } });
  r = await buy(ctx, 'buyer', {}); assert.equal(r.code, 400); assert.match(r.body.error, /20 kg/);
  ctx = install(); seed(ctx.db);
  r = await buy(ctx, 'buyer', { mode: 'retrait', relais: null }); assert.equal(r.code, 400); assert.match(r.body.error, /Retrait/);
  ctx = install(); seed(ctx.db, { seller: { type: 'garage' }, annonce: { retrait: true } });
  r = await buy(ctx, 'buyer', { mode: 'retrait', relais: null }); assert.equal(r.code, 200);
  assert.equal(ctx.db.get('commandes', r.body.orderId).ship, 0, 'retrait en magasin : pas de port');
});

test('paiements fermés avant le lancement, compte suspendu refusé', async () => {
  let ctx = install(); seed(ctx.db, { cfg: { paiementsActifs: false } });
  assert.equal((await buy(ctx, 'buyer', {})).code, 403);
  ctx = install(); seed(ctx.db); ctx.db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur', statut: 'bloque' });
  assert.equal((await buy(ctx, 'buyer', {})).code, 403);
});
