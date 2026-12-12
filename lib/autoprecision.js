// AutoPrécision — API « MegaWS » d'Albalogic (données TecDoc, swagger v2.3.0 reçu le 12/12/2026).
// Sert à : poids de l'article (attribut TecDoc « Poids »), références d'origine (OEM), véhicules compatibles.
//
// Appel utilisé : GET {AUTOPRECISION_API_URL}/searchCatalog/{référence}?withVehicles=true
//   en-têtes X-Auth-Token (clé), X-Lang: fr, X-Country: fr → { arts: [ArticleDto] }
//   ArticleDto : artNr, brand.name, attrs[{name, unit, val[{txt}]}], oems[{brand, mft, refs[]}],
//                vehicules[{models[{cars[{carId}]}], types[{models[{cars[{carId}]}]}]}]
//   carId TecDoc = KType (même numéro que le KtypeId renvoyé par RegCheck pour une plaque).
//   AUTOPRECISION_CATALOG=token → /search/{réf} (liste de produits limitée du contrat) au lieu du catalogue complet.
//
// Variables Vercel (jamais dans le code ni dans le chat) :
//   AUTOPRECISION_API_URL     URL de base de l'API MegaWS fournie par AutoPrécision (absente = module éteint)
//   AUTOPRECISION_API_KEY     jeton envoyé dans l'en-tête X-Auth-Token
//   AUTOPRECISION_DAILY_MAX   plafond d'appels par jour (défaut 2000) pour tenir le quota du contrat
//   AUTOPRECISION_CATALOG     facultatif : « token » pour chercher seulement dans la liste du contrat
//
// Photo catalogue : ArticleDto.docs = [{ taille: chemin }] ; sinon GET /artpic/{ArtId} → [{ id, docs: { taille: chemin } }].
//   Le chemin est relatif au CDN d'AutoPrécision (adresse non documentée dans le swagger) : AUTOPRECISION_IMG_BASE si posée,
//   sinon on essaie l'hôte de l'API. L'image est copiée une fois dans le stockage Supabase (photos/catalogue/…), puis servie de là.
//   AUTOPRECISION_IMG_BASE     facultatif : adresse du CDN des images, si l'hôte de l'API ne les sert pas
// Cache dans la table `vehicules` : « ap3:<MARQUE>:<REF> » 30 jours (1 jour si rien trouvé), compteur « apq:<AAAA-MM-JJ> ».
const { getRow, putRow } = require('./plaque');

const key = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const uniq = (a) => [...new Set(a.filter(Boolean).map(String))];
const enabled = () => !!(process.env.AUTOPRECISION_API_URL && process.env.AUTOPRECISION_API_KEY);

const apiBase = () => String(process.env.AUTOPRECISION_API_URL || '').trim().replace(/\/$/, '');
function request(path) {
  const base = String(process.env.AUTOPRECISION_API_URL || '').trim().replace(/\/$/, '');
  return { url: base + path, headers: { Accept: 'application/json', 'X-Auth-Token': String(process.env.AUTOPRECISION_API_KEY || '').trim(), 'X-Lang': 'fr', 'X-Country': 'fr' } };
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

// /searchCatalog renvoie directement un tableau d'articles ; /search renvoie { arts: [...] }.
const artsOf = (j) => (Array.isArray(j) ? j : (j && Array.isArray(j.arts) ? j.arts : []));
const brandKey = (s) => String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');

// Poids : attribut TecDoc dont le nom contient « poids » (ou weight), unité kg ou g.
function readPoids(art) {
  for (const a of (art && art.attrs) || []) {
    const name = String(a.name || '').toLowerCase();
    if (!/poids|weight|gewicht/.test(name) || /admissible|autoris|charge|essieu|total/.test(name)) continue;
    const unit = String(a.unit || (name.match(/\[(\w+)\]/) || [])[1] || 'kg').toLowerCase();
    const txt = String(((a.val || [])[0] || {}).txt || '').replace(',', '.');
    const n = parseFloat(txt); if (!(n > 0)) continue;
    const kg = unit === 'g' ? n / 1000 : unit === 'kg' ? n : NaN;
    if (kg > 0 && kg < 500) return Math.round(kg * 1000) / 1000;
  }
  return null;
}
// Références d'origine : uniquement les constructeurs de véhicules (mft = true).
function readOem(art) {
  const out = [];
  for (const o of (art && art.oems) || []) if (o.mft !== false) for (const r of o.refs || []) out.push({ ref: String(r), constructeur: o.brand || '' });
  return out;
}
// Véhicules compatibles : carId TecDoc (= KType).
function readKtypes(art) {
  const out = [];
  const cars = (models) => { for (const m of models || []) for (const c of m.cars || []) if (c && c.carId) out.push(String(c.carId)); };
  for (const v of (art && art.vehicules) || []) { cars(v.models); for (const t of v.types || []) cars(t.models); }
  return uniq(out);
}
// Chemins d'images d'une liste de docs (on garde la plus grande taille : « orig » ou le plus grand nombre).
function readDocs(list) {
  const out = [];
  for (const d of list || []) {
    const m = d && typeof d === 'object' ? (d.docs && typeof d.docs === 'object' ? d.docs : d) : null; if (!m) continue;
    const keys = Object.keys(m).filter((k) => typeof m[k] === 'string' && m[k]);
    const best = keys.find((k) => /orig/i.test(k)) || keys.sort((a, b) => (parseInt(String(b).replace(/\D/g, ''), 10) || 0) - (parseInt(String(a).replace(/\D/g, ''), 10) || 0))[0];
    if (best) out.push(String(m[best]));
  }
  return uniq(out);
}
// Signature du réglage d'images : une recherche « sans photo » est refaite quand le réglage change.
const imgSig = () => 'v1:' + String(process.env.AUTOPRECISION_IMG_BASE || '').trim();
function imgCandidates(p) {
  if (/^https?:\/\//i.test(p)) return [p];
  const rel = String(p).replace(/^\/+/, ''), ib = String(process.env.AUTOPRECISION_IMG_BASE || '').trim().replace(/\/$/, ''), api = apiBase();
  return uniq([ib && ib + '/' + rel, api && api + '/' + rel, api && api + '/img/' + rel, api && api + '/images/' + rel]);
}
// Télécharge la 1re image lisible et la copie dans le stockage public. → URL publique ou null.
async function storeImage(sb, chemins, nom, essais) {
  if (!sb || !sb.storage) return null;
  const host = (() => { try { return new URL(apiBase()).host; } catch (_) { return ''; } })();
  for (const p of chemins.slice(0, 3)) for (const u of imgCandidates(p)) {
    try {
      const h = new URL(u).host === host ? request('').headers : {};
      const r = await fetch(u, { headers: { ...h, Accept: 'image/*' }, signal: AbortSignal.timeout(8000) });
      const type = String(r.headers.get('content-type') || '').split(';')[0];
      if (essais) essais.push({ url: u, statut: r.status, type });
      if (!r.ok || !/^image\/(jpeg|png|webp|gif)$/.test(type)) continue;
      const buf = Buffer.from(await r.arrayBuffer()); if (buf.length < 800 || buf.length > 4e6) continue;
      const path = 'catalogue/' + nom + '.' + (type.split('/')[1] === 'jpeg' ? 'jpg' : type.split('/')[1]);
      const { error } = await sb.storage.from('photos').upload(path, buf, { contentType: type, upsert: true, cacheControl: '31536000' });
      if (error) { console.error('autoprecision image upload', error.message); return null; }
      return sb.storage.from('photos').getPublicUrl(path).data.publicUrl;
    } catch (e) { if (essais) essais.push({ url: u, erreur: e.message }); console.error('autoprecision image', e.message); }
  }
  return null;
}
// Photo catalogue d'un article : docs de l'article, sinon /artpic/{artId}. → URL publique ou '' (rien trouvé).
async function catalogPhoto(sb, art, nom) {
  if (!sb || !sb.storage) return '';
  let chemins = readDocs(art && art.docs);
  if (!chemins.length && art && art.id && (await takeQuota(sb))) {
    try {
      const { url, headers } = request('/artpic/' + encodeURIComponent(art.id));
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
      if (r.ok) { const j = await r.json(); chemins = readDocs(Array.isArray(j) ? j : [j]); }
    } catch (e) { console.error('autoprecision artpic', e.message); }
  }
  return chemins.length ? ((await storeImage(sb, chemins, nom)) || '') : '';
}

// Choix de l'article : même référence fabricant (au caractère près, hors ponctuation) et même marque si elle est connue.
function pick(arts, ref, marque) {
  const k = key(ref), b = brandKey(marque);
  const same = (arts || []).filter((a) => key(a.artNr) === k);
  if (b) return same.find((a) => { const n = brandKey(a.brand && a.brand.name); return n && (n === b || n.includes(b) || b.includes(n)); }) || null;
  const brands = uniq(same.map((a) => brandKey(a.brand && a.brand.name)));
  return brands.length === 1 ? same[0] : null; // sans marque, plusieurs fabricants possibles : on ne devine pas
}

// Article par référence + marque → { poids, oem, constructeurs, ktypes, source, fiable } ou null.
async function article(sb, ref, marque) {
  if (!enabled() || key(ref).length < 3) return null;
  const id = 'ap3:' + brandKey(marque) + ':' + key(ref);
  const cached = await getRow(sb, id);
  if (cached && Date.now() - (cached.at || 0) < (cached.vide ? 1 : 30) * 864e5) {
    if (cached.vide) return null;
    if ((cached.img === undefined || (cached.img === '' && cached.imgSig !== imgSig())) && cached.artId) { // résultat mis en cache avant les photos catalogue : on la cherche une fois
      cached.img = await catalogPhoto(sb, { id: cached.artId }, brandKey(marque) + '-' + key(ref)); cached.imgSig = imgSig();
      await putRow(sb, id, cached);
    }
    return cached;
  }
  if (!(await takeQuota(sb))) { console.error('autoprecision: quota du jour atteint'); return null; }
  const path = process.env.AUTOPRECISION_CATALOG === 'token'
    ? '/search/' + encodeURIComponent(ref)
    : '/searchCatalog/' + encodeURIComponent(ref) + '?withVehicles=true';
  const { url, headers } = request(path);
  let j = null;
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
    if (r.status === 404) j = { arts: [] };
    else if (!r.ok) { console.error('autoprecision', r.status, (await r.text()).slice(0, 300)); return null; } // 401 : jeton refusé, pas de cache
    else j = await r.json();
  } catch (e) { console.error('autoprecision', e.message); return null; }
  const art = pick(artsOf(j), ref, marque);
  console.log('autoprecision', key(ref), 'articles:', artsOf(j).length, 'retenu:', art ? (art.brand && art.brand.name) + ' ' + art.artNr : 'aucun');
  const list = readOem(art);
  const out = art ? { poids: readPoids(art), oem: uniq(list.map((x) => x.ref)).slice(0, 60), constructeurs: list.slice(0, 60), ktypes: readKtypes(art).slice(0, 4000),
    artId: art.id || null, fabricant: (art.brand && art.brand.name) || '', source: 'autoprecision', fiable: true, ref, marque, at: Date.now() } : null;
  if (out) { out.img = await catalogPhoto(sb, art, brandKey(marque || out.fabricant) + '-' + key(ref)); out.imgSig = imgSig(); }
  const vide = !out || (!out.poids && !out.oem.length && !out.ktypes.length && !out.img);
  await putRow(sb, id, vide ? { vide: true, at: Date.now() } : out);
  return vide ? null : out;
}

// Diagnostic (admin) : appel direct sans cache ni quota, renvoie ce que l'API répond, sans le jeton.
async function diag(ref, marque) {
  const out = { active: enabled(), urlDefinie: !!process.env.AUTOPRECISION_API_URL, jetonDefini: !!process.env.AUTOPRECISION_API_KEY, catalogue: process.env.AUTOPRECISION_CATALOG === 'token' ? 'token' : 'complet' };
  if (!out.active) return out;
  try { out.hote = new URL(String(process.env.AUTOPRECISION_API_URL).trim()).host; } catch (_) { out.hote = 'URL invalide'; return out; }
  const path = out.catalogue === 'token' ? '/search/' + encodeURIComponent(ref) : '/searchCatalog/' + encodeURIComponent(ref) + '?withVehicles=true';
  const { url, headers } = request(path);
  out.chemin = path;
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) });
    out.statut = r.status;
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch (_) { out.brut = t.slice(0, 300); }
    const arts = artsOf(j);
    if (arts[0]) out.champs = Object.keys(arts[0]).slice(0, 40);
    out.articles = arts.slice(0, 10).map((a) => ({ artNr: a.artNr, marque: a.brand && a.brand.name, parOem: !!a.foundByOem, attrs: (a.attrs || []).map((x) => x.name).slice(0, 12) }));
    out.nbArticles = arts.length;
    const art = pick(arts, ref, marque);
    out.retenu = art ? { artNr: art.artNr, marque: art.brand && art.brand.name, poids: readPoids(art), nbOem: readOem(art).length, nbVehicules: readKtypes(art).length, artId: art.id || null, docs: (art.docs || []).slice(0, 3) } : null;
    if (art && art.id) { // format réel des images (chemin relatif au CDN ?), pour régler AUTOPRECISION_IMG_BASE
      try { const q = request('/artpic/' + encodeURIComponent(art.id)); const r2 = await fetch(q.url, { headers: q.headers, signal: AbortSignal.timeout(8000) }); out.artpic = { statut: r2.status, brut: (await r2.text()).slice(0, 600) }; } catch (e) { out.artpic = { erreur: e.message }; }
      let ch = readDocs(art.docs);
      if (!ch.length && out.artpic && out.artpic.statut === 200) { try { const j = JSON.parse(out.artpic.brut.length < 600 ? out.artpic.brut : '[]'); ch = readDocs(Array.isArray(j) ? j : [j]); } catch (_) {} }
      out.cheminsImages = ch.slice(0, 3);
      out.essaisImages = []; // chaque adresse essayée : statut HTTP et type de contenu (le jeton n'est jamais affiché)
      for (const p of ch.slice(0, 1)) for (const u of imgCandidates(p)) {
        try { const host = new URL(u).host === new URL(apiBase()).host; const r3 = await fetch(u, { headers: host ? { ...request('').headers, Accept: 'image/*' } : { Accept: 'image/*' }, signal: AbortSignal.timeout(8000) }); out.essaisImages.push({ url: u, statut: r3.status, type: String(r3.headers.get('content-type') || '') }); }
        catch (e) { out.essaisImages.push({ url: u, erreur: e.message }); }
      }
      out.imgBase = process.env.AUTOPRECISION_IMG_BASE ? 'définie' : 'non définie';
    }
    if (j && !arts.length && !Array.isArray(j)) out.cles = Object.keys(j).slice(0, 10);
  } catch (e) { out.erreur = e.message; }
  return out;
}

module.exports = { takeQuota, diag, enabled, article, readPoids, readOem, readKtypes, pick, readDocs, imgCandidates, catalogPhoto, imgSig };
