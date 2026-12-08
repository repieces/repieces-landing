// Identification d'un véhicule par sa plaque (RegCheck), partagée par /api/vehicule et l'assistant WhatsApp.
// Cache permanent en base (table vehicules, id plate:<PLAQUE>) : une plaque n'est payée qu'une fois.
const C = require('./common');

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


// Véhicule depuis le cache ou RegCheck. Renvoie { veh, cache } ou lève 404 si introuvable.
async function identify(sb, plate) {
  const p = norm(plate);
  if (!SIV.test(p) && !FNI.test(p)) throw C.httpErr(400, 'Plaque invalide (format AB-123-CD)');
  const cached = await getRow(sb, 'plate:' + p);
  if (cached) {
    if (cached.notFound) throw C.httpErr(404, 'Véhicule introuvable pour cette plaque');
    return { veh: cached.veh, cache: true };
  }
  return null;
}
async function fetchAndStore(sb, p) {
  const j = await lookup(p);
  if (!j) { await putRow(sb, 'plate:' + p, { notFound: true, at: Date.now() }); throw C.httpErr(404, 'Véhicule introuvable pour cette plaque'); }
  const veh = toVehicle(p, j);
  await putRow(sb, 'plate:' + p, { veh, raw: j, at: Date.now() });
  return { veh, cache: false };
}

module.exports = { SIV, FNI, norm, fmt, day, getRow, putRow, lookup, toVehicle, identify, fetchAndStore };
