// Outils partagés par les fonctions Vercel (/api/stripe/*).
// Variables d'environnement : SUPABASE_SERVICE_KEY (clé secrète Supabase, jamais côté client),
// STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SMTP_USER/SMTP_PASS (+ SMTP_HOST/SMTP_PORT), APP_URL (optionnel).
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');

const SUPA_URL = process.env.SUPABASE_URL || 'https://pmxbuuenztamtojcnypp.supabase.co';
const APP_URL = (process.env.APP_URL || 'https://app.repieces.fr').replace(/\/$/, '');
const ADMIN_EMAILS = ['contact@repieces.fr', 'espaceauto92000@gmail.com'];
const ALLOWED_ORIGINS = ['https://app.repieces.fr', 'https://repieces.fr', 'https://www.repieces.fr'];

const CFG_DEFAULT = {
  feeRate: 0.05, feeFix: 0.7, commPart: 0.08, commPro: 0.05, lancement: false, labelMargin: 1,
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
function commRate(cfg, type) { if (cfg.lancement) return 0; return type === 'particulier' ? (+cfg.commPart || 0) : (+cfg.commPro || 0); }
function commOf(cfg, prix, type) { return r2(prix * commRate(cfg, type)); }
function shipPrice(cfg, taille, mode) {
  if (mode === 'retrait') return 0;
  const s = (cfg.ship || CFG_DEFAULT.ship)[taille] || CFG_DEFAULT.ship.M;
  return +s[mode === 'dom' ? 'dom' : 'relay'] || 0;
}
function isAdminUser(user, compte) {
  return !!(compte && compte.role === 'admin') || ADMIN_EMAILS.includes(String(user.email || '').toLowerCase());
}

// ---------- e-mails (SMTP contact@repieces.fr) ----------
function mailLayout(title, bodyHtml) {
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#F6F5FB;padding:24px"><div style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;padding:28px;color:#17152A;font-size:15px;line-height:1.5">
  <div style="font-weight:800;font-size:22px;margin-bottom:14px"><span style="color:#5B21B6">RE</span>pieces</div>
  <h2 style="margin:0 0 12px;font-size:19px">${esc(title)}</h2>${bodyHtml}
  <p style="margin-top:22px;font-size:12px;color:#6E6C82">Repieces — la marketplace des pièces auto neuves inutilisées · <a href="https://repieces.fr" style="color:#5B21B6">repieces.fr</a> · <a href="mailto:contact@repieces.fr" style="color:#5B21B6">contact@repieces.fr</a></p></div></div>`;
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
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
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
module.exports = { unitPrice, isVerifiedPro, setRetraitCode, getRetraitCode, SUPA_URL, APP_URL, ADMIN_EMAILS, CFG_DEFAULT, r2, cents, uid, esc, eur, invoiceNo, httpErr, admin, stripeClient, requireUser,
  getDoc, putDoc, patchDoc, delDoc, findByPath, loadCfg, fee, commRate, commOf, shipPrice, isAdminUser, sendMail, handler, readRaw };
