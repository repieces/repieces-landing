// Baisse automatique des prix : règles partagées par le serveur (import, édition groupée, tâche quotidienne).
// Règle : prix = max(plancher, départ × (1 − pct)^étape), une étape tous les `jours` jours.
const DAY = 864e5;
const DEFAULT = { pct: 10, jours: 15 };
const r10 = (n) => Math.round(n * 10) / 10; // prix au dixième d'euro (49,40 €)

function prixEtape(b, etape) {
  const p = r10(+b.depart * Math.pow(1 - +b.pct / 100, etape));
  return Math.max(+b.plancher, p);
}

// Construit une règle valide à partir d'une demande (compte, groupe, annonce, import).
// opts : { pct, jours, plancher (montant) | plancherPct (% du prix), on, suspendu }
function regle(prix, opts, ancienne) {
  prix = +prix;
  const pct = Math.min(50, Math.max(1, Math.round(+opts.pct || DEFAULT.pct)));
  const jours = Math.min(90, Math.max(3, Math.round(+opts.jours || DEFAULT.jours)));
  let plancher = opts.plancher != null && opts.plancher !== '' ? +opts.plancher
    : opts.plancherPct ? Math.round(prix * +opts.plancherPct) / 100 : null;
  if (!(plancher > 0)) return { erreur: 'Prix plancher obligatoire' };
  if (plancher > prix) return { erreur: 'Le plancher doit être inférieur au prix' };
  plancher = Math.round(plancher * 100) / 100;
  const now = Date.now();
  const garde = ancienne && ancienne.on && +ancienne.depart === prix && +ancienne.pct === pct && +ancienne.jours === jours && +ancienne.plancher === Math.round(plancher * 100) / 100 && !!ancienne.suspendu === !!opts.suspendu;
  return {
    on: opts.on !== false, suspendu: !!opts.suspendu, pct, jours, plancher,
    depart: garde ? +ancienne.depart : prix,
    etape: garde ? +ancienne.etape || 0 : 0,
    next: garde && ancienne.next ? ancienne.next : now + jours * DAY,
    fini: garde ? !!ancienne.fini : false, majAt: garde && ancienne.majAt ? ancienne.majAt : now,
  };
}

// Prochaines baisses prévues (aperçu) : [{ at, prix }]
function calendrier(b, prixActuel, n = 6) {
  if (!b || !b.on || b.suspendu || b.fini) return [];
  const out = []; let at = +b.next || Date.now() + b.jours * DAY; let last = +prixActuel;
  for (let e = (+b.etape || 0) + 1; out.length < n; e++) {
    const p = prixEtape(b, e);
    if (p >= last - 0.001) break;
    out.push({ at, prix: p }); last = p; at += b.jours * DAY;
    if (p <= +b.plancher) break;
  }
  return out;
}

module.exports = { DAY, DEFAULT, prixEtape, regle, calendrier };
