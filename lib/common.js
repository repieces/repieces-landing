// Outils partagés par les fonctions Vercel (/api/stripe/*).
// Variables d'environnement : SUPABASE_SERVICE_KEY (clé secrète Supabase, jamais côté client),
// STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SMTP_USER/SMTP_PASS (+ SMTP_HOST/SMTP_PORT), APP_URL (optionnel).
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

const SUPA_URL = process.env.SUPABASE_URL || 'https://pmxbuuenztamtojcnypp.supabase.co';
const APP_URL = (process.env.APP_URL || 'https://app.repieces.fr').replace(/\/$/, '');
const ADMIN_EMAILS = ['contact@repieces.fr'];
const ALLOWED_ORIGINS = ['https://app.repieces.fr', 'https://repieces.fr', 'https://www.repieces.fr'];

const CFG_DEFAULT = {
  feeRate: 0.05, feeFix: 0.7, commPart: 0.08, commPro: 0.05, labelMargin: 1,
  ship: { S: { dom: 6.9, relay: 4.49 }, M: { dom: 8.9, relay: 5.49 }, L: { dom: 12.9, relay: 8.99 } },
  paiementsActifs: false,
};

const r2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(n * 100);
const uid = (p = 'r') => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const eur = (n) => (Math.round(n * 100) / 100).toFixed(2).replace('.', ',') + ' €';
const invoiceNo = (c) => 'RP-' + new Date(c.createdAt || Date.now()).getFullYear() + '-' + String(c.id).slice(1, 9).toUpperCase();

function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }

function admin() {
  const key = process.env.SUPABASE_SERVICE_KEY;
  if (!key) throw httpErr(503, 'Serveur non configuré (SUPABASE_SERVICE_KEY manquante)');
  return createClient(SUPA_URL, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}
function stripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw httpErr(503, 'Paiement non configuré (STRIPE_SECRET_KEY manquante)');
  return require('stripe')(key, { maxNetworkRetries: 2 });
}

const SUPA_PUBLISHABLE = process.env.SUPABASE_PUBLISHABLE_KEY || 'sb_publishable_B2Erb3n8A7Yi5E2_G5cztA_L-HZl2km';
async function requireUser(req) {
  const h = req.headers.authorization || '';
  const tok = h.replace(/^Bearer\s+/i, '').trim();
  if (!tok) throw httpErr(401, 'Connexion requise');
  // Vérification du jeton utilisateur avec la clé publique (indépendante de la clé secrète)
  const pub = createClient(SUPA_URL, SUPA_PUBLISHABLE, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  const { data, error } = await pub.auth.getUser(tok);
  if (error || !data || !data.user) throw httpErr(401, 'Session expirée : reconnectez-vous' + (error ? ` (${error.status || ''} ${error.message || ''})` : ''));
  // niveau d'authentification de la session (aal2 = validée par code 2FA), lu dans le jeton déjà vérifié
  let aal = 'aal1'; try { aal = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString()).aal || 'aal1'; } catch (_) {}
  data.user.aal = aal;
  return data.user;
}

async function getDoc(sb, col, id) {
  const { data, error } = await sb.from(col).select('id,owner,data').eq('id', id).maybeSingle();
  if (error) throw httpErr(500, error.message);
  return data ? { ...(data.data || {}), id: data.id, _owner: data.owner } : null;
}
async function putDoc(sb, col, id, owner, doc) {
  const { _owner, ...d } = doc;
  const { error } = await sb.from(col).upsert({ id, owner, data: { ...d, id } });
  if (error) throw httpErr(500, error.message);
  return { ...d, id };
}
async function patchDoc(sb, col, id, patch) {
  const cur = await getDoc(sb, col, id);
  if (!cur) throw httpErr(404, col + ' introuvable');
  const { _owner, ...d } = cur;
  const next = { ...d, ...patch, id };
  const { error } = await sb.from(col).update({ data: next }).eq('id', id);
  if (error) throw httpErr(500, error.message);
  return next;
}
// Mise à jour atomique : n'écrit que si la commande est encore au statut attendu (compare-and-set sur data->>status).
// Renvoie le document modifié, ou null si un autre traitement est passé avant (webhook rejoué, double clic, tâche planifiée).
async function patchDocIf(sb, col, id, expectStatus, patch) {
  const cur = await getDoc(sb, col, id);
  if (!cur || cur.status !== expectStatus) return null;
  const { _owner, ...d } = cur;
  const next = { ...d, ...patch, id };
  const { data, error } = await sb.from(col).update({ data: next }).eq('id', id).eq('data->>status', expectStatus).select('id');
  if (error) throw httpErr(500, error.message);
  return data && data.length ? next : null;
}
async function delDoc(sb, col, id) {
  const { error } = await sb.from(col).delete().eq('id', id);
  if (error) throw httpErr(500, error.message);
}
async function findByPath(sb, col, path, value) {
  const { data, error } = await sb.from(col).select('id,owner,data').eq(path, value).limit(1);
  if (error) throw httpErr(500, error.message);
  const r = data && data[0];
  return r ? { ...(r.data || {}), id: r.id, _owner: r.owner } : null;
}
async function loadCfg(sb) {
  const { data } = await sb.from('config').select('value').eq('key', 'app').maybeSingle();
  return { ...CFG_DEFAULT, ...((data && data.value) || {}) };
}

function fee(cfg, p) { return r2(p * (+cfg.feeRate || 0) + (+cfg.feeFix || 0)); }
// Pas d'offre de lancement à 0 % (règle métier) : l'ancien réglage « lancement » est ignoré.
function commRate(cfg, type) { return type === 'particulier' ? (+cfg.commPart || 0) : (+cfg.commPro || 0); }
function commOf(cfg, prix, type) { return r2(prix * commRate(cfg, type)); }
// Pièce encombrante (XL) ou vitrage : remise en main propre uniquement, jamais expédiée.
function pickupOnly(a) { return !!a && (a.taille === 'XL' || a.cat === 'vitrage'); }
function shipPrice(cfg, taille, mode) {
  if (mode === 'retrait' || taille === 'XL') return 0;
  const s = (cfg.ship || CFG_DEFAULT.ship)[taille] || CFG_DEFAULT.ship.M;
  return +s[mode === 'dom' ? 'dom' : 'relay'] || 0;
}
function isAdminUser(user, compte) {
  const adm = !!(compte && compte.role === 'admin') || ADMIN_EMAILS.includes(String(user.email || '').toLowerCase());
  // 2FA activée sur le compte : droits admin seulement dans une session validée par code
  if (adm && compte && compte.mfa === true && user.aal !== 'aal2') return false;
  return adm;
}
// Droits admin par domaine : owner (tout), support, catalogue, finance. adminPerms absent = owner.
function adminPermsOf(user, compte) {
  if (!isAdminUser(user, compte)) return [];
  return Array.isArray(compte && compte.adminPerms) ? compte.adminPerms : ['owner'];
}
function adminCan(user, compte, perm) { const p = adminPermsOf(user, compte); return p.includes('owner') || p.includes(perm); }
// Journal des actions administratives (table admin_log, en lecture seule pour les admins)
async function adminLog(sb, user, compte, action, cible, cibleId, details) {
  try { await sb.from('admin_log').insert({ actor: user.id, actor_nom: (compte && compte.nom) || user.email || '', action, cible, cible_id: cibleId == null ? null : String(cibleId), details: details || {} }); } catch (_) { /* le journal ne bloque jamais l'action */ }
}

// ---------- e-mails (SMTP contact@repieces.fr) ----------
// Gabarit e-mail Repieces (direction « Circulaire ») : tableaux + styles en ligne pour Gmail, Outlook, Apple Mail.
const LOGO_MARK = '<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr><td style="width:34px;height:34px;background:#ffffff;border-radius:10px;text-align:center;vertical-align:middle;font:800 20px/34px Arial,sans-serif;color:#5B21B6">R</td><td style="padding-left:10px;font:800 22px/1 Arial,Helvetica,sans-serif;letter-spacing:-.5px;color:#ffffff"><span style="color:#4ADE80">RE</span>pieces</td></tr></table>';
function mailBtn(label, url) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:22px 0 6px"><tr><td style="background:#5B21B6;border-radius:12px"><a href="${url}" style="display:inline-block;padding:14px 22px;font:700 15px/1 Arial,Helvetica,sans-serif;color:#ffffff;text-decoration:none">${label}</a></td></tr></table>`;
}
function mailLayout(title, bodyHtml, preheader) {
  const pre = esc(preheader || title || '');
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#F1ECFB">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#F1ECFB">${pre}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;background:#F1ECFB"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:580px">
<tr><td style="background:#5B21B6;border-radius:18px 18px 0 0;padding:22px 28px">${LOGO_MARK}</td></tr>
<tr><td style="background:#ffffff;padding:28px 28px 8px;font:15px/1.6 Arial,Helvetica,sans-serif;color:#17152A">
<h1 style="margin:0 0 14px;font:800 22px/1.25 Arial,Helvetica,sans-serif;letter-spacing:-.3px;color:#17152A">${esc(title)}</h1>
${bodyHtml}
</td></tr>
<tr><td style="background:#ffffff;padding:6px 28px 26px;border-radius:0 0 18px 18px;font:13px/1.5 Arial,Helvetica,sans-serif;color:#55536A">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:14px"><tr><td style="border-top:1px solid #E7E6EF;padding-top:14px">
<b style="color:#5B21B6">Paiement protégé</b> : l’argent n’est versé au vendeur qu’après la réception de la pièce.
</td></tr></table>
</td></tr>
<tr><td align="center" style="padding:18px 12px 6px;font:12px/1.6 Arial,Helvetica,sans-serif;color:#6E6C82">
<b style="color:#17152A">Rien ne se perd, tout se <span style="color:#5B21B6">RE</span>vend.</b><br>
Repieces · pièces auto neuves, jamais montées · <a href="https://repieces.fr" style="color:#5B21B6">repieces.fr</a> · <a href="mailto:contact@repieces.fr" style="color:#5B21B6">contact@repieces.fr</a><br>
Vous recevez cet e-mail car vous avez un compte Repieces. Réglez vos e-mails dans l’appli, rubrique Compte.
</td></tr>
</table></td></tr></table></body></html>`;
}
async function sendMail({ to, subject, title, html, text, bcc, replyTo }) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS || !to) return false;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com', port: Number(process.env.SMTP_PORT || 465), secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  try {
    await transport.sendMail({ from: `"Repieces" <${process.env.SMTP_USER}>`, to, bcc, replyTo, subject, text: text || subject, html: mailLayout(title || subject, html || '') });
    return true;
  } catch (e) { console.error('mail error', e && e.message); return false; }
}

// ---------- plomberie HTTP ----------
function cors(req, res) {
  const o = req.headers.origin || '';
  if (ALLOWED_ORIGINS.includes(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Repieces-Shop');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
}
// ---------- comptes collaborateurs ----------
// Un employé connecté agit pour un compte magasin s'il envoie l'en-tête X-Repieces-Shop et qu'il en est membre actif
// avec le droit demandé. Sans en-tête : il agit pour lui-même. Jamais pour l'argent (virements, Stripe, factures).
const TEAM_PERMS = { gestion: ['annonces', 'commandes', 'messages'], vendeur: ['annonces', 'messages'], expedition: ['commandes', 'messages'] };
async function teamMember(sb, shopId, uid) {
  const { data } = await sb.from('membres').select('id,data').eq('data->>shopId', String(shopId)).eq('data->>uid', String(uid)).eq('data->>statut', 'actif').limit(1);
  return data && data[0] ? { id: data[0].id, ...data[0].data } : null;
}
async function actingSeller(req, sb, user, perm) {
  const shop = String((req.headers && req.headers['x-repieces-shop']) || '').trim();
  if (!shop || shop === user.id) return user.id;
  const m = await teamMember(sb, shop, user.id);
  if (!m || !(TEAM_PERMS[m.role] || []).includes(perm)) throw httpErr(403, 'Votre rôle dans ce magasin ne permet pas cette action.');
  return shop;
}

function handler(fn) {
  return async (req, res) => {
    cors(req, res);
    if (req.method === 'OPTIONS') return res.status(204).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Méthode non autorisée' });
    try {
      let body = req.body || {};
      if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
      req.json = body;
      await fn(req, res);
    } catch (e) {
      const status = e.status || (e.type && /Stripe/.test(e.type) ? 402 : 500);
      if (status >= 500) console.error(e);
      res.status(status).json({ error: e.message || 'Erreur serveur' });
    }
  };
}
function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}

// Prix unitaire d'une annonce pour une quantité : paliers dégressifs [{min, pct}] appliqués au prix de base.
function unitPrice(a, qty) {
  const base = +a.prix || 0; let pct = 0;
  for (const p of (Array.isArray(a.paliers) ? a.paliers : [])) if (qty >= (+p.min || Infinity) && (+p.pct || 0) > pct) pct = Math.min(80, +p.pct);
  return r2(base * (1 - pct / 100));
}
function isVerifiedPro(c) { return !!c && c.type && c.type !== 'particulier' && (c.kyc === 'verified' || c.proVerifie === true); }
async function setRetraitCode(sb, orderId, buyerId) {
  const code = String(require('crypto').randomInt(1000, 10000));
  await sb.from('vehicules').upsert({ id: 'retrait:' + orderId, data: { code, buyerId } });
  return code;
}
async function getRetraitCode(sb, o) {
  if (o.codeRetrait) return String(o.codeRetrait); // anciennes commandes
  const { data } = await sb.from('vehicules').select('data').eq('id', 'retrait:' + o.id).maybeSingle();
  return data && data.data ? String(data.data.code) : null;
}
module.exports = { pickupOnly, unitPrice, isVerifiedPro, setRetraitCode, getRetraitCode, SUPA_URL, APP_URL, ADMIN_EMAILS, CFG_DEFAULT, r2, cents, uid, esc, eur, invoiceNo, httpErr, admin, stripeClient, requireUser,
  getDoc, putDoc, patchDoc, patchDocIf, delDoc, findByPath, loadCfg, fee, commRate, commOf, shipPrice, isAdminUser, adminPermsOf, adminCan, adminLog, TEAM_PERMS, teamMember, actingSeller, sendMail, mailLayout, mailBtn, handler, readRaw };
