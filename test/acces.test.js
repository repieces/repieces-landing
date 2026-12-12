// Accès non autorisé côté serveur (fonctions api/) : un compte ne lit ni ne modifie la commande, l'annonce ou l'argent
// d'un autre ; les collaborateurs n'ont jamais accès à l'argent ; l'admin exige la double authentification si elle est activée.
// Ce qui ne passe PAS par ces fonctions (lecture/écriture directe dans Supabase depuis l'appli) dépend des règles RLS
// de la base, absentes du dépôt : non couvert ici (voir test/README.md).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { install, fakeRes, jsonReq } = require('./fakes');

const call = async (ctx, mod, userId, body, headers, extra = {}) => {
  ctx.user = { id: userId, email: extra.email || userId + '@test.fr', aal: extra.aal || 'aal1' };
  const res = fakeRes(); await require('../api/' + mod)(jsonReq(body, headers), res); return res;
};
const shop = { 'x-repieces-shop': 'seller' };

function seed(db, status = 'expediee', extra = {}) {
  db.put('comptes', 'buyer', { email: 'b@test.fr', nom: 'Acheteur', type: 'particulier' });
  db.put('comptes', 'seller', { email: 's@test.fr', nom: 'Magasin', type: 'magasin', stripeAccountId: 'acct_shop', stripePayoutsOk: true });
  db.put('comptes', 'intrus', { email: 'x@test.fr', nom: 'Intrus', type: 'particulier' });
  db.put('comptes', 'emp', { email: 'emp@test.fr', nom: 'Employé', type: 'particulier' });
  db.put('comptes', 'boss', { email: 'contact@repieces.fr', nom: 'Admin' });
  db.put('annonces', 'a1', { titre: 'Filtre', prix: 20, qte: 1, status: 'vendue', sellerId: 'seller' });
  db.put('commandes', 'cA1', { titre: 'Filtre', items: [{ aid: 'a1', titre: 'Filtre', prix: 20, qte: 1 }], prix: 20, net: 19, total: 26.19, mode: 'relay', relais: { nom: 'R', adr: '1 rue' },
    vendeur: { nom: 'Magasin' }, buyerId: 'buyer', sellerId: 'seller', status, createdAt: Date.now(), stripe: { paymentIntent: 'pi_1', chargeId: 'ch_1' }, ...extra });
}
const member = (db, uid, role, statut = 'actif') => db.put('membres', 'm_' + uid, { shopId: 'seller', uid, email: uid + '@test.fr', role, statut });

test('remboursement : réservé à l’admin « finance » ; ni l’acheteur, ni le vendeur, ni un collaborateur', async () => {
  const ctx = install(); seed(ctx.db); member(ctx.db, 'emp', 'gestion');
  for (const [u, h] of [['buyer'], ['seller'], ['intrus'], ['emp', shop]]) {
    assert.equal((await call(ctx, 'stripe/refund', u, { orderId: 'cA1' }, h)).code, 403, u);
  }
  ctx.db.put('comptes', 'cat', { email: 'cat@test.fr', role: 'admin', adminPerms: ['catalogue'] });
  assert.equal((await call(ctx, 'stripe/refund', 'cat', { orderId: 'cA1' })).code, 403, 'admin catalogue');
  assert.equal(ctx.stripe.calls.refunds.length, 0);
  assert.equal(ctx.db.get('commandes', 'cA1').status, 'expediee');
});

test('admin avec double authentification activée : refusé tant que le code n’est pas validé', async () => {
  const ctx = install(); seed(ctx.db); ctx.db.put('comptes', 'boss', { email: 'contact@repieces.fr', nom: 'Admin', mfa: true });
  assert.equal((await call(ctx, 'stripe/refund', 'boss', { orderId: 'cA1' }, {}, { email: 'contact@repieces.fr', aal: 'aal1' })).code, 403);
  assert.equal((await call(ctx, 'admin', 'boss', { action: 'whoami' }, {}, { email: 'contact@repieces.fr', aal: 'aal1' })).code, 403);
  assert.equal((await call(ctx, 'stripe/marge', 'boss', { action: 'info' }, {}, { email: 'contact@repieces.fr', aal: 'aal1' })).code, 403);
  const ok = await call(ctx, 'admin', 'boss', { action: 'whoami' }, {}, { email: 'contact@repieces.fr', aal: 'aal2' });
  assert.equal(ok.code, 200); assert.deepEqual(ok.body.perms, ['owner']);
  assert.equal((await call(ctx, 'admin', 'buyer', { action: 'whoami' })).code, 403, 'compte ordinaire');
  assert.equal((await call(ctx, 'stripe/marge', 'seller', { action: 'info' })).code, 403, 'marge Repieces : vendeur refusé');
});

test('remboursement admin après virement au vendeur : virement repris puis acheteur remboursé, une seule fois même en double clic', async () => {
  const ctx = install(); seed(ctx.db, 'terminee', { payout: { transferId: 'tr_9', amount: 19 } });
  const [r1, r2] = await Promise.all([
    call(ctx, 'stripe/refund', 'boss', { orderId: 'cA1', reason: 'litige' }, {}, { email: 'contact@repieces.fr' }),
    call(ctx, 'stripe/refund', 'boss', { orderId: 'cA1', reason: 'litige' }, {}, { email: 'contact@repieces.fr' }),
  ]);
  assert.deepEqual([r1.code, r2.code].sort(), [200, 409]);
  const o = ctx.db.get('commandes', 'cA1');
  assert.equal(o.status, 'remboursee'); assert.equal(o.payout.reversed, true);
  assert.equal(ctx.stripe.calls.reversals.length, 1); assert.equal(ctx.stripe.calls.refunds.length, 1);
  assert.equal(ctx.mails.filter((m) => /Remboursement effectué/.test(m.subject)).length, 1, 'un seul e-mail à l’acheteur');
  assert.equal((await call(ctx, 'stripe/refund', 'boss', { orderId: 'cA1' }, {}, { email: 'contact@repieces.fr' })).code, 409, 'déjà remboursée');
});

test('collaborateurs : jamais d’accès à l’argent (virement, réception à la place de l’acheteur, compte Stripe du magasin)', async () => {
  const ctx = install(); seed(ctx.db, 'terminee', { payoutPending: true }); member(ctx.db, 'emp', 'gestion');
  assert.equal((await call(ctx, 'stripe/release', 'emp', { orderId: 'cA1', action: 'payout' }, shop)).code, 403, 'relancer un virement');
  seed(ctx.db, 'expediee');
  const r = await call(ctx, 'stripe/release', 'emp', { orderId: 'cA1' }, shop);
  assert.equal(r.code, 409, 'confirmer la réception à la place de l’acheteur');
  assert.equal(ctx.stripe.calls.transfers.length, 0);
  // Compte Stripe : l'employé ne voit que le sien (aucun), jamais celui du magasin, même avec l'en-tête du magasin.
  const c = await call(ctx, 'stripe/connect', 'emp', { action: 'status' }, shop);
  assert.equal(c.code, 200); assert.equal(c.body.connected, false);
  assert.equal(ctx.db.get('comptes', 'seller').stripeAccountId, 'acct_shop');
});

test('collaborateurs : le rôle limite les actions ; invitation non acceptée ou membre retiré = aucun droit', async () => {
  const ctx = install(); seed(ctx.db);
  member(ctx.db, 'exp', 'expedition'); member(ctx.db, 'ven', 'vendeur'); member(ctx.db, 'inv', 'gestion', 'invite');
  // Stock (annonces) : vendeur oui, expédition non, invitation en attente non.
  assert.equal((await call(ctx, 'stock-import', 'ven', { action: 'history' }, shop)).code, 200);
  assert.equal((await call(ctx, 'stock-import', 'exp', { action: 'history' }, shop)).code, 403);
  assert.equal((await call(ctx, 'stock-import', 'inv', { action: 'history' }, shop)).code, 403);
  assert.equal((await call(ctx, 'stock-import', 'intrus', { action: 'history' }, shop)).code, 403);
  // Retrait en magasin : le code saisi par un employé « expédition » libère la vente, pas sans le bon code.
  seed(ctx.db, 'payee', { mode: 'retrait' });
  const C = require('../lib/common'); const code = await C.setRetraitCode(ctx.db, 'cA1', 'buyer');
  assert.equal((await call(ctx, 'stripe/release', 'ven', { orderId: 'cA1', code }, shop)).code, 403, 'rôle vendeur : pas les commandes');
  assert.equal((await call(ctx, 'stripe/release', 'inv', { orderId: 'cA1', code }, shop)).code, 403);
  assert.equal((await call(ctx, 'stripe/release', 'exp', { orderId: 'cA1', code }, shop)).code, 200);
  assert.equal(ctx.db.get('commandes', 'cA1').status, 'terminee');
  // Membre retiré : plus aucun accès.
  ctx.db.tables.membres.delete('m_ven');
  assert.equal((await call(ctx, 'stock-import', 'ven', { action: 'history' }, shop)).code, 403);
});

test('équipe : seul le titulaire pro gère son équipe ; invitation acceptée seulement par la bonne adresse', async () => {
  const ctx = install(); seed(ctx.db); member(ctx.db, 'emp', 'gestion');
  assert.equal((await call(ctx, 'equipe', 'emp', { action: 'invite', email: 'pote@test.fr', role: 'gestion' }, shop)).code, 403, 'employé qui invite pour le magasin');
  ctx.db.put('membres', 'm_emp', { shopId: 'seller', uid: 'emp', email: 'emp@test.fr', role: 'vendeur', statut: 'actif' });
  assert.notEqual((await call(ctx, 'equipe', 'emp', { action: 'role', id: 'm_emp', role: 'gestion' })).code, 200, 'employé qui change son propre rôle');
  assert.equal(ctx.db.get('membres', 'm_emp').role, 'vendeur');
  assert.equal((await call(ctx, 'equipe', 'buyer', { action: 'invite', email: 'pote@test.fr' })).code, 403, 'particulier');
  const inv = await call(ctx, 'equipe', 'seller', { action: 'invite', email: 'new@test.fr', role: 'expedition' }, {}, { email: 's@test.fr' });
  assert.equal(inv.code, 200);
  const id = inv.body.membre.id;
  assert.equal((await call(ctx, 'equipe', 'intrus', { action: 'accept', id }, {}, { email: 'x@test.fr' })).code, 404, 'mauvaise adresse');
  assert.equal((await call(ctx, 'equipe', 'intrus', { action: 'remove', id }, {}, { email: 'x@test.fr' })).code, 403, 'un tiers ne retire pas un membre');
  ctx.db.put('comptes', 'new', { email: 'new@test.fr', nom: 'Nouveau' });
  assert.equal((await call(ctx, 'equipe', 'new', { action: 'accept', id }, {}, { email: 'new@test.fr' })).code, 200);
  assert.equal(ctx.db.get('membres', id).statut, 'actif');
});

test('API Pro : clé inconnue refusée ; une clé ne voit que le stock et les commandes de son magasin', async () => {
  const ctx = install(); seed(ctx.db, 'payee');
  const key = 'rp_live_' + 'A'.repeat(32); const sha = (k) => crypto.createHash('sha256').update(k).digest('hex');
  ctx.db.put('comptes', 'autre', { email: 'o@test.fr', nom: 'Autre garage', type: 'garage', apiKeyHash: sha(key) });
  ctx.db.put('annonces', 'a2', { titre: 'Disque', prix: 50, qte: 1, status: 'active', sellerId: 'autre' });
  const pro = require('../api/pro');
  const get = async (route, k) => { const res = fakeRes(); await pro({ method: 'GET', headers: { authorization: 'Bearer ' + k }, query: { route }, body: {} }, res); return res; };
  assert.equal((await get('orders', 'rp_live_' + 'B'.repeat(32))).code, 401);
  assert.equal((await get('orders', 'nimportequoi')).code, 401);
  const o = await get('orders', key); assert.equal(o.code, 200); assert.equal(o.body.orders.length, 0, 'commande d’un autre vendeur invisible');
  const s = await get('stock', key); assert.deepEqual(s.body.items.map((x) => x.listing_id), ['a2']);
  ctx.db.put('comptes', 'autre', { email: 'o@test.fr', nom: 'Autre garage', type: 'garage', apiKeyHash: sha(key), statut: 'bloque' });
  assert.equal((await get('stock', key)).code, 403, 'compte suspendu');
});

test('messages et notifications : un tiers ne peut pas écrire au nom d’un autre', async () => {
  const ctx = install(); seed(ctx.db);
  ctx.db.put('messages', 'msg1', { from: 'buyer', to: 'seller', txt: 'Bonjour' });
  const r = await call(ctx, 'notify', 'intrus', { type: 'message', id: 'msg1' });
  assert.ok([400, 403].includes(r.code), String(r.code));
  assert.equal(ctx.mails.length, 0);
});
