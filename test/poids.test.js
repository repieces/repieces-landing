const test = require('node:test');
const assert = require('node:assert');
const P = require('../lib/poids');
const S = require('../lib/stock');

test('lecture du poids saisi', () => {
  assert.strictEqual(P.parseKg('1,2'), 1.2);
  assert.strictEqual(P.parseKg('850 g'), 0.85);
  assert.strictEqual(P.parseKg('2 kg'), 2);
  assert.ok(Number.isNaN(P.parseKg('lourd')));
  assert.ok(Number.isNaN(P.parseKg('0')));
});

test('emballage ajouté aux estimations, pas au colis pesé', () => {
  assert.strictEqual(P.declareUn({ poids: 3, taille: 'M' }), 3.5);       // 3 × 1,15 = 3,45 → 3,5
  assert.strictEqual(P.declareUn({ poids: 0.2, taille: 'S' }), 0.3);     // + 100 g minimum
  assert.strictEqual(P.declareUn({ poids: 2.3, poidsSrc: 'pese', taille: 'M' }), 2.3);
});

test('la tranche confirmée borne le poids déclaré', () => {
  assert.strictEqual(P.declareUn({ poids: 0.95, taille: 'S', poidsOk: true }), 1);  // jamais au-dessus de 1 kg
  assert.strictEqual(P.declareUn({ poids: 0.4, taille: 'M', poidsOk: true }), 1);   // jamais sous 1 kg en tranche 1-5
});

test('colis d’une commande : poids total et tranche de port', () => {
  assert.deepStrictEqual(P.colis([{ a: { poids: 0.6, taille: 'S', poidsOk: true }, qte: 3 }]), { poids: 2.1, taille: 'M' });
  assert.deepStrictEqual(P.colis([{ a: { poids: 4, taille: 'M', poidsOk: true, poidsSrc: 'pese' }, qte: 1 }, { a: { poids: 3, taille: 'M', poidsSrc: 'pese' }, qte: 1 }]), { poids: 7, taille: 'L' });
  assert.strictEqual(P.colis([{ a: { poids: 8, taille: 'L', poidsSrc: 'pese' }, qte: 3 }]).poids, 24);
});

test('estimation d’après la désignation', () => {
  assert.strictEqual(P.estime('Pare-chocs avant Clio'), 'XL');
  assert.strictEqual(P.estime('Kit embrayage Valeo', 'transmission'), 7);
  assert.strictEqual(P.estime('Pièce', 'vitrage'), 'XL');
});

test('import : colonne poids lue et validée', () => {
  const ok = S.validate({ ref: '0986494', marque: 'Bosch', qty: 2, price: 30, poids: '1,4 kg' });
  assert.ok(ok.ok); assert.strictEqual(ok.item.poids, 1.4);
  const g = S.validate({ ref: '0986494', marque: 'Bosch', qty: 2, price: 30, poids: '850 g' });
  assert.strictEqual(g.item.poids, 0.85);
  assert.strictEqual(S.validate({ ref: '0986494', marque: 'Bosch', qty: 2, price: 30, poids: 'n/a' }).ok, false);
  assert.strictEqual(S.validate({ ref: '0986494', marque: 'Bosch', qty: 2, price: 30 }).item.poids, null);
});
