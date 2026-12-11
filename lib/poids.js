// Poids estimé d'une pièce (kg) à partir de sa désignation et de sa catégorie.
// Même table que le dépôt dans l'application (guessPoids) : l'import et l'API Pro estiment le poids comme le dépôt photo.
// Règle de livraison : jusqu'à 20 kg → envoi (S ≤ 1 kg, M ≤ 5 kg, L ≤ 20 kg) ; au-delà, vitrage ou pièce encombrante
// (pare-chocs, capot, portière, vitrage…) → taille XL = remise en main propre uniquement (lib/common.js pickupOnly).
const TAB = [
  [/pare.?choc|capot|portiere|hayon|pare.?brise|bouclier|aile avant|aile arriere|lunette arriere|custode|vitre/, 'XL'],
  [/batterie/, 18], [/cremaillere|volant moteur|boite de vitesse/, 10], [/turbo/, 8], [/disques/, 12], [/kit (d.)?embrayage|embrayage/, 7], [/compresseur/, 7], [/amortisseurs/, 7],
  [/disque|tambour|alternateur|cardan|radiateur/, 6], [/demarreur/, 4.5], [/triangle|bras de suspension|etrier/, 4], [/amortisseur|phare/, 3.5], [/kit (de )?distribution/, 3],
  [/retroviseur/, 2], [/feu arriere|machoire|pompe a eau|pompe/, 1.5], [/plaquette/, 1.3], [/calculateur/, 1], [/rotule|biellette|silent|galet|tendeur|bobine|injecteur/, 0.7],
  [/filtre a air|filtre (a )?(gasoil|carburant|essence)|filtre a gazole/, 0.6], [/filtre|thermostat|durite|cable|balai|courroie|kit (de )?montage|sonde|capteur/, 0.4],
  [/joint|soupape|bougie|contacteur|interrupteur|commodo/, 0.2], [/ampoule|fusible|relais/, 0.1]];
const PAR_CAT = { filtration: 0.5, freinage: 2, moteur: 2, transmission: 4, suspension: 3, carrosserie: 3, eclairage: 1.5, electrique: 1, autre: 2 };

// Renvoie un nombre de kg, ou 'XL' pour une pièce à remettre en main propre.
function guessPoids(titre, cat) {
  const t = String(titre || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (cat === 'vitrage') return 'XL';
  for (const [re, v] of TAB) if (re.test(t)) return v;
  return PAR_CAT[cat] || 2;
}
function tailleFromPoids(p) { p = +p || 0; return p <= 1 ? 'S' : p <= 5 ? 'M' : p <= 20 ? 'L' : 'XL'; }

// { poids, taille } : poids déclaré (kg) prioritaire, sinon estimation. Une pièce XL n'a pas de poids d'envoi.
function estimer(titre, cat, poidsDeclare) {
  const g = guessPoids(titre, cat);
  if (g === 'XL') return { poids: null, taille: 'XL' };
  const p = +poidsDeclare > 0 ? Math.round(+poidsDeclare * 10) / 10 : g;
  const taille = tailleFromPoids(p);
  return { poids: taille === 'XL' ? null : p, taille };
}

module.exports = { guessPoids, tailleFromPoids, estimer };
