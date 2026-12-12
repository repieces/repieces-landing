// Hook « Send Email » de Supabase Auth : Supabase nous envoie les données du mail
// (code à 6 chiffres, type d'action) et nous l'envoyons via contact@repieces.fr.
// Variables Vercel : SEND_EMAIL_HOOK_SECRET (v1,whsec_...), SMTP_USER, SMTP_PASS, SMTP_HOST, SMTP_PORT
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { mailLayout, mailCode } = require('../lib/common');

function readRaw(req) {
  return new Promise((resolve, reject) => {
    if (typeof req.body === 'string') return resolve(req.body);
    if (Buffer.isBuffer(req.body)) return resolve(req.body.toString('utf8'));
    if (req.body && typeof req.body === 'object' && req.readableEnded) return resolve(JSON.stringify(req.body));
    let data = ''; req.setEncoding('utf8');
    req.on('data', (c) => { data += c; }); req.on('end', () => resolve(data)); req.on('error', reject);
  });
}

// Standard Webhooks : signature = base64(HMAC_SHA256(secret, `${id}.${timestamp}.${payload}`))
function verify(raw, headers, secretHeader) {
  const id = headers['webhook-id'], ts = headers['webhook-timestamp'], sig = headers['webhook-signature'];
  if (!id || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const secrets = String(secretHeader).split(' ').map((s) => s.replace(/^v1,/, '').replace(/^whsec_/, ''));
  const expected = secrets.map((s) => crypto.createHmac('sha256', Buffer.from(s, 'base64')).update(`${id}.${ts}.${raw}`).digest('base64'));
  return String(sig).split(' ').some((part) => {
    const [, v] = part.split(',');
    return expected.some((e) => v && e.length === v.length && crypto.timingSafeEqual(Buffer.from(e), Buffer.from(v)));
  });
}

const T = {
  signup:        { s: 'Votre code Repieces : {code}',           h: 'Bienvenue sur Repieces', p: 'Voici votre code pour confirmer votre adresse e-mail :' },
  magiclink:     { s: 'Votre code de connexion Repieces : {code}', h: 'Connexion à Repieces',  p: 'Voici votre code de connexion :' },
  recovery:      { s: 'Votre code pour changer de mot de passe : {code}', h: 'Mot de passe oublié', p: 'Voici votre code pour définir un nouveau mot de passe :' },
  email_change:  { s: 'Votre code pour confirmer votre adresse : {code}', h: 'Changement d’adresse e-mail', p: 'Voici votre code pour confirmer votre nouvelle adresse :' },
  reauthentication: { s: 'Votre code de vérification Repieces : {code}', h: 'Vérification', p: 'Voici votre code de vérification :' },
  invite:        { s: 'Votre invitation Repieces : code {code}',           h: 'Invitation',          p: 'Voici votre code pour créer votre compte :' },
};

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method' });
  const secret = process.env.SEND_EMAIL_HOOK_SECRET;
  if (!secret) return res.status(500).json({ error: 'hook secret manquant' });
  let raw;
  try { raw = await readRaw(req); } catch (e) { return res.status(400).json({ error: 'body' }); }
  if (!verify(raw, req.headers, secret)) return res.status(401).json({ error: 'signature invalide' });

  let payload; try { payload = JSON.parse(raw); } catch (e) { return res.status(400).json({ error: 'json' }); }
  const user = payload.user || {}, d = payload.email_data || {};
  const type = d.email_action_type || 'signup';
  const code = d.token || '';
  const to = type === 'email_change' && d.new_email ? d.new_email : user.email;
  const tpl = T[type] || T.signup;
  const subject = tpl.s.replace('{code}', code);
  const nom = (user.user_metadata && user.user_metadata.nom) || '';

  const html = mailLayout(`${tpl.h}${nom ? ', ' + nom : ''}`, `<p style="margin:0">${tpl.p}</p>
  ${mailCode(code)}
  <p class="rp-m" style="margin:0;font-size:14px;color:#6C6C70">Ce code est valable 1 heure. Si vous n’êtes pas à l’origine de cette demande, ignorez simplement ce message.</p>`, subject, { note: false });
  const text = `${tpl.h}${nom ? ', ' + nom : ''}\n\n${tpl.p}\n\n${code}\n\nCe code est valable 1 heure. Si vous n'êtes pas à l'origine de cette demande, ignorez ce message.\n\nRepieces — repieces.fr — contact@repieces.fr`;

  if (!process.env.SMTP_PASS) return res.status(500).json({ error: 'SMTP non configuré' });
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com', port: Number(process.env.SMTP_PORT || 465), secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  try {
    await transport.sendMail({ from: `"Repieces" <${process.env.SMTP_USER}>`, to, subject, text, html });
    return res.status(200).json({});
  } catch (e) {
    console.error('auth-email error:', e && e.message);
    return res.status(500).json({ error: { http_code: 500, message: String(e && e.message) } });
  }
};

function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// Vercel : on lit le corps brut nous-mêmes pour vérifier la signature.
module.exports.config = { api: { bodyParser: false } };
