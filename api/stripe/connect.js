// POST /api/stripe/connect — compte Stripe Express du vendeur (pour recevoir ses virements).
// body.action : 'onboard' (créer / reprendre l'inscription, renvoie une URL Stripe), 'status', 'dashboard'
const C = require('../../lib/common');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin(); const stripe = C.stripeClient();
  const user = await C.requireUser(req, sb);
  const compte = await C.getDoc(sb, 'comptes', user.id);
  if (!compte || !compte.nom) throw C.httpErr(400, 'Complétez votre profil avant d’activer les virements.');
  const action = (req.json && req.json.action) || 'onboard';
  let acctId = compte.stripeAccountId;

  if (action === 'onboard') {
    if (!acctId) {
      const acct = await stripe.accounts.create({
        type: 'express', country: 'FR', email: user.email,
        business_type: compte.type === 'particulier' ? 'individual' : 'company',
        capabilities: { transfers: { requested: true } },
        business_profile: { name: String(compte.nom).slice(0, 100), url: 'https://repieces.fr', product_description: 'Vente de pièces automobiles neuves via la marketplace Repieces', mcc: '5533' },
        metadata: { compteId: compte.id, email: user.email || '' },
      });
      acctId = acct.id;
      await C.patchDoc(sb, 'comptes', compte.id, { stripeAccountId: acctId, stripePayoutsOk: false, stripeDetailsSubmitted: false });
    }
    const link = await stripe.accountLinks.create({ account: acctId, refresh_url: `${C.APP_URL}/?stripe=refresh`, return_url: `${C.APP_URL}/?stripe=return`, type: 'account_onboarding' });
    return res.status(200).json({ url: link.url });
  }

  if (!acctId) return res.status(200).json({ connected: false, stripePayoutsOk: false });
  const acct = await stripe.accounts.retrieve(acctId);
  const st = { stripePayoutsOk: !!acct.payouts_enabled, stripeDetailsSubmitted: !!acct.details_submitted };
  if (st.stripePayoutsOk !== !!compte.stripePayoutsOk || st.stripeDetailsSubmitted !== !!compte.stripeDetailsSubmitted) await C.patchDoc(sb, 'comptes', compte.id, st);
  if (action === 'dashboard') {
    const l = await stripe.accounts.createLoginLink(acctId);
    return res.status(200).json({ url: l.url, connected: true, ...st });
  }
  return res.status(200).json({ connected: true, ...st, due: (acct.requirements && acct.requirements.currently_due) || [] });
});
