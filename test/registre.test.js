// Tests du registre des demandes non satisfaites (lib/registre.js) : on teste le comportement visible
// (niveau de rapprochement, besoins construits, statuts, indicateurs), sans base de données.
// Lancer : npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../lib/registre');

const NOW = Date.UTC(2026, 11, 12, 6, 0, 0);
const DAY = 864e5;
const jour = (t) => new Date(t).toISOString().slice(0, 10).replace(/-/g, '');
const ann = (o) => ({ id: 'a1', sellerId: 's1', status: 'active', qte: 1, titre: 'Plaquettes avant TRW', refs: [], compat: [], ...o });

test('rapprochement : même référence = confirmé, malgré espaces, tirets, O/0 et marque devant', () => {
  const a = ann({ refs: ['TRW GDB1956', '5Q0 698 151'] });
  assert.equal(R.match({ ref: 'gdb-1956' }, a), 'confirme');
  assert.equal(R.match({ ref: '5QO698151' }, a), 'confirme');
  assert.equal(R.match({ label: 'Plaquettes réf GDB1956 svp' }, a), 'confirme');
});

test('rapprochement : Eurocode du vitrage compte comme référence', () => {
  assert.equal(R.match({ ref: '2453AGNMV' }, ann({ titre: 'Pare-brise', eurocode: '2453AGNMV' })), 'confirme');
});

test('rapprochement : KType dans les données de correspondance = confirmé', () => {
  const a = ann({ pk: 'plaq-av', ktypes: ['12345'] });
  assert.equal(R.match({ ktype: '12345', pk: 'plaq-av', label: 'Plaquettes avant' }, a), 'confirme');
});

test('rapprochement : véhicule déclaré par le vendeur seulement = à vérifier, vérifié = confirmé', () => {
  const a = ann({ compat: ['clio4'], pk: 'plaq-av' });
  assert.equal(R.match({ vk: 'clio4', pk: 'plaq-av' }, a), 'a_verifier');
  assert.equal(R.match({ vk: 'clio4', pk: 'plaq-av' }, { ...a, verifie: true }), 'confirme');
});

test('rapprochement : désignation seule = à vérifier, jamais confirmé', () => {
  assert.equal(R.match({ label: 'plaquettes TRW' }, ann()), 'a_verifier');
  assert.equal(R.match({ label: 'disque de frein' }, ann()), 'aucun');
});

test('rapprochement : « pas pour … » ce véhicule = aucun, même avec la bonne référence', () => {
  const a = ann({ refs: ['GDB1956'], exclu: { key: 'clio4', label: 'Clio 4' } });
  assert.equal(R.match({ ref: 'GDB1956', vk: 'clio4' }, a), 'aucun');
  assert.equal(R.match({ ref: 'GDB1956', vk: 'golf7' }, a), 'confirme');
  const k = ann({ refs: ['GDB1956'], exclu: { ktype: '999' } });
  assert.equal(R.match({ ref: 'GDB1956', ktype: '999' }, k), 'aucun');
});

test('rapprochement : vendeur = demandeur, ou pièce interdite = aucun', () => {
  assert.equal(R.match({ ref: 'GDB1956', userId: 's1' }, ann({ refs: ['GDB1956'] })), 'aucun');
  assert.equal(R.match({ label: 'airbag volant' }, ann({ titre: 'Airbag volant Clio' })), 'aucun');
});

test('clé canonique : référence, sinon véhicule + pièce, sinon désignation', () => {
  assert.equal(R.keyOf({ ref: 'gdb 1956' }), 'ref:GDB1956');
  assert.equal(R.keyOf({ label: 'Plaquettes', vk: 'clio4', pk: 'plaq-av' }), 'veh:clio4:plaq-av');
  assert.equal(R.keyOf({ label: 'Rétroviseur gauche électrique' }), R.keyOf({ label: 'retroviseur electrique gauche' }));
});

test('registre : 3 recherches anonymes minimum, un seul signal nominatif suffit', () => {
  const misses = [
    { id: `miss:${jour(NOW)}:ref:XYZ12345`, data: { q: 'XYZ12345', n: 2, last: NOW } },
    { id: `miss:${jour(NOW)}:ref:ABC98765`, data: { q: 'ABC98765', n: 3, last: NOW } },
  ];
  const demandes = [{ id: 'd1', userId: 'u1', status: 'ouverte', label: 'Rétroviseur électrique', createdAt: NOW - DAY }];
  const list = R.build({ misses, demandes, alertes: [], annonces: [], now: NOW });
  const keys = list.map((n) => n.key);
  assert.ok(!keys.includes('ref:XYZ12345'));
  assert.ok(keys.includes('ref:ABC98765'));
  assert.ok(keys.some((k) => k.startsWith('txt:')));
});

test('registre : aucune donnée personnelle dans un besoin', () => {
  const demandes = [{ id: 'd1', userId: 'u-secret', nom: 'Jean Secret', plaque: 'AB-123-CD', status: 'ouverte', label: 'Rétroviseur électrique', createdAt: NOW }];
  const json = JSON.stringify(R.build({ misses: [], demandes, alertes: [], annonces: [], now: NOW }));
  assert.ok(!json.includes('u-secret') && !json.includes('Jean') && !json.includes('AB-123-CD'));
});

test('registre : signaux regroupés, personnes comptées une fois', () => {
  const demandes = [
    { id: 'd1', userId: 'u1', status: 'ouverte', label: 'Plaquettes', vk: 'clio4', pk: 'plaq-av', createdAt: NOW },
    { id: 'd2', userId: 'u2', status: 'ouverte', label: 'Plaquettes avant', vk: 'clio4', pk: 'plaq-av', createdAt: NOW }];
  const alertes = [{ id: 'al1', userId: 'u1', vk: 'clio4', pk: 'plaq-av', label: 'Plaquettes', createdAt: NOW }];
  const [n] = R.build({ misses: [], demandes, alertes, annonces: [], now: NOW });
  assert.equal(n.key, 'veh:clio4:plaq-av');
  assert.equal(n.src.demande, 2); assert.equal(n.src.alerte, 1); assert.equal(n.personnes, 2);
  assert.equal(n.statut, 'ouvert');
});

test('registre : offre disponible quand une annonce en ligne correspond, pas si elle est vendue', () => {
  const demandes = [{ id: 'd1', userId: 'u1', status: 'ouverte', label: 'Plaquettes GDB1956', createdAt: NOW }];
  const a = ann({ refs: ['GDB1956'] });
  assert.equal(R.build({ demandes, annonces: [a], now: NOW })[0].statut, 'offre_dispo');
  assert.equal(R.build({ demandes, annonces: [{ ...a, status: 'vendue' }], now: NOW })[0].statut, 'ouvert');
  assert.equal(R.build({ demandes, annonces: [{ ...a, qte: 0 }], now: NOW })[0].statut, 'ouvert');
});

test('registre : demande de plus de 90 jours ignorée, prolongée = comptée', () => {
  const vieille = { id: 'd1', userId: 'u1', status: 'ouverte', label: 'Rétroviseur électrique', createdAt: NOW - 91 * DAY };
  assert.equal(R.build({ demandes: [vieille], now: NOW }).length, 0);
  assert.equal(R.build({ demandes: [{ ...vieille, prolongeAt: NOW - 5 * DAY }], now: NOW }).length, 1);
});

test('registre : écarté reste écarté, pièce interdite écartée d’office, besoin disparu = expiré', () => {
  const demandes = [{ id: 'd1', userId: 'u1', status: 'ouverte', label: 'Rétroviseur électrique', createdAt: NOW },
    { id: 'd2', userId: 'u2', status: 'ouverte', label: 'Airbag passager', createdAt: NOW }];
  const k = R.keyOf(demandes[0]);
  const anciens = { [k]: { statut: 'ecarte', ecarte: { raison: 'test' } }, 'ref:OLD12345': { key: 'ref:OLD12345', statut: 'ouvert', label: 'vieux' } };
  const list = R.build({ demandes, anciens, now: NOW });
  const by = Object.fromEntries(list.map((n) => [n.key, n]));
  assert.equal(by[k].statut, 'ecarte');
  assert.equal(by[R.keyOf(demandes[1])].statut, 'ecarte');
  assert.equal(by['ref:OLD12345'].statut, 'expire');
});

test('registre : recherches de test et du bot WhatsApp', () => {
  const misses = [
    { id: `miss:${jour(NOW)}:texte:test_repieces`, data: { q: 'TEST REPIECES', n: 50 } },
    { id: `miss:${jour(NOW)}:wa:demarreur_kangoo`, data: { q: 'démarreur kangoo', n: 3, last: NOW } }];
  const list = R.build({ misses, now: NOW });
  assert.equal(list.length, 1); assert.equal(list[0].src.wa, 3);
});

test('vue pro : aucun champ interne ni personnel', () => {
  const v = R.vuePro({ key: 'k', label: 'x', offres: [{ aid: 'a' }], ecarte: { par: 'admin' }, src: {} });
  assert.deepEqual(Object.keys(v).sort(), ['cat', 'key', 'label', 'last', 'personnes', 'pk', 'refs', 'signaux', 'statut', 'veh', 'vk']);
});

test('indicateurs : taux de satisfaction et délai médian', () => {
  const d = [
    { createdAt: NOW - 10 * DAY, status: 'close', closeRaison: 'repieces', closedAt: NOW - 8 * DAY },
    { createdAt: NOW - 9 * DAY, status: 'close', closeRaison: 'repieces', closedAt: NOW - 5 * DAY },
    { createdAt: NOW - 9 * DAY, status: 'close', closeRaison: 'ailleurs', closedAt: NOW - 1 * DAY },
    { createdAt: NOW - 2 * DAY, status: 'ouverte' }];
  const s = R.stats(d, NOW - 30 * DAY, NOW);
  assert.equal(s.creees, 4); assert.equal(s.satisfaites, 2); assert.equal(s.taux, 0.5); assert.equal(s.delaiMedianJours, 3);
});

test('satisfaction : la commande payée clôture la demande correspondante de l’acheteur', async () => {
  const writes = [];
  const sb = fakeSb({ annonces: [{ id: 'a1', data: ann({ refs: ['GDB1956'] }) }],
    demandes: [{ id: 'd1', data: { userId: 'u1', status: 'ouverte', label: 'Plaquettes GDB1956' } }, { id: 'd2', data: { userId: 'u1', status: 'ouverte', label: 'Rétroviseur électrique' } }] }, writes);
  const n = await R.onOrderPaid(sb, { id: 'c1', buyerId: 'u1', items: [{ aid: 'a1' }] });
  assert.equal(n, 1);
  assert.equal(writes.length, 1); assert.equal(writes[0].id, 'd1');
  assert.equal(writes[0].data.closeRaison, 'repieces'); assert.equal(writes[0].data.satisfaitePar.orderId, 'c1');
});

// Faux client Supabase minimal pour onOrderPaid (select/in/eq/limit/update).
function fakeSb(tables, writes) {
  return { from(t) {
    const rows = tables[t] || []; let filt = rows; let upd = null;
    const q = {
      select() { return q; }, limit() { return q; },
      in(col, ids) { filt = filt.filter((r) => ids.includes(r.id)); return q; },
      eq(col, v) { if (upd) { if (col === 'id') upd.id = v; return q; } const k = col.replace('data->>', ''); filt = filt.filter((r) => String(r.data[k]) === String(v)); return q; },
      update(v) { upd = { data: v.data }; writes.push(upd); return q; },
      then(res) { res({ data: filt, error: null }); },
    };
    return q;
  } };
}

test('registre : fusion admin, les signaux du besoin fusionné passent au besoin cible', () => {
  const demandes = [
    { id: 'd1', userId: 'u1', status: 'ouverte', label: 'Rétroviseur électrique', createdAt: NOW },
    { id: 'd2', userId: 'u2', status: 'ouverte', label: 'Rétro électrique', createdAt: NOW }];
  const k1 = R.keyOf(demandes[0]), k2 = R.keyOf(demandes[1]);
  const list = R.build({ demandes, anciens: { [k2]: { statut: 'ecarte', fusionneDans: k1 } }, now: NOW });
  const by = Object.fromEntries(list.map((n) => [n.key, n]));
  assert.equal(by[k1].src.demande, 2); assert.equal(by[k1].personnes, 2);
  assert.equal(by[k2].statut, 'ecarte'); assert.equal(by[k2].fusionneDans, k1);
});
