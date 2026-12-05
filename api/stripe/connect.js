// POST /api/stripe/connect — compte Stripe du vendeur (Accounts v2, tableau de bord Express) pour recevoir ses virements.
// body.action : 'onboard' (créer / reprendre l'inscription, renvoie une URL Stripe), 'status', 'dashboard'
// Modèle : paiements et transferts distincts ; la plateforme collecte les frais et porte les pertes (« application »).
const C = require('../../lib/common');

const V2_VERSION = process.env.STRIPE_V2_VERSION || '2026-11-18.endive';

async function v2(method, path, body) {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw C.httpErr(503, 'Stripe non configuré');
  const r = await fetch('https://api.stripe.com' + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': V2_VERSION, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = (j && j.error) || {};
    throw C.httpErr(r.status >= 500 ? 502 : 400, 'Stripe : ' + (e.message || e.code || r.status));
  }
  return j;
}

function statusOf(acct) {
  const rc = (acct.configuration && acct.configuration.recipient) || {};
  const tr = (((rc.capabilities || {}).stripe_balance || {}).stripe_transfers) || {};
  const entries = ((acct.requirements || {}).entries) || [];
  const due = entries.filter((x) => !x.minimum_deadline || x.minimum_deadline.status !== 'eventually_due').map((x) => x.description || (x.awaiting_action_from || '')).filter(Boolean);
  return { stripePayoutsOk: tr.status === 'active', stripeDetailsSubmitted: entries.length === 0 || tr.status === 'active', due };
}

module.exports = C.handler(async (req, res) => {
  const sb = C.admin(); const stripe = C.stripeClient();
  const user = await C.requireUser(req, sb);
  const compte = await C.getDoc(sb, 'comptes', user.id);
  if (!compte || !compte.nom) throw C.httpErr(400, 'Complétez votre profil avant d’activer les virements.');
  const action = (req.json && req.json.action) || 'onboard';
  let acctId = compte.stripeAccountId;

  if (action === 'onboard') {
    if (!acctId) {
      const acct = await v2('POST', '/v2/core/accounts', {
        display_name: String(compte.nom).slice(0, 100),
        contact_email: user.email,
        identity: { country: 'FR', entity_type: compte.type === 'particulier' ? 'individual' : 'company' },
        dashboard: 'express',
        defaults: { responsibilities: { fees_collector: 'application', losses_collector: 'application' } },
        configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } } },
        metadata: { compteId: compte.id, email: user.email || '' },
      });
      acctId = acct.id;
      await C.patchDoc(sb, 'comptes', compte.id, { stripeAccountId: acctId, stripePayoutsOk: false, stripeDetailsSubmitted: false });
    }
    const link = await v2('POST', '/v2/core/account_links', {
      account: acctId,
      use_case: { type: 'account_onboarding', account_onboarding: { configurations: ['recipient'], refresh_url: `${C.APP_URL}/?stripe=refresh`, return_url: `${C.APP_URL}/?stripe=return` } },
    });
    return res.status(200).json({ url: link.url });
  }

  if (!acctId) return res.status(200).json({ connected: false, stripePayoutsOk: false });
  const acct = await v2('GET', `/v2/core/accounts/${encodeURIComponent(acctId)}?include=configuration.recipient&include=requirements`);
  const { due, ...st } = statusOf(acct);
  if (st.stripePayoutsOk !== !!compte.stripePayoutsOk || st.stripeDetailsSubmitted !== !!compte.stripeDetailsSubmitted) await C.patchDoc(sb, 'comptes', compte.id, st);
  if (action === 'dashboard') {
    const l = await stripe.accounts.createLoginLink(acctId);
    return res.status(200).json({ url: l.url, connected: true, ...st });
  }
  return res.status(200).json({ connected: true, ...st, due });
});
