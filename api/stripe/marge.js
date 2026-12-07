// POST /api/stripe/marge — marge de la plateforme Repieces (admin uniquement).
// body.action : 'info' (défaut) → solde Stripe, argent réservé aux commandes en cours, marge virable, calendrier de virement
//               'manuel'        → passe les virements de la plateforme en manuel (sinon Stripe vide le solde chaque jour)
//               'virer' + amount → vire ce montant (≤ marge virable) sur le compte bancaire de la plateforme
// Réservé : commandes payées / expédiées / en litige (total payé, remboursable) + ventes terminées dont le virement vendeur est en attente (net).
const C = require('../../lib/common');

async function rawStripe(method, path, form) {
  const r = await fetch('https://api.stripe.com' + path, {
    method,
    headers: { authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'content-type': 'application/x-www-form-urlencoded' },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw C.httpErr(502, 'Stripe : ' + ((j.error && j.error.message) || r.status));
  return j;
}

async function reserved(sb) {
  const { data, error } = await sb.from('commandes').select('data');
  if (error) throw C.httpErr(500, error.message);
  let enCours = 0, aVerser = 0, nEnCours = 0, nAVerser = 0;
  for (const row of data || []) {
    const o = row.data || {};
    if (o.test) continue;
    if (['payee', 'expediee', 'litige'].includes(o.status)) { enCours += +((o.stripe && o.stripe.amountTotal) || o.total || 0); nEnCours++; }
    else if (o.status === 'terminee' && o.payoutPending) { aVerser += +o.net || 0; nAVerser++; }
  }
  return { enCours: C.r2(enCours), nEnCours, aVerser: C.r2(aVerser), nAVerser, total: C.r2(enCours + aVerser) };
}

async function info(sb, stripe) {
  const bal = await stripe.balance.retrieve();
  const eur = (arr) => C.r2(((arr || []).find((x) => x.currency === 'eur') || { amount: 0 }).amount / 100);
  const disponible = eur(bal.available), enAttente = eur(bal.pending);
  const res = await reserved(sb);
  // L'argent réservé peut encore être « en attente » chez Stripe : seul le surplus doit être retenu sur le disponible.
  const virable = Math.max(0, C.r2(disponible - Math.max(0, res.total - enAttente)));
  let calendrier = null;
  try { const s = await rawStripe('GET', '/v1/balance_settings'); calendrier = (s.payments && s.payments.payouts && s.payments.payouts.schedule && s.payments.payouts.schedule.interval) || null; } catch (_) {}
  return { disponible, enAttente, reserve: res, virable, calendrier, live: /^sk_live_/.test(process.env.STRIPE_SECRET_KEY || '') };
}

module.exports = C.handler(async (req, res) => {
  const sb = C.admin(); const stripe = C.stripeClient();
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  if (!C.adminCan(user, me, 'finance')) throw C.httpErr(403, 'Réservé aux administrateurs « finance ».');
  const b = req.json || {};

  if (b.action === 'manuel') {
    await rawStripe('POST', '/v1/balance_settings', { 'payments[payouts][schedule][interval]': 'manual' });
    await C.adminLog(sb, user, me, 'stripe-virements-manuels', 'stripe', null, {});
    return res.status(200).json(await info(sb, stripe));
  }
  if (b.action === 'virer') {
    const cur = await info(sb, stripe);
    const amount = C.r2(+b.amount || 0);
    if (!(amount >= 1)) throw C.httpErr(400, 'Montant minimum : 1 €.');
    if (amount > cur.virable) throw C.httpErr(409, `Vous pouvez virer au plus ${C.eur(cur.virable)} sans toucher à l’argent des vendeurs.`);
    const p = await stripe.payouts.create({ amount: C.cents(amount), currency: 'eur', description: 'Marge Repieces',
      statement_descriptor: 'REPIECES MARGE', metadata: { by: user.email || user.id } }, { idempotencyKey: `marge_${user.id}_${C.cents(amount)}_${Math.floor(Date.now() / 60000)}` });
    const after = await info(sb, stripe);
    await C.adminLog(sb, user, me, 'virement-marge', 'stripe', p.id, { montant: amount });
    return res.status(200).json({ ...after, payout: { id: p.id, amount, arrival: p.arrival_date } });
  }
  return res.status(200).json(await info(sb, stripe));
});
