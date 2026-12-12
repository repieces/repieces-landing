// AutoPrécision (MegaWS) : lecture d'une réponse au format du swagger, sans réseau.
const test = require('node:test');
const assert = require('node:assert/strict');
const AP = require('../lib/autoprecision');

function fakeSb() {
  const rows = new Map();
  return { rows, from: () => ({
    select: () => ({ eq: (_c, id) => ({ maybeSingle: async () => ({ data: rows.has(id) ? { data: rows.get(id) } : null }) }) }),
    upsert: async (r) => { rows.set(r.id, r.data); return { error: null }; },
  }) };
}
const ART = {
  id: 'a1', artNr: '0 986 494 024', brand: { name: 'BOSCH', mid: 30 },
  attrs: [{ name: 'Épaisseur', unit: 'mm', val: [{ txt: '17,5' }] }, { name: 'Poids', unit: 'kg', val: [{ txt: '1,85' }] }],
  oems: [{ brand: 'RENAULT', mft: true, refs: ['41 06 018 48R', '410608481R'] }, { brand: 'TRW', mft: false, refs: ['GDB1234'] }],
  vehicules: [{ manu: 'RENAULT', models: [{ model: 'CLIO IV', cars: [{ carId: 113456 }, { carId: 113457 }] }], types: [{ name: 'VP', models: [{ cars: [{ carId: 113458 }] }] }] }],
};

test('lecture poids, OEM constructeur et KType', () => {
  assert.equal(AP.readPoids(ART), 1.85);
  assert.equal(AP.readPoids({ attrs: [{ name: 'Poids', unit: 'g', val: [{ txt: '850' }] }] }), 0.85);
  assert.equal(AP.readPoids({ attrs: [{ name: 'Poids total autorisé', unit: 'kg', val: [{ txt: '1500' }] }] }), null);
  assert.deepEqual(AP.readOem(ART).map((x) => x.ref), ['41 06 018 48R', '410608481R']);
  assert.deepEqual(AP.readKtypes(ART), ['113456', '113457', '113458']);
});

test('choix de l’article : même référence et même marque, jamais deviné', () => {
  const autre = { ...ART, id: 'a2', brand: { name: 'TRW' } };
  assert.equal(AP.pick([autre, ART], '0986494024', 'Bosch').id, 'a1');
  assert.equal(AP.pick([autre, ART], '0986494024', ''), null);
  assert.equal(AP.pick([ART], '0986494025', 'Bosch'), null);
});

test('appel API : en-tête X-Auth-Token, catalogue complet, cache', async () => {
  process.env.AUTOPRECISION_API_URL = 'https://megaws.exemple/api/';
  process.env.AUTOPRECISION_API_KEY = 'jeton-test';
  const calls = [];
  const old = global.fetch;
  global.fetch = async (url, opt) => { calls.push({ url, opt }); return { ok: true, status: 200, json: async () => ({ arts: [ART] }) }; };
  try {
    const sb = fakeSb();
    const r = await AP.article(sb, '0 986 494 024', 'Bosch');
    assert.equal(r.poids, 1.85); assert.equal(r.source, 'autoprecision'); assert.equal(r.ktypes.length, 3);
    assert.equal(calls[0].url, 'https://megaws.exemple/api/searchCatalog/0%20986%20494%20024?withVehicles=true');
    assert.equal(calls[0].opt.headers['X-Auth-Token'], 'jeton-test');
    await AP.article(sb, '0986494024', 'BOSCH');
    assert.equal(calls.length, 1); // 2e appel servi par le cache
  } finally { global.fetch = old; delete process.env.AUTOPRECISION_API_URL; delete process.env.AUTOPRECISION_API_KEY; }
});

test('réponse /searchCatalog en tableau (format réel de l’API)', async () => {
  process.env.AUTOPRECISION_API_URL = 'https://megaws.exemple';
  process.env.AUTOPRECISION_API_KEY = 'jeton-test';
  const old = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => [ART] });
  try { const r = await AP.article(fakeSb(), '0986494024', 'Bosch'); assert.equal(r.poids, 1.85); }
  finally { global.fetch = old; delete process.env.AUTOPRECISION_API_URL; delete process.env.AUTOPRECISION_API_KEY; }
});

test('module éteint sans URL ni clé', async () => {
  assert.equal(await AP.article(fakeSb(), '0986494024', 'Bosch'), null);
});
