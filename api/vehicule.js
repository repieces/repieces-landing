// POST /api/vehicule { plaque } → identification du véhicule par sa plaque (RegCheck / immatriculationapi.com).
// Cache permanent en base (table vehicules, accès serveur uniquement) : une plaque n'est payée qu'une fois.
// Limite : 5 recherches nouvelles / jour / IP sans compte, 30 avec compte, illimité admin.
// Variables : REGCHECK_USERNAME.
const C = require('../lib/common');
const { SIV, FNI, norm, day, getRow, putRow, identify, fetchAndStore } = require('../lib/plaque');

async function rateLimit(sb, req) {
  let who = null, limit = 5, admin = false;
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer ')) {
    try { const u = await C.requireUser(req, sb); const me = await C.getDoc(sb, 'comptes', u.id); admin = C.isAdminUser(u, me); who = 'u:' + u.id; limit = 30; } catch (_) { /* anonyme */ }
  }
  if (admin) return;
  if (!who) who = 'ip:' + String(req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || '?').split(',')[0].trim();
  const id = `rl:${day()}:${who}`;
  const cur = (await getRow(sb, id)) || { n: 0 };
  if (cur.n >= limit) throw C.httpErr(429, 'Trop de recherches par plaque aujourd’hui. Créez un compte ou réessayez demain.');
  await putRow(sb, id, { n: cur.n + 1 });
}

module.exports = C.handler(async (req, res) => {
  const p = norm(req.json && (req.json.plaque || req.json.plate));
  if (!SIV.test(p) && !FNI.test(p)) throw C.httpErr(400, 'Plaque invalide (format AB-123-CD)');
  const sb = C.admin();
  const hit = await identify(sb, p);
  if (hit) return res.status(200).json(hit);
  await rateLimit(sb, req);
  return res.status(200).json(await fetchAndStore(sb, p));
});
