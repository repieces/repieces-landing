// AutoPrécision (données TecDoc) : poids de l'article, références d'origine (OEM), véhicules compatibles (KType).
//
// ⚠ Branchement provisoire : la documentation de l'API n'a pas encore été reçue. Tout ce qui dépend du format
//   exact (chemins, authentification, noms des champs) est réglable par variables d'environnement et la lecture
//   de la réponse est tolérante (elle cherche les champs TecDoc usuels à toute profondeur). À ajuster dès la doc.
//
// Variables Vercel (aucune ne doit apparaître dans le code ni dans le chat) :
//   AUTOPRECISION_API_URL     URL de base, ex. https://api.exemple.fr/v1   (absente = module désactivé)
//   AUTOPRECISION_API_KEY     clé ou jeton
//   AUTOPRECISION_USER / AUTOPRECISION_PASSWORD   si l'API demande identifiant + mot de passe (Basic)
//   AUTOPRECISION_AUTH        bearer (défaut) | basic | header:<Nom-En-Tete> | query:<nom_parametre>
//   AUTOPRECISION_ARTICLE_PATH  chemin de la recherche article, {ref} et {marque} remplacés
//                               (défaut : /articles?articleNumber={ref}&brand={marque})
//   AUTOPRECISION_DAILY_MAX   plafond d'appels par jour (défaut 2000) pour tenir le quota du contrat
//
// Cache dans la table `vehicules` : « ap:<MARQUE>:<REF> » 30 jours (1 jour si rien trouvé), compteur « apq:<AAAA-MM-JJ> ».
const { getRow, putRow } = require('./plaque');

const key = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const uniq = (a) => [...new Set(a.filter(Boolean).map(String))];
const enabled = () => !!process.env.AUTOPRECISION_API_URL;

function request(path) {
  const base = String(process.env.AUTOPRECISION_API_URL || '').replace(/\/$/, '');
  const mode = String(process.env.AUTOPRECISION_AUTH || 'bearer').trim();
  const k = String(process.env.AUTOPRECISION_API_KEY || '').trim();
  const headers = { Accept: 'application/json' };
  let url = base + path;
  if (mode === 'basic') headers.Authorization = 'Basic ' + Buffer.from(`${process.env.AUTOPRECISION_USER || ''}:${process.env.AUTOPRECISION_PASSWORD || k}`).toString('base64');
  else if (mode.startsWith('header:')) headers[mode.slice(7)] = k;
  else if (mode.startsWith('query:')) url += (url.includes('?') ? '&' : '?') + encodeURIComponent(mode.slice(6)) + '=' + encodeURIComponent(k);
  else if (k) headers.Authorization = 'Bearer ' + k;
  return { url, headers };
}

// Quota journalier : on s'arrête avant le plafond plutôt que de payer un dépassement.
async function takeQuota(sb) {
  const max = Number(process.env.AUTOPRECISION_DAILY_MAX) || 2000;
  const id = 'apq:' + new Date().toISOString().slice(0, 10);
  const row = (await getRow(sb, id)) || { n: 0 };
  if (row.n >= max) return false;
  await putRow(sb, id, { n: row.n + 1, at: Date.now() });
  return true;
}

const deep = (o, f, out = []) => { if (Array.isArray(o)) o.forEach((x) => deep(x, f, out)); else if (o && typeof o === 'object') { f(o, out); Object.values(o).forEach((x) => deep(x, f, out)); } return out; };

// Poids : critère TecDoc « Poids [kg] » / « Weight », ou champ weight / poids / grossWeight.
function readPoids(j) {
  const vals = deep(j, (o, out) => {
    const label = String(o.criteriaDescription || o.criteriaName || o.name || o.label || '').toLowerCase();
    const v = o.formattedValue != null ? o.formattedValue : o.rawValue != null ? o.rawValue : o.value;
    if (/poids|weight|gewicht/.test(label) && v != null) {
      const unit = /\[g\]|\(g\)|gramm/.test(label) ? 1000 : 1;
      const n = parseFloat(String(v).replace(',', '.')); if (n > 0) out.push(n / unit);
    }
    for (const f of ['weight', 'poids', 'grossWeight', 'netWeight', 'weightKg', 'poidsKg']) {
      if (typeof o[f] === 'number' && o[f] > 0) out.push(/g$/i.test(f) && !/kg$/i.test(f) && o[f] > 200 ? o[f] / 1000 : o[f]);
    }
  });
  const kg = vals.find((x) => x > 0 && x < 500);
  return kg ? Math.round(kg * 1000) / 1000 : null;
}
function readOem(j) {
  return deep(j, (o, out) => {
    const r = o.oemNumber || o.oeNumber || o.articleOemNo || o.oeNumberDisplay || (o.mfrName && o.articleNumber && o.isOE ? o.articleNumber : null);
    if (r) out.push({ ref: String(r), constructeur: o.mfrName || o.oemBrand || o.manufacturerName || o.brandName || '' });
  });
}
function readKtypes(j) {
  return uniq(deep(j, (o, out) => { const k = o.kType || o.ktype || o.ktypeId || o.linkageTargetId || o.carId || o.vehicleId; if (k && /^\d{3,7}$/.test(String(k))) out.push(String(k)); }));
}

// Article par référence + marque → { poids, oem, constructeurs, ktypes, source, fiable } ou null.
async function article(sb, ref, marque) {
  if (!enabled() || key(ref).length < 3) return null;
  const id = 'ap:' + key(marque) + ':' + key(ref);
  const cached = await getRow(sb, id);
  if (cached && Date.now() - (cached.at || 0) < (cached.vide ? 1 : 30) * 864e5) return cached.vide ? null : cached;
  if (!(await takeQuota(sb))) { console.error('autoprecision: quota du jour atteint'); return null; }
  const tpl = process.env.AUTOPRECISION_ARTICLE_PATH || '/articles?articleNumber={ref}&brand={marque}';
  const { url, headers } = request(tpl.replace('{ref}', encodeURIComponent(ref)).replace('{marque}', encodeURIComponent(marque || '')));
  let j = null;
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (!r.ok) { console.error('autoprecision', r.status, (await r.text()).slice(0, 300)); return null; }
    j = await r.json();
  } catch (e) { console.error('autoprecision', e.message); return null; }
  const list = readOem(j);
  const out = { poids: readPoids(j), oem: uniq(list.map((x) => x.ref)).slice(0, 60), constructeurs: list.slice(0, 60), ktypes: readKtypes(j).slice(0, 4000), source: 'autoprecision', fiable: true, ref, marque, at: Date.now() };
  const vide = !out.poids && !out.oem.length && !out.ktypes.length;
  await putRow(sb, id, vide ? { vide: true, at: Date.now() } : out);
  return vide ? null : out;
}

module.exports = { enabled, article, readPoids, readOem, readKtypes };
