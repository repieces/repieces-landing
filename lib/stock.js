// Moteur d'import de stock partagé : import pro (fichier / copier-coller) et API Pro v1.
// - Identité d'une annonce de stock = vendeur + marque + référence normalisées → relancer un import
//   met à jour les mêmes annonces au lieu d'en créer de nouvelles.
// - Modes : 'set' (crée ou met à jour, la quantité du fichier remplace l'existante),
//           'add' (crée ou ajoute la quantité du fichier à l'existante),
//           'create' (crée seulement les références absentes, ne touche pas aux existantes).
// - Quantité 0 en mode 'set' = retirer l'annonce de la vente.
// - Traitement par lots (lecture groupée puis écriture groupée) : ~500 lignes par appel.
const crypto = require('crypto');
const B = require('./baisse');
const P = require('./poids');

const CATS = ['freinage', 'filtration', 'moteur', 'transmission', 'suspension', 'carrosserie', 'vitrage', 'eclairage', 'electrique', 'autre'];
const ETATS = ['neuf-emballe', 'neuf-sans-emballage', 'occasion'];
const MAX_ROWS = 500;

const str = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
// Référence : on garde l'écriture exacte pour l'affichage (zéros de tête compris) et une clé de comparaison sans espaces ni ponctuation.
function refKey(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function brandKey(s) { return String(s || '').toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^A-Z0-9]/g, ''); }
function stockId(sellerId, marque, ref) { return 'ad_' + crypto.createHash('sha256').update(`${sellerId}:${brandKey(marque)}:${refKey(ref)}`).digest('hex').slice(0, 24); }
function num(v) {
  if (typeof v === 'number') return v;
  let s = String(v == null ? '' : v).replace(/[€\s  ]/g, '').replace(/(HT|TTC)$/i, '');
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); // 1.234,56
  else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, ''); // 1,234.56
  else s = s.replace(',', '.');
  return s === '' ? NaN : Number(s);
}

// Valide une ligne ; renvoie { ok, item, error }
function validate(it, defaults) {
  const d = defaults || {};
  const ref = str(it.ref, 60);
  const marque = str(it.marque || it.brand || d.marque, 60);
  if (!refKey(ref)) return { ok: false, error: 'Référence manquante' };
  if (!brandKey(marque) && !d.allowNoBrand) return { ok: false, error: 'Marque manquante' };
  const qty = num(it.qty);
  if (!Number.isFinite(qty) || qty < 0 || Math.floor(qty) !== qty) return { ok: false, error: 'Quantité invalide' };
  if (qty > 100000) return { ok: false, error: 'Quantité incohérente (> 100 000)' };
  const price = Math.round(num(it.price) * 100) / 100;
  if (qty > 0 && !(price > 0) && !d.prive) return { ok: false, error: 'Prix manquant ou invalide' }; // stock privé : prix fixé plus tard
  if (price > 100000) return { ok: false, error: 'Prix incohérent (> 100 000 €)' };
  const pub = Math.round(num(it.public_price) * 100) / 100;
  const minp = Math.round(num(it.min_price) * 100) / 100;
  if (minp > 0 && price > 0 && minp > price) return { ok: false, error: 'Prix minimum supérieur au prix de vente' };
  const flag = String(it.auto_markdown == null ? '' : it.auto_markdown).trim().toLowerCase();
  const baisse = /^(oui|o|yes|y|1|true|vrai|x)$/.test(flag) ? true : /^(non|n|no|0|false|faux)$/.test(flag) ? false : null;
  const cat = CATS.includes(it.category) ? it.category : null;
  // Poids de la pièce (kg, ou « 850 g ») : facultatif ; sans lui, estimation d'après la désignation.
  const hasPoids = it.poids != null && String(it.poids).trim() !== '';
  const poids = hasPoids ? P.parseKg(it.poids) : null;
  if (hasPoids && !(poids > 0)) return { ok: false, error: 'Poids illisible (ex. 1,2 ou 850 g)' };
  if (poids > 500) return { ok: false, error: 'Poids incohérent (> 500 kg)' };
  return { ok: true, item: {
    poids: poids > 0 ? Math.round(poids * 1000) / 1000 : null,
    ref, marque, qty, price: price > 0 ? price : null, prixRef: pub > price ? pub : null, minPrice: minp > 0 ? minp : null, baisse,
    titre: str(it.designation || it.title, 120), ean: str(it.ean, 20).replace(/\D/g, ''), cat,
    extraRefs: (Array.isArray(it.refs) ? it.refs : []).map((r) => str(r, 60)).filter((r) => refKey(r) && refKey(r) !== refKey(ref)).slice(0, 10),
    photos: (Array.isArray(it.photos) ? it.photos : []).map((u) => str(u, 500)).filter((u) => /^https:\/\//.test(u)).slice(0, 6),
    external_id: str(it.external_id, 80) || null,
    etat: ETATS.includes(it.etat) ? it.etat : null, // état par ligne (API Pro), sinon réglage de l'import
  } };
}

// Poids et tranche d'une annonce importée : poids du fichier / de l'API > poids déjà connu > estimation.
// Le poids d'un fichier est celui de la pièce seule (poidsSrc 'article') : l'emballage est ajouté à l'étiquette.
function poidsInfo(item, c, titre, cat) {
  const tr = (a) => (cat === 'vitrage' ? 'XL' : P.tailleDe(P.declareUn(a)));
  if (item.poids) { const a = { poids: item.poids, poidsSrc: 'article' }; return { poids: item.poids, poidsSrc: 'article', taille: tr(a) }; }
  if (c && (+c.poids > 0 || c.taille === 'XL') && (c.poidsSrc === 'pese' || c.poidsSrc === 'article' || c.poidsOk)) return { poids: c.poids || null, poidsSrc: c.poidsSrc || 'estime', taille: c.taille };
  const g = P.estime(titre, cat);
  if (g === 'XL') return { poids: null, poidsSrc: 'estime', taille: 'XL' };
  return { poids: g, poidsSrc: 'estime', taille: tr({ poids: g }) };
}

// Applique un lot ; `seller` = document compte du vendeur. Renvoie le bilan et le détail par ligne.
async function upsertStock(sb, seller, rows, opts) {
  const o = opts || {};
  const mode = ['set', 'add', 'create'].includes(o.mode) ? o.mode : 'set';
  const d = o.defaults || {};
  const etat = ETATS.includes(d.etat) ? d.etat : 'neuf-emballe';
  const visibilite = d.visibilite === 'pro' ? 'pro' : 'public';
  const remise = Math.max(0, Math.min(80, Number(d.remise) || 0));
  const source = str(o.source || 'import', 30) || 'import';
  const now = Date.now();
  const out = { created: 0, updated: 0, retired: 0, unchanged: 0, skipped: 0, errors: [], lines: [] };
  if (!Array.isArray(rows)) throw Object.assign(new Error('Lignes attendues'), { status: 400 });
  if (rows.length > MAX_ROWS) throw Object.assign(new Error(`Maximum ${MAX_ROWS} lignes par envoi`), { status: 413 });

  // 1. validation + regroupement des doublons du lot (même marque + référence → quantités additionnées)
  const byId = new Map();
  rows.forEach((raw, i) => {
    const v = validate(raw || {}, d);
    const idx = raw && Number.isInteger(raw.line) ? raw.line : i;
    if (!v.ok) { out.errors.push({ line: idx, ref: raw && raw.ref, error: v.error }); return; }
    const id = stockId(seller.id, v.item.marque, v.item.ref);
    const prev = byId.get(id);
    if (prev) { prev.item.qty += v.item.qty; if (v.item.poids) prev.item.poids = v.item.poids; prev.lines.push(idx); if (v.item.price) prev.item.price = v.item.price; if (v.item.minPrice) prev.item.minPrice = v.item.minPrice; if (v.item.baisse !== null) prev.item.baisse = v.item.baisse; }
    else byId.set(id, { item: v.item, lines: [idx] });
  });
  const ids = [...byId.keys()];
  if (!ids.length) return out;

  // 2. lecture groupée de l'existant
  const { data: existing, error } = await sb.from('annonces').select('id,data').in('id', ids);
  if (error) throw Object.assign(new Error(error.message), { status: 500 });
  const cur = new Map((existing || []).map((r) => [r.id, r.data || {}]));

  // 3. calcul des écritures
  const writes = [];
  for (const [id, { item, lines }] of byId) {
    const c = cur.get(id);
    if (c && c.sellerId && c.sellerId !== seller.id) { out.errors.push({ line: lines[0], ref: item.ref, error: 'Conflit d’identifiant' }); continue; }
    if (c && mode === 'create') { out.skipped++; out.lines.push({ line: lines[0], ref: item.ref, action: 'ignoree' }); continue; }
    const qty = mode === 'add' && c ? Math.max(0, (c.status === 'active' ? (+c.qte || 0) : 0) + item.qty) : item.qty;
    if (qty === 0) {
      if (c && c.status === 'active') { writes.push({ id, data: { ...c, status: 'retiree', qte: 0, updatedAt: now } }); out.retired++; out.lines.push({ line: lines[0], ref: item.ref, action: 'retiree' }); }
      else { out.unchanged++; out.lines.push({ line: lines[0], ref: item.ref, action: 'inchangee' }); }
      continue;
    }
    const price = item.price || (c && c.prix);
    if (!(price > 0)) { out.errors.push({ line: lines[0], ref: item.ref, error: 'Prix manquant' }); continue; }
    const prix = remise ? Math.round(price * (1 - remise / 100) * 10) / 10 : price;
    const prixRef = item.prixRef || (c && c.prixRef) || null; // prix neuf constaté (fichier), jamais une fausse réduction
    // Baisse automatique : réglages de l'import + règles déjà en place (garder / remplacer / aucune)
    const pol = d.baisse || {}; const regles = ['garder', 'remplacer', 'aucune'].includes(pol.regles) ? pol.regles : 'garder';
    const def = pol.defaut || {};
    let baisse = c && c.baisse ? c.baisse : null;
    const veut = item.baisse !== null ? item.baisse : !!def.on;
    if (c && c.baisse && c.baisse.on && regles === 'garder' && item.baisse === null) {
      if (+c.baisse.depart !== prix) { // prix changé par le fichier : la règle repart du nouveau prix
        const r = B.regle(prix, { pct: c.baisse.pct, jours: c.baisse.jours, plancher: item.minPrice || c.baisse.plancher, suspendu: c.baisse.suspendu }, c.baisse);
        baisse = r.erreur ? { ...c.baisse, on: false } : r;
      }
    } else if (c && c.baisse && c.baisse.on && regles === 'aucune') {
      baisse = { ...c.baisse, on: false };
    } else if (veut) {
      const r = B.regle(prix, { pct: def.pct, jours: def.jours, plancher: item.minPrice, plancherPct: item.minPrice ? null : def.plancherPct }, c && c.baisse);
      if (r.erreur) { out.errors.push({ line: lines[0], ref: item.ref, error: r.erreur + ' (colonne « Prix minimum » ou plancher par défaut)' }); continue; }
      baisse = r;
    } else if (item.baisse === false && baisse) baisse = { ...baisse, on: false };
    const cat = item.cat || (c && c.cat) || 'autre';
    const titre = item.titre || (c && c.titre) || `${item.marque} ${item.ref}`.trim();
    const pw = poidsInfo(item, c, titre, cat);
    const etatLigne = item.etat || ((c && d.keepEtat) ? c.etat : etat);
    const base = {
      titre,
      marque: item.marque, refs: [item.ref, ...item.extraRefs.length ? item.extraRefs : ((c && c.refs) || []).filter((r) => refKey(r) !== refKey(item.ref))].slice(0, 11),
      cat, etat: etatLigne, prix, prixRef: prixRef > prix ? prixRef : null, qte: qty,
      ...pw, ean: item.ean || (c && c.ean) || '',
      retrait: d.retrait === undefined ? (c ? !!c.retrait : true) : !!d.retrait, visibilite,
      externalId: item.external_id || (c && c.externalId) || null,
      baisse, status: d.prive ? 'stock' : (c && c.status === 'stock' && d.prive !== false ? 'stock' : 'active'), source, updatedAt: now,
    };
    if (item.photos.length) base.photos = item.photos;
    if (c) {
      const same = c.status === base.status && c.etat === base.etat && +c.qte === base.qte && +c.prix === base.prix && c.titre === base.titre && (c.prixRef || null) === base.prixRef && (c.visibilite || 'public') === visibilite && (+c.poids || null) === (pw.poids || null) && c.taille === pw.taille && JSON.stringify(c.baisse || null) === JSON.stringify(base.baisse || null);
      if (same) { out.unchanged++; out.lines.push({ line: lines[0], ref: item.ref, action: 'inchangee' }); continue; }
      writes.push({ id, data: { ...c, ...base, id } }); out.updated++; out.lines.push({ line: lines[0], ref: item.ref, action: 'maj' });
    } else {
      writes.push({ id, owner: seller._owner || seller.id, data: {
        ...base, id, motif: d.motif || 'stock-dormant', prixSrc: '', photos: base.photos || [], compat: [], sellerId: seller.id,
        vendeur: { nom: seller.nom || '', type: seller.type || 'magasin', ville: seller.ville || '', cp: seller.cp || '', kyc: seller.kyc || 'none' },
        desc: etatLigne === 'occasion' ? `Stock ${seller.nom || 'professionnel'} : pièce d’occasion contrôlée par le vendeur.` : `Stock ${seller.nom || 'professionnel'} : pièce neuve, ${etatLigne === 'neuf-emballe' ? 'dans son emballage d’origine' : 'jamais montée'}.`,
        verifie: false, createdAt: now,
      } });
      out.created++; out.lines.push({ line: lines[0], ref: item.ref, action: 'creee' });
    }
  }

  // 4. écriture groupée
  // (PostgREST exige les mêmes colonnes dans un envoi groupé : nouvelles annonces et mises à jour à part)
  const groups = [writes.filter((w) => w.owner).map((w) => ({ id: w.id, owner: w.owner, data: w.data })), writes.filter((w) => !w.owner).map((w) => ({ id: w.id, data: w.data }))];
  for (const g of groups) {
    for (let i = 0; i < g.length; i += 250) {
      const { error: e2 } = await sb.from('annonces').upsert(g.slice(i, i + 250), { onConflict: 'id' });
      if (e2) throw Object.assign(new Error(e2.message), { status: 500 });
    }
  }
  return out;
}

module.exports = { upsertStock, validate, stockId, refKey, brandKey, num, MAX_ROWS, CATS, ETATS };
