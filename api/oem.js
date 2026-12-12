// POST /api/oem { action:'piece', ref, marque } → réfs d'origine (OEM) et véhicules compatibles (KType) d'une pièce.
//
// Source interchangeable, par ordre de fiabilité :
//   0. AutoPrécision  — AUTOPRECISION_API_URL (données TecDoc sous licence e-shop) : voir lib/autoprecision.js ; donne aussi le poids
//   1. Autodecision   — AUTODECISION_API_URL (+ AUTODECISION_API_KEY) : GET {url}/oem?ref=&marque= → { oem:[...], ktypes:[...] }
//   2. TecDoc (Apify) — APIFY_TOKEN : acteur « making-data-meaningful/tecdoc » (à valider sur un vrai compte)
//   3. Recherche IA   — ANTHROPIC_API_KEY : réfs OEM trouvées en ligne, marquées « à confirmer », jamais de KType
//
// Croisement : chaque réf OEM fiable mémorise les KType qu'elle couvre (ligne « oemk:<réf> » de la table vehicules).
// Une pièce dont une réf OEM est déjà connue pour un véhicule hérite de ce véhicule : c'est le croisement Partslink.
// Cache par pièce (« oemp:<marque>:<réf> ») : 30 jours, 1 jour si rien trouvé. Réservé aux utilisateurs connectés.
const C = require('../lib/common');
const { getRow, putRow } = require('../lib/plaque');
const AP = require('../lib/autoprecision');

const key = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const uniq = (a) => [...new Set(a.filter(Boolean))];

async function fromAutodecision(ref, marque) {
  const url = process.env.AUTODECISION_API_URL; if (!url) return null;
  const u = url.replace(/\/$/, '') + '/oem?' + new URLSearchParams({ ref, marque: marque || '' });
  const r = await fetch(u, { headers: { Accept: 'application/json', ...(process.env.AUTODECISION_API_KEY ? { Authorization: 'Bearer ' + process.env.AUTODECISION_API_KEY } : {}) } });
  if (!r.ok) { console.error('oem autodecision', r.status); return null; }
  const j = await r.json().catch(() => null); if (!j) return null;
  return { oem: uniq((j.oem || []).map((x) => typeof x === 'string' ? x : x.ref)), constructeurs: j.constructeurs || [], ktypes: uniq((j.ktypes || []).map(String)), source: 'autodecision', fiable: true };
}

// Acteur Apify TecDoc : noms de paramètres repris de sa documentation publique, à confirmer au premier essai réel.
async function apify(input) {
  const t = process.env.APIFY_TOKEN; if (!t) return null;
  const r = await fetch('https://api.apify.com/v2/acts/making-data-meaningful~tecdoc/run-sync-get-dataset-items?token=' + encodeURIComponent(t), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ langId: 6, countryFilterId: 62, typeId: 1, ...input }) });
  if (!r.ok) { console.error('oem apify', r.status, (await r.text()).slice(0, 300)); return null; }
  return r.json().catch(() => null);
}
const deep = (o, f, out = []) => { if (Array.isArray(o)) o.forEach((x) => deep(x, f, out)); else if (o && typeof o === 'object') { f(o, out); Object.values(o).forEach((x) => deep(x, f, out)); } return out; };
async function fromTecdoc(ref, marque) {
  if (!process.env.APIFY_TOKEN) return null;
  const det = await apify({ selectPageType: 'get-complet-details-for-article-number', articleNo: ref });
  if (!det) return null;
  const all = deep(det, (o, out) => { if (o.oemNumber || o.oeNumber || o.articleOemNo) out.push({ ref: o.oemNumber || o.oeNumber || o.articleOemNo, constructeur: o.oemBrand || o.manufacturerName || o.brandName || '' }); });
  const brandOk = (o) => !marque || !o.supplierName || key(o.supplierName).includes(key(marque)) || key(marque).includes(key(o.supplierName));
  const art = deep(det, (o, out) => { if (o.articleId && brandOk(o)) out.push(o); })[0];
  let ktypes = [];
  const cars = await apify({ selectPageType: 'get-compatible-cars-list-by-article-number', articleNo: ref, ...(art && art.supplierId ? { supplierId: art.supplierId } : {}) });
  if (cars) ktypes = deep(cars, (o, out) => { const k = o.vehicleId || o.carId || o.linkageTargetId || o.kType; if (k) out.push(String(k)); });
  if (!all.length && !ktypes.length) return null;
  const oem = uniq(all.map((x) => x.ref));
  return { oem, constructeurs: all, ktypes: uniq(ktypes), source: 'tecdoc', fiable: true };
}

async function fromIa(ref, marque) {
  const apiKey = process.env.ANTHROPIC_API_KEY; if (!apiKey) return null;
  const prompt = `Pièce automobile du marché de la rechange : marque « ${marque || '?'} », référence « ${ref} ».
Cherche sur le web les références d'origine constructeur (OEM / OE) auxquelles cette pièce correspond (catalogues fabricant, sites de pièces qui listent les « références OE », tables de correspondance).
Réponds uniquement en JSON : {"oem":[{"ref":"...","constructeur":"..."}],"sources":["url"]}. N'invente rien : liste vide si tu ne trouves pas de source.`;
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: process.env.AI_MODEL || 'claude-sonnet-5-5', max_tokens: 1200, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }], messages: [{ role: 'user', content: prompt }] }) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) { console.error('oem ia', r.status, j && j.error); return null; }
  const txt = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const m = txt.match(/\{[\s\S]*\}/); if (!m) return null;
  let o; try { o = JSON.parse(m[0]); } catch (_) { return null; }
  const list = (o.oem || []).filter((x) => x && x.ref).slice(0, 12);
  if (!list.length) return null;
  return { oem: uniq(list.map((x) => x.ref)), constructeurs: list, ktypes: [], sources: (o.sources || []).slice(0, 4), source: 'ia', fiable: false };
}

// sansIa : pas de recherche web par l'IA quand le catalogue ne trouve rien (lecture de plusieurs boîtes d'une photo : trop d'appels) ; ce « rien trouvé » n'est pas mis en cache.
async function piece(sb, ref, marque, sansIa) {
  const k = 'oemp:' + key(marque) + ':' + key(ref);
  const cached = await getRow(sb, k);
  // Résultat trouvé : 30 jours. Rien trouvé (ou source en panne) : 1 jour seulement, pour réessayer vite.
  // Les « rien trouvé » d'avant le branchement réel d'AutoPrécision (12/12/2026) sont ignorés.
  const vieuxVide = cached && cached.source === 'aucune' && (cached.at || 0) < Date.parse('2026-12-12T08:30:00Z');
  // Résultats AutoPrécision d'avant les photos catalogue (pas de champ img) : relus une fois.
  const sansPhoto = cached && cached.source === 'autoprecision' && (cached.img === undefined || (cached.img === '' && cached.imgSig !== AP.imgSig()));
  if (cached && !vieuxVide && !sansPhoto && Date.now() - (cached.at || 0) < (cached.source === 'aucune' ? 1 : 30) * 864e5) return cached;
  let res = null;
  const fromAutoprecision = (r, m) => AP.article(sb, r, m);
  for (const f of [fromAutoprecision, fromAutodecision, fromTecdoc, ...(sansIa ? [] : [fromIa])]) { try { res = await f(ref, marque); } catch (e) { console.error('oem', f.name, e.message); } if (res) break; }
  if (!res && sansIa) return { oem: [], ktypes: [], source: 'aucune', fiable: false, ref, marque };
  res = res || { oem: [], ktypes: [], source: 'aucune', fiable: false };
  // Croisement OEM ↔ véhicules : on apprend des sources fiables et on enrichit avec ce qui est déjà connu.
  const learned = [];
  for (const o of res.oem.slice(0, 15)) {
    const id = 'oemk:' + key(o); const row = (await getRow(sb, id)) || { ktypes: [] };
    if (row.ktypes.length) learned.push(...row.ktypes);
    if (res.fiable && res.ktypes.length) await putRow(sb, id, { ktypes: uniq([...row.ktypes, ...res.ktypes]).slice(0, 4000), at: Date.now() });
  }
  const out = { ...res, ktypes: uniq([...res.ktypes, ...(res.fiable ? learned : [])]), croises: res.fiable ? uniq(learned).filter((x) => !res.ktypes.includes(x)).length : 0, ref, marque, at: Date.now() };
  await putRow(sb, k, out);
  return out;
}

module.exports = C.handler(async (req, res) => {
  const b = req.json || {};
  const sb = C.admin();
  await C.requireUser(req, sb);
  if (b.action === 'ap-test') { // diagnostic AutoPrécision (compte connecté, compte dans le quota du jour, jeton jamais renvoyé)
    if (!(await AP.takeQuota(sb))) throw C.httpErr(429, 'Quota AutoPrécision du jour atteint');
    return res.status(200).json(await AP.diag(String(b.ref || '').trim().slice(0, 40), String(b.marque || '').trim().slice(0, 40)));
  }
  if (b.action === 'piece') {
    const ref = String(b.ref || '').trim().slice(0, 40); if (key(ref).length < 4) throw C.httpErr(400, 'Référence trop courte');
    return res.status(200).json(await piece(sb, ref, String(b.marque || '').trim().slice(0, 40), !!b.sansIa));
  }
  throw C.httpErr(400, 'Action inconnue');
});
