// Reçoit le webhook Supabase (INSERT sur public.leads) et envoie un e-mail
// via la boîte contact@repieces.fr (SMTP Hostinger).
// Variables Vercel : LEAD_SECRET, SMTP_USER, SMTP_PASS, NOTIFY_TO (optionnel), SMTP_HOST/SMTP_PORT (optionnels)
const nodemailer = require('nodemailer');

module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  const secret = process.env.LEAD_SECRET;
  if (!secret || req.headers['x-lead-secret'] !== secret) return res.status(401).json({ ok: false });
  if (!process.env.SMTP_PASS || !process.env.SMTP_USER) return res.status(503).json({ ok: false, error: 'SMTP non configuré' });

  let body = req.body || {};
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
  const r = body.record || body;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const rows = [
    ['Profil', r.profil === 'pro' ? 'Professionnel' : 'Particulier'],
    ['Nom', r.nom], ['E-mail', r.email], ['Téléphone', r.tel], ['Ville / CP', r.ville],
    ['Type', r.type], ['Plaque', r.plaque], ['Message / stock', r.message], ['Source', r.source],
    ['Date', r.created_at ? new Date(r.created_at).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' }) : ''],
  ].filter(([, v]) => v);

  const subject = `Repieces — nouvelle inscription ${r.profil === 'pro' ? 'PRO' : 'particulier'} : ${r.nom || r.email || ''}`;
  const text = rows.map(([k, v]) => `${k} : ${v}`).join('\n') + '\n\nVoir toutes les inscriptions : Supabase → Table Editor → leads';
  const html = `<div style="font-family:system-ui,sans-serif;font-size:15px;color:#17152A">
  <h2 style="margin:0 0 12px;color:#5B21B6">Nouvelle inscription sur repieces.fr</h2>
  <table style="border-collapse:collapse">${rows.map(([k, v]) => `<tr><td style="padding:4px 14px 4px 0;color:#6E6C82">${k}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>`).join('')}</table>
  <p style="margin-top:16px;font-size:13px;color:#6E6C82">Répondre à cet e-mail écrit directement à la personne inscrite.</p></div>`;

  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  const to = (process.env.NOTIFY_TO || process.env.SMTP_USER).split(',').map((s) => s.trim()).filter(Boolean);

  try {
    await transport.sendMail({ from: `"Repieces" <${process.env.SMTP_USER}>`, to, replyTo: r.email || undefined, subject, text, html });
    return res.status(200).json({ ok: true });
  } catch (e) {
    console.error('lead-notify mail error:', e && e.message);
    return res.status(500).json({ ok: false, error: String(e && e.message) });
  }
};
