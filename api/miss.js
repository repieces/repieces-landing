// POST /api/miss { q, type:'ref'|'texte'|'plaque'|'funnel', veh? } — journal des recherches sans résultat
// et compteurs anonymes du parcours de dépôt (type 'funnel' : depot-commence, depot-publie, depot-abandon-<étape>).
// Anonyme : on ne garde ni l'utilisateur ni l'adresse IP, seulement la recherche, un compteur par jour et
// quelques véhicules associés. Une ligne par jour et par recherche dans la table vehicules (« miss:AAAAMMJJ:type:clé »).
// Alimente le registre des demandes non satisfaites (lib/registre). Lecture côté admin (/api/admin, actions 'misses' et 'registre').
const C = require('../lib/common');
const R = require('../lib/registre');

// Limite de fréquence par adresse, en mémoire seulement (l'adresse n'est jamais écrite en base) :
// au plus 30 recherches par minute, pour qu'un robot ne gonfle pas les compteurs.
const MAX_PAR_MINUTE = 30;
const vus = new Map();
function tropFrequent(req) {
  const ip = String((req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip'])) || '').split(',')[0].trim();
  if (!ip) return false;
  const slot = Math.floor(Date.now() / 60000); const k = ip + '|' + slot;
  const n = (vus.get(k) || 0) + 1; vus.set(k, n);
  if (vus.size > 5000) for (const key of vus.keys()) if (!key.endsWith('|' + slot)) vus.delete(key);
  return n > MAX_PAR_MINUTE;
}

module.exports = C.handler(async (req, res) => {
  const b = req.json || {};
  const type = ['ref', 'texte', 'plaque', 'funnel'].includes(b.type) ? b.type : 'texte';
  if (tropFrequent(req)) return res.status(200).json({ ok: true, skipped: true });
  const ok = await R.logMiss(C.admin(), type, b.q, b.veh);
  res.status(200).json({ ok: true, skipped: !ok });
});
