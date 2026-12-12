// Tâche quotidienne (Vercel Cron) : règles de séquestre automatiques.
//  1. Fonds libérés au vendeur 3 jours après la livraison du colis sans réclamation (CGV § paiement).
//  2. Rappel au vendeur 3 jours après le paiement si la commande n'est pas expédiée.
//  3. Commande annulée et remboursée si elle n'est pas expédiée 5 jours après le paiement.
// Sûre si elle tourne deux fois : chaque changement de statut est atomique, les rappels sont verrouillés.
// ?dry=1 : liste ce qui serait fait, sans rien faire. Interrupteurs dans la config (table config, clé app) :
// autoLiberation: false et/ou autoAnnulation: false pour suspendre une règle sans redéployer.
const C = require('../../lib/common');
const P = require('../../lib/paiement');

const MAX_ACTIONS = 50;

async function parStatut(sb, status) {
  const { data, error } = await sb.from('commandes').select('id,data').eq('data->>status', status).limit(2000);
  if (error) throw C.httpErr(500, error.message);
  return (data || []).map((r) => ({ ...r.data, id: r.id }));
}

// Pur : ce qu'il faut faire à l'instant `now` (testé à part).
function aFaire(expediees, payees, now) {
  const liberer = expediees.filter((o) => !o.test && o.livreAt && now - +o.livreAt >= P.DELAI_LIBERATION);
  const nonExp = payees.filter((o) => o.mode !== 'retrait' && !o.expedieAt && o.paidAt);
  const annuler = nonExp.filter((o) => now - +o.paidAt >= P.DELAI_ANNULATION);
  const rappeler = nonExp.filter((o) => now - +o.paidAt >= P.DELAI_RAPPEL && now - +o.paidAt < P.DELAI_ANNULATION);
  return { liberer: liberer.slice(0, MAX_ACTIONS), annuler: annuler.slice(0, MAX_ACTIONS), rappeler: rappeler.slice(0, MAX_ACTIONS) };
}

async function run(req, res) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'non autorisé' });
  const dry = !!(req.query && (req.query.dry === '1' || req.query.dry === 'true'));
  const sb = C.admin();
  const cfg = await C.loadCfg(sb);
  const now = Date.now();
  const plan = aFaire(await parStatut(sb, 'expediee'), await parStatut(sb, 'payee'), now);
  if (cfg.autoLiberation === false) plan.liberer = [];
  if (cfg.autoAnnulation === false) { plan.annuler = []; plan.rappeler = []; }
  const ids = (l) => l.map((o) => C.invoiceNo(o));
  if (dry) return res.status(200).json({ dry: true, liberer: ids(plan.liberer), annuler: ids(plan.annuler), rappeler: ids(plan.rappeler) });

  const fait = { liberees: [], enAttente: [], annulees: [], rappels: 0, erreurs: [] };
  for (const o of plan.liberer) {
    try { const u = await P.liberer(sb, o, 'auto'); if (u) (u.payoutPending ? fait.enAttente : fait.liberees).push(`${C.invoiceNo(o)} (${C.eur(o.net || 0)}${u.payoutPending ? ' : ' + (u.payoutError || '') : ''})`); }
    catch (e) { fait.erreurs.push(`${C.invoiceNo(o)} libération : ${e.message}`); }
  }
  for (const o of plan.annuler) {
    try { const u = await P.annulerNonExpediee(sb, o); if (u) fait.annulees.push(`${C.invoiceNo(o)} (${C.eur(o.total || 0)}${u.refundError ? ' — remboursement échoué' : ''})`); }
    catch (e) { fait.erreurs.push(`${C.invoiceNo(o)} annulation : ${e.message}`); }
  }
  for (const o of plan.rappeler) {
    try {
      if (!(await P.premiereFois(sb, `rappel-expedition:${o.id}`))) continue;
      const seller = await C.getDoc(sb, 'comptes', o.sellerId);
      if (seller && seller.email && await C.sendMail({ to: seller.email, subject: `Rappel : expédiez la commande ${C.invoiceNo(o)}`, title: 'Votre colis n’est pas encore parti',
        html: `<p>La commande « ${C.esc(o.titre)} » a été payée il y a 3 jours et n’est pas encore expédiée. Sans expédition <b>sous 2 jours</b>, elle sera annulée et l’acheteur remboursé.</p>${C.mailBtn('Voir la commande', `${C.APP_URL}/#commandes`)}` })) fait.rappels++;
    } catch (e) { fait.erreurs.push(`${C.invoiceNo(o)} rappel : ${e.message}`); }
  }

  if (fait.liberees.length || fait.enAttente.length || fait.annulees.length || fait.erreurs.length) {
    const li = (t, l) => (l.length ? `<p><b>${t}</b></p><ul>${l.map((x) => `<li>${C.esc(x)}</li>`).join('')}</ul>` : '');
    await C.sendMail({ to: P.ADMIN_TO(), note: false, subject: `Séquestre du jour : ${fait.liberees.length} libérée(s), ${fait.annulees.length} annulée(s)`, title: 'Règles de séquestre appliquées',
      html: li('Fonds libérés (3 jours après livraison)', fait.liberees) + li('Clôturées, virement en attente', fait.enAttente) + li('Annulées et remboursées (non expédiées sous 5 jours)', fait.annulees) + li('Erreurs', fait.erreurs) + `<p>${fait.rappels} rappel(s) d’expédition envoyé(s).</p>` });
  }
  return res.status(200).json({ ok: true, ...fait });
}

module.exports = async (req, res) => {
  try { return await run(req, res); } catch (e) { console.error('cron paiements', e); return res.status(e.status || 500).json({ error: e.message }); }
};
module.exports.aFaire = aFaire;
