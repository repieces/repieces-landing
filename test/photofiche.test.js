// Relecture de la fiche quand une photo est ajoutée ou remplacée (lib/photofiche.js + action photo-fiche de api/ai.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const PF = require('../lib/photofiche');
const { install, fakeRes, jsonReq } = require('./fakes');

const EMB = { ref: 'QKT1234AF', marque: 'Quinton Hazell', titre: 'Kit d’embrayage 3 pièces avec butée hydraulique', cat: 'moteur',
  desc: 'Pièce neuve, jamais montée. Référence Quinton Hazell QKT1234AF.', ean: '5011638123456', etat: 'neuf-emballe', oem: ['16 876 838 80', '1611277480'] };
const lu = (o) => PF.parse(JSON.stringify({ vue: 'etiquette', marque: '', reference: '', autres_references: [], ean: '', designation: '', categorie: '', description: '', piece_vue: '', meme_piece: 'incertain', raison: '', ...o }));
const champ = (r, c) => r.changes.find((x) => x.champ === c);

test('parse : JSON entouré de texte ou de ```, valeurs hors liste ignorées', () => {
  const p = PF.parse('Voici :\n```json\n{"reference":" LS933 ","categorie":"jantes","meme_piece":"peut-être","ean":"12AB"}\n```');
  assert.equal(p.reference, 'LS933');
  assert.equal(p.categorie, '');
  assert.equal(p.meme, 'incertain');
  assert.equal(p.ean, '');
  assert.equal(PF.parse('pas de json'), null);
});

test('photo d’une autre pièce sans référence : la fiche suit la photo, référence retirée, alerte', () => {
  const r = PF.decide(EMB, lu({ vue: 'piece', designation: 'Kit d’accessoires d’embrayage', categorie: 'transmission', description: 'Kit de vis et clips.', piece_vue: 'kit accessoires', meme_piece: 'non' }));
  assert.equal(r.verdict, 'differente');
  assert.match(r.alerte, /ne semble pas correspondre/);
  assert.deepEqual(champ(r, 'ref'), { champ: 'ref', avant: 'QKT1234AF', apres: '' });
  assert.equal(champ(r, 'titre').apres, 'Kit d’accessoires d’embrayage');
  assert.equal(champ(r, 'cat').apres, 'transmission');
  assert.equal(champ(r, 'ean').apres, '');
  assert.match(champ(r, 'desc').apres, /Kit de vis et clips/);
  assert.doesNotMatch(champ(r, 'desc').apres, /QKT1234AF/);
});

test('autre référence lue : tout est remplacé (réf, marque, désignation, catégorie, EAN, description) + infos TecDoc', () => {
  const ap = { oem: ['999999999R'], ktypes: ['1', '2', '3'], poids: 0.4, fabricant: 'VALEO' };
  const r = PF.decide(EMB, lu({ marque: 'Valeo', reference: '804 567', ean: '3276428045671', designation: 'Kit d’accessoires embrayage', categorie: 'transmission', description: 'Sachet de fixation.', meme_piece: 'non' }), { ap });
  assert.equal(r.verdict, 'autre_ref');
  assert.equal(champ(r, 'ref').apres, '804 567');
  assert.equal(champ(r, 'marque').apres, 'Valeo');
  assert.equal(champ(r, 'titre').apres, 'Kit d’accessoires embrayage Valeo');
  assert.equal(champ(r, 'ean').apres, '3276428045671');
  assert.match(champ(r, 'desc').apres, /Référence Valeo 804 567\./);
  assert.deepEqual(r.tecdoc, { trouve: true, nbOem: 1, nbVehicules: 3, poids: 0.4 });
  assert.ok(!r.changes.some((c) => c.champ === 'prix'), 'le prix du vendeur n’est jamais touché ici');
});

test('autre référence inconnue de TecDoc : remplacée quand même, tecdoc.trouve = false', () => {
  const r = PF.decide(EMB, lu({ reference: 'XYZ-42', designation: 'Butée', meme_piece: 'non' }), { ap: null });
  assert.equal(r.verdict, 'autre_ref');
  assert.deepEqual(r.tecdoc, { trouve: false });
});

test('même pièce (même réf ou réf d’origine connue) : on ne complète que les champs vides', () => {
  const r1 = PF.decide(EMB, lu({ reference: 'QKT 1234 AF', designation: 'Autre nom', marque: 'QH' }));
  assert.equal(r1.verdict, 'meme');
  assert.equal(r1.changes.length, 0);
  const r2 = PF.decide({ ...EMB, ean: '', cat: '' }, lu({ reference: '1687683880', ean: '5011638999999', categorie: 'transmission' }));
  assert.equal(r2.verdict, 'meme');
  assert.deepEqual(r2.changes.map((c) => c.champ).sort(), ['cat', 'ean']);
});

test('référence d’une autre marque mais mêmes réf d’origine TecDoc : équivalent, fiche gardée', () => {
  const r = PF.decide(EMB, lu({ reference: '826728', marque: 'Valeo', meme_piece: 'oui' }), { ap: { oem: ['1687683880'], ktypes: [] } });
  assert.equal(r.verdict, 'equivalent');
  assert.equal(champ(r, 'ref'), undefined);
});

test('photo illisible ou fiche vide', () => {
  assert.equal(PF.decide(EMB, lu({ vue: 'autre' })).verdict, 'vide');
  assert.equal(PF.decide(EMB, null).verdict, 'vide');
  const r = PF.decide({ etat: 'occasion' }, lu({ reference: 'LS933', marque: 'Purflux', designation: 'Filtre à huile', categorie: 'filtration' }), { barcode: '3286061234567' });
  assert.equal(r.verdict, 'nouvelle');
  assert.equal(champ(r, 'ean').apres, '3286061234567');
  assert.match(champ(r, 'desc').apres, /^Pièce d’occasion\./);
});

test('code-barres non EAN lu par le navigateur = référence', () => {
  const r = PF.decide(EMB, lu({ designation: 'Disque' }), { barcode: 'GDB1891', ap: null });
  assert.equal(r.lu.reference, 'GDB1891');
  assert.equal(r.verdict, 'autre_ref');
});

test('API /api/ai action photo-fiche : IA + TecDoc sur la référence lue, réponse = verdict et changements', async (t) => {
  install();
  process.env.ANTHROPIC_API_KEY = 'k';
  const calls = [];
  const prev = global.fetch;
  global.fetch = async (url, opt) => {
    calls.push(String(url));
    if (/anthropic/.test(url)) {
      const body = JSON.parse(opt.body);
      assert.equal(body.messages[0].content[0].type, 'image');
      assert.match(body.messages[0].content[1].text, /QKT1234AF/);
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify({ vue: 'etiquette', marque: 'Valeo', reference: '804567', designation: 'Kit accessoires', categorie: 'transmission', meme_piece: 'non' }) }] }) };
    }
    return prev(url, opt);
  };
  t.after(() => { global.fetch = prev; delete process.env.ANTHROPIC_API_KEY; });
  const ai = require('../api/ai');
  const res = fakeRes();
  await ai(jsonReq({ action: 'photo-fiche', image: 'data:image/jpeg;base64,AAAA', fiche: EMB }), res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  assert.equal(res.body.verdict, 'autre_ref');
  assert.equal(res.body.changes.find((c) => c.champ === 'ref').apres, '804567');
});
