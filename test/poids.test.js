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

test('prix du port : palier de poids + marge Repieces', () => {
  const C = require('../lib/common');
  const cfg = { ...C.CFG_DEFAULT, labelMargin: 0.5 };
  assert.strictEqual(C.shipPrice(cfg, 0.4, 'relay'), 4.27);   // ≤ 0,5 kg : 3,77 + 0,50
  assert.strictEqual(C.shipPrice(cfg, 7.3, 'relay'), 12.93);  // ≤ 10 kg : 12,43 + 0,50
  assert.strictEqual(C.shipPrice(cfg, 7.3, 'dom'), 22.34);
  assert.strictEqual(C.shipPrice(cfg, 7.3, 'retrait'), 0);
  assert.strictEqual(C.shipPrice(cfg, 25, 'relay'), 0);       // au-delà de 20 kg : pas d'envoi
  assert.strictEqual(C.portCout(cfg, 7.3, 'relay'), 12.43);
  const g = { ...cfg, portGrille: [{ max: 1, relay: 3.2, dom: 5 }, { max: 20, relay: 9, dom: 12 }] };
  assert.strictEqual(C.shipPrice(g, 1, 'relay'), 3.7);
  assert.strictEqual(C.shipPrice(g, 1.1, 'relay'), 9.5);
});

test('port : bornes des paliers, marge par défaut 1 €, grille admin dans le désordre, marge négative ignorée', () => {
  const C = require('../lib/common');
  const cfg = C.CFG_DEFAULT;
  assert.strictEqual(cfg.labelMargin, 1);
  assert.strictEqual(C.shipPrice(cfg, 0.5, 'relay'), 4.77);   // pile 0,5 kg : premier palier
  assert.strictEqual(C.shipPrice(cfg, 0.6, 'relay'), 5.21);   // juste au-dessus : palier ≤ 1 kg (4,21 + 1)
  assert.strictEqual(C.shipPrice(cfg, 20, 'dom'), 34.17);     // 20 kg : dernier palier
  assert.strictEqual(C.portCout(cfg, 20.1, 'dom'), null);     // au-delà : pas d'envoi
  const desordre = { ...cfg, labelMargin: -3, portGrille: [{ max: 20, relay: 9, dom: 12 }, { max: 1, relay: 3, dom: 5 }] };
  assert.strictEqual(C.shipPrice(desordre, 0.8, 'relay'), 3, 'grille triée, marge négative = 0');
});

test('colis de plusieurs pièces : poids additionnés (emballage compris), plus de 20 kg = tranche XL', () => {
  const lourd = { poids: 6, poidsSrc: 'pese' };
  assert.deepStrictEqual(P.colis([{ a: lourd, qte: 3 }]), { poids: 18, taille: 'L' });
  assert.strictEqual(P.colis([{ a: lourd, qte: 4 }]).taille, 'XL');
});
