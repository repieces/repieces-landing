// POST /api/miss { q, type:'ref'|'texte'|'plaque'|'funnel', veh? } — journal des recherches sans résultat
// et compteurs anonymes du parcours de dépôt (type 'funnel' : depot-commence, depot-publie, depot-abandon-<étape>).
// Anonyme : on ne garde ni l'utilisateur ni l'adresse IP, seulement la recherche, un compteur par jour et
// quelques véhicules associés. Une ligne par jour et par recherche dans la table vehicules (« miss:AAAAMMJJ:type:clé »).
// La lecture se fait côté admin (/api/admin, action 'misses').
const C = require('../lib/common');

const clean = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const keyOf = (type, q) => type === 'texte' || type === 'funnel'
  ? q.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60)
  : q.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);

module.exports = C.handler(async (req, res) => {
  const b = req.json || {};
  const type = ['ref', 'texte', 'plaque', 'funnel'].includes(b.type) ? b.type : 'texte';
  const q = clean(b.q, 80); const k = keyOf(type, q);
  if (k.length < 3) return res.status(200).json({ ok: true, skipped: true });
  const sb = C.admin();
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const id = `miss:${day}:${type}:${k.replace(/ /g, '_')}`;
  const { data } = await sb.from('vehicules').select('data').eq('id', id).maybeSingle();
  const d = (data && data.data) || { q, type, n: 0, first: Date.now(), veh: [] };
  d.n = Math.min((d.n || 0) + 1, 100000); d.last = Date.now(); d.q = q;
  const veh = clean(b.veh, 60); if (veh && !d.veh.includes(veh) && d.veh.length < 5) d.veh.push(veh);
  const { error } = await sb.from('vehicules').upsert({ id, data: d });
  if (error) console.error('miss', error.message);
  res.status(200).json({ ok: true });
});
