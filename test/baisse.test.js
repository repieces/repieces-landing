// Baisse automatique : −10 % tous les 15 jours par défaut, prix plancher obligatoire, jamais en dessous,
// suspendue = aucune baisse, tâche quotidienne sûre si elle tourne deux fois.
const test = require('node:test');
const assert = require('node:assert/strict');
const B = require('../lib/baisse');
const { install, fakeRes } = require('./fakes');

const cron = () => require('../api/cron/baisses');
const run = async () => { const r = fakeRes(); await cron()({ method: 'GET', headers: {}, query: {} }, r); return r; };

test('règle : préréglage −10 % / 15 jours, plancher obligatoire et inférieur au prix', () => {
  const r = B.regle(100, { plancher: 60 });
  assert.equal(r.pct, 10); assert.equal(r.jours, 15); assert.equal(r.plancher, 60); assert.equal(r.depart, 100);
  assert.match(B.regle(100, {}).erreur, /plancher obligatoire/i);
  assert.match(B.regle(100, { plancher: 120 }).erreur, /inférieur/);
  assert.equal(B.regle(100, { plancherPct: 70 }).plancher, 70);
});

test('palier : jamais sous le plancher, calendrier arrêté au plancher', () => {
  const r = B.regle(100, { plancher: 75 });
  assert.equal(B.prixEtape(r, 1), 90); assert.equal(B.prixEtape(r, 2), 81); assert.equal(B.prixEtape(r, 3), 75);
  assert.equal(B.prixEtape(r, 10), 75);
  const cal = B.calendrier(r, 100);
  assert.deepEqual(cal.map((x) => x.prix), [90, 81, 75]);
  assert.deepEqual(B.calendrier({ ...r, suspendu: true }, 100), [], 'suspendue : rien de prévu');
});

test('tâche quotidienne : baisse une fois même lancée deux fois, prévient l’acheteur qui suit la pièce une fois', async () => {
  const { db, mails } = install();
  const b = { ...B.regle(100, { plancher: 75 }), next: Date.now() - 1000 };
  db.put('comptes', 'seller', { email: 's@test.fr', nom: 'Garage' });
  db.put('comptes', 'fan', { email: 'f@test.fr', nom: 'Fan' });
  db.put('annonces', 'a1', { titre: 'Alternateur', prix: 100, qte: 1, status: 'active', sellerId: 'seller', baisse: b });
  db.put('annonces', 'a2', { titre: 'Démarreur', prix: 100, qte: 1, status: 'active', sellerId: 'seller', baisse: { ...b, suspendu: true } });
  db.put('alertes', 'al1', { userId: 'fan', aid: 'a1' });
  await Promise.all([run(), run()]);
  assert.equal(db.get('annonces', 'a1').prix, 90);
  assert.equal(db.get('annonces', 'a2').prix, 100, 'baisse suspendue : prix inchangé');
  assert.equal(mails.filter((m) => m.to === 'f@test.fr').length, 1);
  assert.equal(mails.filter((m) => m.to === 's@test.fr').length, 1, 'un seul résumé au vendeur');
  await run(); assert.equal(db.get('annonces', 'a1').prix, 90, 'pas de nouvelle baisse avant 15 jours');
});

test('tâche quotidienne : s’arrête au plancher', async () => {
  const { db } = install();
  db.put('annonces', 'a1', { titre: 'Turbo', prix: 81, qte: 1, status: 'active', sellerId: 'seller', baisse: { ...B.regle(100, { plancher: 75 }), etape: 2, next: Date.now() - 1 } });
  await run();
  const a = db.get('annonces', 'a1'); assert.equal(a.prix, 75); assert.equal(a.baisse.fini, true); assert.equal(a.baisse.next, null);
  await run(); assert.equal(db.get('annonces', 'a1').prix, 75);
});
