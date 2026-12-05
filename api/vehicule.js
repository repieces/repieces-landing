// POST /api/vehicule { plaque } → identification du véhicule par sa plaque (RegCheck / immatriculationapi.com).
// Cache permanent en base (table vehicules, accès serveur uniquement) : une plaque n'est payée qu'une fois.
// Limite : 5 recherches nouvelles / jour / IP sans compte, 30 avec compte, illimité admin.
// Variables : REGCHECK_USERNAME.
const C = require('../lib/common');

const SIV = /^[A-Z]{2}\d{3}[A-Z]{2}$/;
const FNI = /^\d{1,4}[A-Z]{1,3}\d{2,3}$/;
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const fmt = (p) => (SIV.test(p) ? `${p.slice(0, 2)}-${p.slice(2, 5)}-${p.slice(5)}` : p);
const day = () => new Date().toISOString().slice(0, 10);
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const txt = (v) => (v && typeof v === 'object' ? v.CurrentTextValue || v.Value || '' : v || '');
const cap = (s) => String(s || '').toLowerCase().replace(/(^|[\s-])\S/g, (m) => m.toUpperCase());

async function getRow(sb, id) { const { data } = await sb.from('vehicules').select('data').eq('id', id).maybeSingle(); return data ? data.data : null; }
async function putRow(sb, id, data) { const { error } = await sb.from('vehicules').upsert({ id, data }); if (error) throw C.httpErr(500, error.message); }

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

function toVehicle(p, j) {
  const x = j.ExtendedData || {};
  const vin = String(x.numSerieMoteur || j.VIN || '');
  const ktype = x.KtypeId ? String(x.KtypeId) : '';
  return {
    key: ktype ? 'k' + ktype : 'p' + p, plate: fmt(p), real: true,
    marque: cap(txt(j.MakeDescription) || txt(j.CarMake) || x.marque || ''),
    modele: txt(j.ModelDescription) || txt(j.CarModel) || x.libelleModele || '',
    motor: x.libVersion || [x.EngineCC ? (Math.round(Number(x.EngineCC) / 100) / 10).toFixed(1) : '', x.puissanceDyn ? x.puissanceDyn + ' ch' : ''].filter(Boolean).join(' '),
    annee: Number(j.RegistrationYear) || (x.datePremiereMiseCirculation ? Number(String(x.datePremiereMiseCirculation).slice(-4)) : null),
    energie: cap(txt(j.FuelType) || x.energieNGC || ''),
    vin: vin ? vin.slice(0, 10) + '•••••••' : '', ktype, cnit: x.CNIT || '', image: j.ImageUrl || '',
    parts: {},
  };
}

async function lookup(p) {
  const user = process.env.REGCHECK_USERNAME;
  if (!user) throw C.httpErr(503, 'Recherche par plaque non configurée');
  const url = `https://www.regcheck.org.uk/api/reg.asmx/CheckFrance?RegistrationNumber=${encodeURIComponent(p)}&username=${encodeURIComponent(user)}`;
  const r = await fetch(url, { headers: { Accept: 'text/xml' } });
  const t = await r.text();
  if (!r.ok) {
    if (/out of credit|credit/i.test(t)) throw C.httpErr(503, 'Recherche par plaque momentanément indisponible (crédits épuisés)');
    if (/not found|no record|invalid/i.test(t)) return null;
    throw C.httpErr(502, 'Service plaque indisponible (' + r.status + ')');
  }
  const m = t.match(/<vehicleJson>([\s\S]*?)<\/vehicleJson>/i);
  if (!m || !m[1].trim()) return null;
  return JSON.parse(decode(m[1]));
}

module.exports = C.handler(async (req, res) => {
  const p = norm(req.json && (req.json.plaque || req.json.plate));
  if (!SIV.test(p) && !FNI.test(p)) throw C.httpErr(400, 'Plaque invalide (format AB-123-CD)');
  const sb = C.admin();
  const cached = await getRow(sb, 'plate:' + p);
  if (cached) {
    if (cached.notFound) throw C.httpErr(404, 'Véhicule introuvable pour cette plaque');
    return res.status(200).json({ veh: cached.veh, cache: true });
  }
  await rateLimit(sb, req);
  const j = await lookup(p);
  if (!j) { await putRow(sb, 'plate:' + p, { notFound: true, at: Date.now() }); throw C.httpErr(404, 'Véhicule introuvable pour cette plaque'); }
  const veh = toVehicle(p, j);
  await putRow(sb, 'plate:' + p, { veh, raw: j, at: Date.now() });
  return res.status(200).json({ veh, cache: false });
});
