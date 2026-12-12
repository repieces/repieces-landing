// Lecture d'une photo d'étagère (plusieurs boîtes) : l'appli découpe la photo en morceaux, chaque morceau passe ici
// (api/ai.js, action « multi-boites »). On garde la référence FABRICANT + marque de chaque boîte lisible.
// Les numéros de stock écrits au feutre, homologations, codes-barres et références douteuses sont écartés.
const PROMPT = `Cette image est un morceau d'une photo d'étagère, de carton ou de tiroir qui contient plusieurs boîtes de pièces automobiles ou moto. Repère CHAQUE boîte dont l'étiquette imprimée est lisible et réponds UNIQUEMENT avec un objet JSON de cette forme :
{"type_principal":"","boites":[{"marque":"","reference":"","designation":"","categorie":"","cadre":[0,0,100,100]}],"illisibles":0}
- reference : la référence du FABRICANT imprimée sur la boîte (ex. "GDB1732", "BP8919", "0 986 424 795", "LP1617", "19-0418", "37560", "P 85 020"), recopiée exactement, espaces et tirets compris.
- IGNORE les numéros écrits à la main au feutre ou au marqueur (ce sont les numéros de stock du magasin, ex. "1969", "2501") : ce ne sont jamais des références. Ignore aussi les étiquettes d'étagère (ex. "FILTRE A HUILE"), les numéros d'homologation ("90R-…", "E1 …"), les codes-barres, les quantités ("X4", "4 pcs") et les références de véhicules (ex. "WVA 21066") quand une référence fabricant est lisible.
- marque : le fabricant imprimé sur la boîte (Bosch, TRW, Brembo, Delphi, Maxgear, Guttmann, ABS, Ferodo, Textar, Valeo…), "" si tu ne le lis pas.
- type_principal : le type de pièce qu'on voit le plus sur cette image (d'après les boîtes, même illisibles, et les étiquettes d'étagère), avec les mêmes noms que designation, "" si impossible.
- designation : le type de pièce de CETTE boîte, nom générique en français (jamais la marque), de préférence parmi : Plaquettes de frein, Disques de frein, Mâchoires de frein, Tambours de frein, Filtre à huile, Filtre à carburant, Filtre à air, Filtre d'habitacle, Bougies d'allumage, Bougies de préchauffage, Courroie, Kit de distribution, Amortisseur, Rotule, Biellette, Balais d'essuie-glace, Ampoule. "" si tu ne le sais pas.
- categorie : une valeur parmi freinage, filtration, moteur, transmission, suspension, carrosserie, vitrage, eclairage, electrique, autre.
- cadre : rectangle [gauche, haut, droite, bas] de la boîte en pourcentage de CETTE image (0 à 100).
- Ne mets une boîte dans "boites" que si tu lis sa référence en entier et avec certitude. Une boîte coupée par le bord de l'image, ou dont la référence est cachée (feutre, autre boîte, reflet) : compte-la seulement dans "illisibles". Ne devine jamais un caractère.
N'invente rien.`;

const CATS = ['freinage', 'filtration', 'moteur', 'transmission', 'suspension', 'carrosserie', 'vitrage', 'eclairage', 'electrique', 'autre'];
const refKey = (r) => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Référence plausible : au moins 4 caractères utiles, pas un numéro de 1 à 4 chiffres (numéro de stock au feutre),
// pas une homologation (90R…), pas un EAN.
function refOk(r) { const k = refKey(r); return k.length >= 4 && k.length <= 30 && !/^\d{1,4}$/.test(k) && !/^(90R|E\d{1,2}90R)/.test(k) && !/^\d{13}$/.test(k); }

function cadre(c) {
  if (!Array.isArray(c) || c.length !== 4) return null;
  const v = c.map(Number); if (!v.every((x) => isFinite(x))) return null;
  const cl = (x) => Math.max(0, Math.min(100, x));
  return [cl(Math.min(v[0], v[2])), cl(Math.min(v[1], v[3])), cl(Math.max(v[0], v[2])), cl(Math.max(v[1], v[3]))];
}

function parse(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  let j = null; try { j = JSON.parse(t); } catch { const m = t.match(/\{[\s\S]*\}/); if (m) { try { j = JSON.parse(m[0]); } catch { j = null; } } }
  const list = Array.isArray(j) ? j : (j && Array.isArray(j.boites) ? j.boites : []);
  const boites = [];
  for (const b of list.slice(0, 80)) {
    if (!b || typeof b !== 'object') continue;
    const reference = String(b.reference || '').trim().slice(0, 40); if (!refOk(reference)) continue;
    boites.push({ reference, marque: String(b.marque || '').trim().slice(0, 40), designation: String(b.designation || '').trim().slice(0, 80),
      categorie: CATS.includes(b.categorie) ? b.categorie : '', cadre: cadre(b.cadre) });
  }
  const type = String((j && j.type_principal) || '').trim().slice(0, 60);
  return { boites, illisibles: Math.max(0, Math.min(200, parseInt(j && j.illisibles, 10) || 0)), type };
}

module.exports = { PROMPT, parse, refOk, refKey };
