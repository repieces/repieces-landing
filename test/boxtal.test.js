// Étiquettes Boxtal : jamais deux envois facturés pour une même commande, et réservées au vendeur (ou à l'admin).
// L'API Boxtal est simulée (fetch remplacé) : aucun envoi réel n'est créé.
const test = require('node:test');
const assert = require('node:assert/strict');
const { install, fakeRes, streamReq: jsonReq, rawReq } = require('./fakes');

const boxtal = () => require('../api/boxtal');
const webhook = () => require('../api/stripe/webhook');

function fakeBoxtal() {
  const calls = [];
  global.fetch = async (url, opt = {}) => {
    await new Promise((r) => setTimeout(r, 5)); // latence réseau : laisse les appels simultanés se croiser
    const u = String(url); calls.push({ url: u, method: opt.method || 'GET' });
    const ok = (j) => ({ ok: true, status: 200, json: async () => j, text: async () => JSON.stringify(j) });
    if (u.includes('/token')) return ok({ accessToken: 'tok', expiresIn: 3600 });
    if (u.includes('content-category')) return ok({ content: [{ id: 'content:v1:40110', label: 'Pièces détachées auto' }] });
    if (u.includes('shipping-order')) return ok({ content: { id: 'bx_' + calls.filter((c) => c.url.includes('shipping-order')).length, status: 'PENDING' } });
    return { ok: false, status: 404, json: async () => ({}), text: async () => '{}' };
  };
  return { orders: () => calls.filter((c) => c.url.includes('shipping-order')).length };
}

function seed(db, status = 'payee') {
  db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur Test' });
  db.put('comptes', 'seller', { email: 's@test.fr', nom: 'Garage', type: 'garage', adresseMag: '12 rue des Pièces', cp: '92000', ville: 'Nanterre' });
  db.put('annonces', 'a1', { titre: 'Filtre', prix: 20, qte: 1, status: 'active', sellerId: 'seller' });
  db.put('commandes', 'cA1', { titre: 'Filtre', items: [{ aid: 'a1', titre: 'Filtre', prix: 20, qte: 1 }], prix: 20, net: 19, total: 26, poids: 0.5, mode: 'relay',
    relais: { id: '123', nom: 'Relais', adr: '1 rue X, 92000 Nanterre', cp: '92000', ville: 'Nanterre' }, vendeur: { nom: 'Garage' }, acheteurNom: 'Acheteur Test',
    buyerId: 'buyer', sellerId: 'seller', status, createdAt: Date.now(), stripe: { sessionId: 'cs_cA1' } });
}
function env() { process.env.BOXTAL_ACCESS_KEY = 'k'; process.env.BOXTAL_SECRET_KEY = 's'; process.env.BOXTAL_LABELS = 'on'; }
const paid = { type: 'checkout.session.completed', data: { object: { id: 'cs_cA1', payment_status: 'paid', payment_intent: 'pi_1', amount_total: 2600, metadata: { orderId: 'cA1' }, customer_details: { email: 'b@test.fr' } } } };
async function label(ctx, userId, headers) { ctx.user = { id: userId, email: userId + '@test.fr' }; const r = fakeRes(); await boxtal()(jsonReq({ action: 'label', orderId: 'cA1' }, headers), r); return r; }

test('webhook de paiement livré deux fois avec BOXTAL_LABELS=on : une seule étiquette', async () => {
  const ctx = install(); seed(ctx.db, 'attente_paiement'); env(); const bx = fakeBoxtal();
  await Promise.all([webhook()(rawReq(paid), fakeRes()), webhook()(rawReq(paid), fakeRes())]);
  assert.equal(bx.orders(), 1);
  assert.equal(ctx.db.get('commandes', 'cA1').boxtal.orderId, 'bx_1');
});

test('le vendeur clique « Créer l’étiquette » deux fois de suite : un seul envoi Boxtal facturé', async () => {
  const ctx = install(); seed(ctx.db); env(); const bx = fakeBoxtal();
  ctx.user = { id: 'seller', email: 's@test.fr' };
  const r1 = fakeRes(), r2 = fakeRes();
  await Promise.all([boxtal()(jsonReq({ action: 'label', orderId: 'cA1' }), r1), boxtal()(jsonReq({ action: 'label', orderId: 'cA1' }), r2)]);
  assert.equal(bx.orders(), 1, 'deux clics simultanés ne doivent pas créer deux envois');
  assert.ok([r1, r2].every((r) => r.code === 200 || r.code === 409), `${r1.code} ${r2.code}`);
  const again = await label(ctx, 'seller');
  assert.equal(again.code, 200); assert.equal(again.body.already, true); assert.equal(bx.orders(), 1);
});

test('étiquette : un tiers ou un collaborateur « vendeur » (sans droit commandes) est refusé', async () => {
  const ctx = install(); seed(ctx.db); env(); const bx = fakeBoxtal();
  assert.equal((await label(ctx, 'intrus')).code, 403);
  assert.equal((await label(ctx, 'buyer')).code, 403);
  ctx.db.put('membres', 'm1', { shopId: 'seller', uid: 'emp', role: 'vendeur', statut: 'actif' });
  assert.equal((await label(ctx, 'emp', { 'x-repieces-shop': 'seller' })).code, 403);
  // Se faire passer pour le magasin sans en être membre : refusé.
  assert.equal((await label(ctx, 'intrus', { 'x-repieces-shop': 'seller' })).code, 403);
  assert.equal(bx.orders(), 0);
  // Collaborateur « expédition » : autorisé.
  ctx.db.put('membres', 'm2', { shopId: 'seller', uid: 'exp', role: 'expedition', statut: 'actif' });
  assert.equal((await label(ctx, 'exp', { 'x-repieces-shop': 'seller' })).code, 200);
  assert.equal(bx.orders(), 1);
});

test('étiquette refusée pour une commande non payée ou déjà expédiée', async () => {
  for (const st of ['attente_paiement', 'expediee', 'annulee']) {
    const ctx = install(); seed(ctx.db, st); env(); const bx = fakeBoxtal();
    assert.equal((await label(ctx, 'seller')).code, 409, st); assert.equal(bx.orders(), 0);
  }
});

test('webhook Boxtal : signature obligatoire (un faux « livré » ne déclenche pas la libération des fonds), date de livraison figée', async () => {
  const crypto = require('crypto');
  const ctx = install(); seed(ctx.db); env();
  const ev = { type: 'TRACKING_CHANGED', shipmentExternalId: 'cA1', payload: { trackings: [{ status: 'DELIVERED', trackingNumber: 'MR1' }] } };
  const send = async (obj, sig) => { const r = rawReq(obj); r.query = { route: 'webhook' }; r.headers = sig ? { 'x-bxt-signature': sig } : {}; const res = fakeRes(); await boxtal()(r, res); return res; };
  assert.equal((await send(ev)).code, 401);
  assert.equal((await send(ev, 'a'.repeat(64))).code, 401);
  assert.equal(ctx.db.get('commandes', 'cA1').livreAt, undefined);
  const secret = crypto.createHmac('sha256', 's').update('repieces-boxtal-webhook').digest('hex').slice(0, 40);
  const sign = (o) => crypto.createHmac('sha256', secret).update(Buffer.from(JSON.stringify(o))).digest('hex');
  assert.equal((await send(ev, sign(ev))).code, 200);
  const o = ctx.db.get('commandes', 'cA1');
  assert.equal(o.status, 'expediee'); assert.ok(o.livreAt);
  const first = o.livreAt; await new Promise((r) => setTimeout(r, 5));
  await send(ev, sign(ev));
  assert.equal(ctx.db.get('commandes', 'cA1').livreAt, first, 'un second « livré » ne repousse pas le délai de 3 jours');
});
