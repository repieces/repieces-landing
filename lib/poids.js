// Poids des colis : tranches, lecture d'une saisie (« 850 g », « 1,2 kg »), poids déclaré au transporteur.
// Même logique dans l'appli (app/index.html : poidsDeclare / colisCommande) : garder les deux alignées.
//
// Champs d'une annonce :
//   poids       kg (nombre) : pesé, fourni par l'import / l'API / le catalogue, ou estimé
//   poidsSrc    'pese'    = colis emballé pesé par le vendeur (déclaré tel quel)
//               'article' = poids de la pièce seule (import, API Pro, catalogue) → + emballage
//               'estime'  = estimation automatique d'après le type de pièce → + emballage
//   poidsOk     true quand le vendeur a confirmé la tranche (S ≤ 1 kg, M 1-5 kg, L 5-20 kg)
//   taille      S / M / L, ou XL = plus de 20 kg ou encombrant → remise en main propre uniquement
const TRANCHES = { S: { min: 0, max: 1 }, M: { min: 1, max: 5 }, L: { min: 5, max: 20 } };
const DEFAUT = { S: 1, M: 4, L: 10 };    // poids par défaut d'une annonce sans poids (avant estimation)
const EMBALLAGE = 0.15;                    // carton + calage : +15 % …
const EMBALLAGE_MIN = 0.1;                 // … et au moins 100 g
const MAX_ENVOI = 20;                      // au-delà : main propre (règle Repieces) ; Boxtal plafonne à 30 kg

const up1 = (x) => Math.ceil(Math.round(x * 1000) / 100) / 10; // arrondi au 100 g supérieur

// Estimation d'après la désignation puis la catégorie (même table que l'appli). 'XL' = encombrant / fragile.
const TABLE = [
  [/pare.?choc|capot|portiere|hayon|pare.?brise|bouclier|aile avant|aile arriere|lunette arriere|custode|vitre/, 'XL'],
  [/batterie/, 18], [/cremaillere|volant moteur|boite de vitesse/, 10], [/turbo/, 8], [/disques/, 12], [/kit (d.)?embrayage|embrayage/, 7], [/compresseur/, 7], [/amortisseurs/, 7],
  [/disque|tambour|alternateur|cardan|radiateur/, 6], [/demarreur/, 4.5], [/triangle|bras de suspension|etrier/, 4], [/amortisseur|phare/, 3.5], [/kit (de )?distribution/, 3],
  [/retroviseur/, 2], [/feu arriere|machoire|pompe a eau|pompe/, 1.5], [/plaquette/, 1.3], [/calculateur/, 1], [/rotule|biellette|silent|galet|tendeur|bobine|injecteur/, 0.7],
  [/filtre a air|filtre (a )?(gasoil|carburant|essence)|filtre a gazole/, 0.6], [/filtre|thermostat|durite|cable|balai|courroie|kit (de )?montage|sonde|capteur/, 0.4],
  [/joint|soupape|bougie|contacteur|interrupteur|commodo/, 0.2], [/ampoule|fusible|relais/, 0.1]];
const PAR_CAT = { filtration: 0.5, freinage: 2, moteur: 2, transmission: 4, suspension: 3, carrosserie: 3, eclairage: 1.5, electrique: 1, autre: 2 };
function estime(titre, cat) {
  if (cat === 'vitrage') return 'XL';
  const t = String(titre || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const [re, v] of TABLE) if (re.test(t)) return v;
  return PAR_CAT[cat] || 2;
}

function tailleDe(kg) { kg = +kg || 0; return kg <= 1 ? 'S' : kg <= 5 ? 'M' : kg <= MAX_ENVOI ? 'L' : 'XL'; }

// « 1,2 », « 1.2 kg », « 850 g », « 850g », 0.85 → kg ; NaN si illisible ou ≤ 0
function parseKg(v) {
  if (typeof v === 'number') return v > 0 ? v : NaN;
  const s = String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, '').replace(',', '.');
  const m = s.match(/^(\d+(?:\.\d+)?)(kg|kgs|kilos?|g|gr|grammes?)?$/);
  if (!m) return NaN;
  const n = Number(m[1]) / (m[2] && m[2][0] === 'g' ? 1000 : 1);
  return n > 0 ? n : NaN;
}

// Poids déclaré au transporteur pour UNE pièce (emballage compris), en kg.
function declareUn(a) {
  a = a || {};
  const t = TRANCHES[a.taille] ? a.taille : null;
  const kg = +a.poids > 0 ? +a.poids : DEFAUT[t || 'M'];
  if (a.poidsSrc === 'pese') return up1(kg);
  let d = Math.max(kg * (1 + EMBALLAGE), kg + EMBALLAGE_MIN);
  // Tranche confirmée par le vendeur : elle borne l'estimation (« moins de 1 kg » → jamais plus de 1 kg).
  if (a.poidsOk && t) d = Math.min(TRANCHES[t].max, Math.max(TRANCHES[t].min, d));
  return up1(d);
}

// Colis d'une commande : lignes [{ a: annonce, qte }] → { poids (kg déclaré), taille (tranche de prix du port) }
function colis(lignes) {
  const order = ['S', 'M', 'L', 'XL'];
  let poids = 0, taille = 'S';
  for (const x of lignes || []) {
    const a = x.a || {}, q = Math.max(1, +x.qte || 1);
    poids += declareUn(a) * q;
    const t = a.taille === 'XL' ? 'XL' : (order.indexOf(a.taille) > order.indexOf(tailleDe(declareUn(a))) ? a.taille : tailleDe(declareUn(a)));
    if (order.indexOf(t) > order.indexOf(taille)) taille = t;
  }
  poids = up1(poids);
  const tp = tailleDe(poids);
  if (order.indexOf(tp) > order.indexOf(taille)) taille = tp;
  return { poids, taille };
}

module.exports = { TRANCHES, DEFAUT, EMBALLAGE, MAX_ENVOI, estime, tailleDe, parseKg, declareUn, colis };
