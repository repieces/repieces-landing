// Outils de l'assistant WhatsApp : identifier un véhicule par sa plaque et chercher les pièces en vente sur Repieces.
// Les résultats viennent uniquement de la base (annonces actives) : l'IA ne doit rien inventer en dehors.
const C = require('./common');
const P = require('./plaque');
const R = require('./registre');

const DAY = 864e5;
const PLATES_PER_DAY = 5; // nouvelles plaques payantes par numéro WhatsApp et par jour (le cache ne compte pas)
const ETATS = { 'neuf-emballe': 'jamais montée, emballage d’origine', 'neuf-sans-emballage': 'jamais montée, sans emballage', occasion: 'occasion', reconditionne: 'reconditionnée' };

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const refKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const STOP = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'a', 'pour', 'un', 'une', 'et', 'en', 'sur', 'ma', 'mon', 'piece', 'pieces', 'avec', 'avant', 'arriere']);
const words = (s) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w));

// « Pas pour … » : la pièce a été commandée par erreur pour ce véhicule, elle n'y monte pas.
function exclu(veh, a) {
  const ex = a.exclu; if (!ex || !veh) return false;
  return !!((ex.ktype && veh.ktype && String(veh.ktype) === String(ex.ktype)) || (ex.key && veh.key === ex.key));
}

function vehLabel(v) { return [v.marque, v.modele, v.motor, v.annee].filter(Boolean).join(' '); }

// Plaque → véhicule. Le numéro WhatsApp est limité à quelques plaques nouvelles par jour (RegCheck est payant).
async function identifierVehicule(sb, plaque, from) {
  const p = P.norm(plaque);
  if (!P.SIV.test(p) && !P.FNI.test(p)) return { erreur: 'Plaque invalide : format attendu AB-123-CD.' };
  try {
    const hit = await P.identify(sb, p);
    if (hit) return { plaque: P.fmt(p), vehicule: vehLabel(hit.veh), energie: hit.veh.energie || '', cle: hit.veh.key };
    const rl = `rlwa:${P.day()}:${from}`; const cur = (await P.getRow(sb, rl)) || { n: 0 };
    if (cur.n >= PLATES_PER_DAY) return { erreur: 'Trop de plaques recherchées aujourd’hui depuis ce numéro. Demander la marque, le modèle et l’année à la place.' };
    await P.putRow(sb, rl, { n: cur.n + 1 });
    const { veh } = await P.fetchAndStore(sb, p);
    return { plaque: P.fmt(p), vehicule: vehLabel(veh), energie: veh.energie || '', cle: veh.key };
  } catch (e) {
    return { erreur: e.status === 404 ? 'Aucun véhicule trouvé pour cette plaque : demander de la vérifier, ou la marque, le modèle et l’année.' : 'Identification par plaque indisponible pour le moment : demander la marque, le modèle et l’année.' };
  }
}

// Recherche dans les annonces actives : texte (désignation, catégorie, marque, références) + véhicule si connu.
async function chercherPieces(sb, { piece, plaque, vehicule }) {
  let veh = null;
  if (plaque) { const p = P.norm(plaque); const row = await P.getRow(sb, 'plate:' + p).catch(() => null); if (row && row.veh) veh = row.veh; }
  const { data, error } = await sb.from('annonces').select('data').eq('data->>status', 'active').limit(5000);
  if (error) return { erreur: 'Recherche indisponible pour le moment.' };
  const now = Date.now();
  const q = words(piece); const qRef = refKey(piece);
  const vWords = words([veh ? `${veh.marque} ${veh.modele}` : '', vehicule || ''].join(' '));
  const out = []; let exclues = 0;
  for (const r of data || []) {
    const a = r.data || {};
    if (a.test || a.visibilite === 'pro' || !(+a.qte > 0 || a.qte == null)) continue;
    if (now - (a.renewedAt || a.createdAt || 0) > 75 * DAY) continue;
    const refs = (a.refs || []).concat(a.eurocode ? [a.eurocode] : []).map(refKey);
    const hay = fold([a.titre, a.cat, a.marque, a.desc, (a.refs || []).join(' '), a.eurocode || ''].join(' '));
    const refHit = qRef.length >= 5 && refs.some((k) => k === qRef || k.endsWith(qRef));
    const textHits = q.filter((w) => hay.includes(w)).length;
    if (!refHit && (!q.length || textHits < Math.min(q.length, 2))) continue;
    // Compatibilité en 3 états, mêmes règles que la fiche de l'app (compatState) :
    //  non compatible : le vendeur a indiqué « commandée par erreur pour » ce véhicule (exclu) → l'annonce n'est pas proposée ;
    //  compatible     : KType du véhicule dans les données de correspondance de l'annonce, ou compatibilité vérifiée (a.verifie) ;
    //  à vérifier     : tout le reste (déclaration du vendeur seule, mention du modèle dans le texte, pas de plaque).
    if (veh && exclu(veh, a)) { exclues++; continue; }
    let compat = 'à vérifier';
    const kt = veh && veh.ktype ? String(veh.ktype) : '';
    if (kt && (a.ktypes || []).map(String).includes(kt)) compat = 'compatible';
    else if (veh && (a.compat || []).includes(veh.key)) compat = a.verifie ? 'compatible' : 'à vérifier (indiquée par le vendeur, non confirmée)';
    else if (vWords.length && vWords.filter((w) => hay.includes(w)).length >= Math.min(2, vWords.length)) compat = 'à vérifier (l’annonce mentionne ce modèle)';
    const score = (refHit ? 10 : 0) + textHits + (compat === 'compatible' ? 6 : compat !== 'à vérifier' ? 3 : 0);
    out.push({ score, a, compat });
  }
  // Rien trouvé : la recherche entre dans le registre des demandes non satisfaites (anonyme, sans le numéro).
  if (!out.length && piece) await R.logMiss(sb, 'wa', piece, veh ? vehLabel(veh) : (vehicule || '')).catch(() => {});
  out.sort((x, y) => y.score - x.score || (+x.a.prix || 0) - (+y.a.prix || 0));
  const res = out.slice(0, 5).map(({ a, compat }) => ({
    titre: a.titre, marque: a.marque || '', reference: (a.refs || [])[0] || '', etat: ETATS[a.etat] || a.etat || '',
    prix: C.eur(+a.prix || 0), prixNeufMagasin: a.prixRef ? C.eur(+a.prixRef) : null, quantite: +a.qte || 1,
    eurocode: a.eurocode || '', remiseEnMainPropreUniquement: C.pickupOnly(a), retraitMagasin: !!a.retrait, commandeeParErreur: !!(a.exclu && a.exclu.label), ville: (a.vendeur && a.vendeur.ville) || '', compatibilite: compat,
    lien: `${C.APP_URL}/#annonce-${a.id}`,
  }));
  return { vehicule: veh ? vehLabel(veh) : (vehicule || null), nombre: out.length, resultats: res, nonCompatiblesEcartees: exclues,
    note: out.length ? 'Ne présenter que ces annonces, avec leur lien. Dire « compatible » uniquement si compatibilite vaut exactement « compatible » (données de correspondance confirmées). Sinon dire « compatibilité à vérifier » et conseiller de comparer la référence ou de demander au vendeur via le bouton « Un doute ? » de l’annonce. Ne jamais déduire une compatibilité soi-même.' : 'Aucune annonce correspondante en ce moment. Le dire franchement, proposer de créer une alerte ou une demande « Je cherche » sur app.repieces.fr (le client est prévenu dès qu’une pièce arrive).' };
}

const TOOLS = [
  { name: 'identifier_vehicule', description: 'Identifie le véhicule (marque, modèle, motorisation, année) à partir de sa plaque d’immatriculation française.',
    input_schema: { type: 'object', properties: { plaque: { type: 'string', description: 'Plaque, ex. AB-123-CD' } }, required: ['plaque'] } },
  { name: 'chercher_pieces', description: 'Cherche les pièces actuellement en vente sur Repieces. Donner la pièce demandée (ou sa référence) et, si connus, la plaque ou le véhicule.',
    input_schema: { type: 'object', properties: { piece: { type: 'string', description: 'Pièce ou référence (OEM, Eurocode pour le vitrage), ex. « filtre à huile », « ELH4226 », « pare-brise »' }, plaque: { type: 'string' }, vehicule: { type: 'string', description: 'Marque modèle année si pas de plaque' } }, required: ['piece'] } },
];

async function runTool(sb, name, input, from) {
  if (name === 'identifier_vehicule') return identifierVehicule(sb, input.plaque, from);
  if (name === 'chercher_pieces') return chercherPieces(sb, input || {});
  return { erreur: 'outil inconnu' };
}

module.exports = { TOOLS, runTool, chercherPieces, identifierVehicule };
