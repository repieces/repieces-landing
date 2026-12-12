const test = require('node:test');
const assert = require('node:assert');
const MB = require('../lib/multiboites');

test('étagère : numéros au feutre, homologations et EAN écartés, références fabricant gardées', () => {
  const r = MB.parse('```json\n' + JSON.stringify({ boites: [
    { marque: 'TRW', reference: 'GDB1732', designation: 'Plaquettes de frein', categorie: 'freinage', cadre: [40, 20, 46, 33] },
    { marque: '', reference: '1969', categorie: 'freinage' },
    { marque: 'Bosch', reference: '0 986 424 795', categorie: 'freinage', cadre: [50, 10, 40, 5] },
    { reference: '90R-02A1112/0888' }, { reference: '3322937740759' }, { reference: 'BP8919', categorie: 'inconnue', cadre: 'x' },
  ], illisibles: 7 }) + '\n```');
  assert.deepStrictEqual(r.boites.map((b) => b.reference), ['GDB1732', '0 986 424 795', 'BP8919']);
  assert.deepStrictEqual(r.boites[1].cadre, [40, 5, 50, 10]);
  assert.strictEqual(r.boites[2].categorie, '');
  assert.strictEqual(r.boites[2].cadre, null);
  assert.strictEqual(r.illisibles, 7);
});

test('étagère : réponse illisible → liste vide, pas d\'erreur', () => {
  assert.deepStrictEqual(MB.parse('désolé'), { boites: [], illisibles: 0, type: '' });
  assert.strictEqual(MB.parse('{"type_principal":"Filtre à huile","boites":[]}').type, 'Filtre à huile');
  assert.deepStrictEqual(MB.parse('Voici : {"boites":[{"reference":"LP1617","marque":"Delphi"}]} fin').boites.map((b) => b.reference), ['LP1617']);
});
