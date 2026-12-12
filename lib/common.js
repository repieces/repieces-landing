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
  // Coût d'envoi par palier de poids (TTC), comme Boxtal facture : poids déclaré ≤ max → ce coût.
  // Tarif Boxtal relevé le 12/12/2026 (comparateur, HT ×1,2) : Mondial Relay Points Relais / Colissimo Domicile sans signature.
  // Modifiable dans Admin → Paramètres. Prix payé par l'acheteur = coût du palier + labelMargin (marge Repieces sur l'envoi).
  portGrille: [
    { max: 0.5, relay: 3.77, dom: 9.31 },
    { max: 1, relay: 4.21, dom: 11.26 },
    { max: 2, relay: 5.88, dom: 12.62 },
    { max: 3, relay: 6.25, dom: 13.84 },
    { max: 4, relay: 6.25, dom: 15.1 },
    { max: 5, relay: 11.33, dom: 16.3 },
    { max: 7, relay: 12.43, dom: 18.24 },
    { max: 10, relay: 12.43, dom: 21.84 },
    { max: 15, relay: 19.39, dom: 27.31 },
    { max: 20, relay: 19.51, dom: 33.17 },
  ],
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
// Prix du port payé par l'acheteur. `x` = poids déclaré en kg (nombre) ou, pour l'ancien calcul, une taille S/M/L/XL.
const TAILLE_KG = { S: 1, M: 4, L: 10 };
function portCout(cfg, kg, mode) {
  const g = (Array.isArray(cfg.portGrille) && cfg.portGrille.length ? cfg.portGrille : CFG_DEFAULT.portGrille).slice().sort((a, b) => a.max - b.max);
  const p = g.find((x) => kg <= +x.max + 1e-9);
  if (!p) return null; // au-delà du dernier palier : pas d'envoi
  return +p[mode === 'dom' ? 'dom' : 'relay'] || 0;
}
function shipPrice(cfg, x, mode) {
  if (mode === 'retrait' || x === 'XL') return 0;
  const kg = typeof x === 'number' ? x : TAILLE_KG[x] || TAILLE_KG.M;
  const cout = portCout(cfg, kg, mode);
  if (cout == null) return 0;
  return r2(cout + Math.max(0, +cfg.labelMargin || 0));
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
// Gabarit e-mail Repieces : sobre, style appli (fond gris clair, carte blanche, bouton encre).
// Tableaux + styles en ligne pour Gmail, Outlook, Apple Mail. Pensé pour tenir en mode sombre :
// - Apple Mail / iOS Mail / Outlook.com : vraies couleurs sombres via prefers-color-scheme et [data-ogsc] ;
// - Gmail iOS/Android inverse les couleurs lui-même : aucun bandeau coloré à inverser, logo en image
//   (jamais inversée), bouton encre qui devient un bouton clair, textes neutres qui restent lisibles.
const MAIL_FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MAIL_LOGO = `${APP_URL}/app/icons/icon-192.png`;
const MAIL_CSS = `<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
a{color:inherit}
@media (max-width:480px){.rp-pad{padding-left:22px!important;padding-right:22px!important}.rp-h1{font-size:23px!important}}
@media (prefers-color-scheme:dark){
.rp-bg{background:#000000!important}.rp-card{background:#1C1C1E!important}
.rp-t{color:#F5F5F7!important}.rp-p{color:#E5E5EA!important}.rp-m{color:#98989F!important}
.rp-box{background:#2C2C2E!important}.rp-line{border-color:#38383A!important}
.rp-re{color:#4ADE80!important}.rp-a{color:#C4B5FD!important}
.rp-btn{background:#F5F5F7!important}.rp-btn a{color:#000000!important}
}
[data-ogsc] .rp-bg{background:#000000!important}[data-ogsc] .rp-card{background:#1C1C1E!important}
[data-ogsc] .rp-t{color:#F5F5F7!important}[data-ogsc] .rp-p{color:#E5E5EA!important}[data-ogsc] .rp-m{color:#98989F!important}
[data-ogsc] .rp-box{background:#2C2C2E!important}[data-ogsc] .rp-re{color:#4ADE80!important}[data-ogsc] .rp-a{color:#C4B5FD!important}
[data-ogsb] .rp-btn{background:#F5F5F7!important}[data-ogsc] .rp-btn a{color:#000000!important}
</style>`;
// Bouton principal (une seule action par e-mail, de préférence).
function mailBtn(label, url) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:separate;margin:24px 0 4px"><tr><td class="rp-btn" bgcolor="#1C1C1E" style="background:#1C1C1E;border-radius:999px"><a href="${url}" style="display:inline-block;padding:15px 26px;font:600 16px/1 ${MAIL_FONT};color:#FFFFFF;text-decoration:none;border-radius:999px">${label}</a></td></tr></table>`;
}
// Encadré de détails : lignes [libellé, valeur] (valeurs déjà échappées). last = true met la dernière ligne en gras.
function mailInfo(rows, last) {
  const tr = rows.filter(Boolean).map(([k, v], i, all) => {
    const b = last && i === all.length - 1; const sep = i ? 'border-top:1px solid #E5E5EA;' : '';
    return `<tr><td class="rp-line rp-m" style="${sep}padding:11px 0;font:${b ? 600 : 400} 15px/1.4 ${MAIL_FONT};color:${b ? '#1C1C1E' : '#6C6C70'}">${k}</td><td class="rp-line rp-t" align="right" style="${sep}padding:11px 0 11px 12px;font:${b ? 700 : 500} 15px/1.4 ${MAIL_FONT};color:#1C1C1E;text-align:right">${v}</td></tr>`;
  }).join('');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="rp-box" bgcolor="#F2F2F7" style="border-collapse:separate;background:#F2F2F7;border-radius:14px;margin:18px 0 6px"><tr><td style="padding:4px 16px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">${tr}</table></td></tr></table>`;
}
// Gros code (connexion, retrait en magasin).
function mailCode(code) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="rp-box" bgcolor="#F2F2F7" style="border-collapse:separate;background:#F2F2F7;border-radius:14px;margin:16px 0 18px"><tr><td class="rp-t" align="center" style="padding:20px 10px;font:700 34px/1 ${MAIL_FONT};letter-spacing:10px;color:#1C1C1E">${esc(code)}</td></tr></table>`;
}
// Libellé d'état d'une annonce, pour ne jamais écrire « neuve » sur une pièce d'occasion.
const ETAT_TXT = { 'neuf-emballe': 'pièce jamais montée, emballage d’origine', 'neuf-sans-emballage': 'pièce jamais montée, sans emballage', occasion: 'pièce d’occasion', reconditionne: 'pièce reconditionnée' };
function etatTxt(a) { return ETAT_TXT[a && a.etat] || ''; }
// opts.note === false : pas d'encadré « Paiement protégé » (codes de connexion, e-mails internes).
function mailLayout(title, bodyHtml, preheader, opts) {
  const o = opts || {};
  const pre = esc(preheader || title || '');
  const note = o.note === false ? '' : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:26px"><tr><td class="rp-line rp-m" style="border-top:1px solid #E5E5EA;padding-top:16px;font:14px/1.5 ${MAIL_FONT};color:#6C6C70">
<b class="rp-t" style="color:#1C1C1E">🔒 Paiement protégé.</b> L’argent n’est versé au vendeur qu’après la réception de la pièce par l’acheteur.</td></tr></table>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><meta name="x-apple-disable-message-reformatting"><title>${esc(title)}</title>${MAIL_CSS}</head>
<body class="rp-bg" style="margin:0;padding:0;background:#F2F2F7;-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${pre}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="rp-bg" bgcolor="#F2F2F7" style="border-collapse:collapse;background:#F2F2F7"><tr><td align="center" style="padding:28px 12px 32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;max-width:560px">
<tr><td style="padding:0 6px 18px"><table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse"><tr>
<td style="width:36px;vertical-align:middle"><a href="${APP_URL}" style="text-decoration:none"><img src="${MAIL_LOGO}" width="36" height="36" alt="R" style="display:block;width:36px;height:36px;border:0;border-radius:9px;background:#5B21B6;color:#FFFFFF;font:700 20px/36px ${MAIL_FONT};text-align:center"></a></td>
<td style="padding-left:10px;vertical-align:middle;font:800 21px/1 ${MAIL_FONT};letter-spacing:-.4px"><a href="${APP_URL}" class="rp-t" style="color:#1C1C1E;text-decoration:none"><span class="rp-re" style="color:#5B21B6">RE</span>pieces</a></td>
</tr></table></td></tr>
<tr><td class="rp-card rp-pad" bgcolor="#FFFFFF" style="background:#FFFFFF;border-radius:20px;padding:30px 30px 26px;font:16px/1.55 ${MAIL_FONT};color:#3A3A3C">
<h1 class="rp-t rp-h1" style="margin:0 0 14px;font:700 25px/1.2 ${MAIL_FONT};letter-spacing:-.4px;color:#1C1C1E">${esc(title)}</h1>
<div class="rp-p" style="color:#3A3A3C">${bodyHtml}</div>${note}
</td></tr>
<tr><td class="rp-m" align="center" style="padding:22px 16px 0;font:13px/1.6 ${MAIL_FONT};color:#8E8E93">
<span class="rp-t" style="font-weight:600;color:#3A3A3C">Rien ne se perd, tout se <span class="rp-re" style="color:#5B21B6">RE</span>vend.</span><br>
Pièces auto et moto jamais montées, d’occasion et reconditionnées<br>
<a href="https://repieces.fr" class="rp-a" style="color:#5B21B6;text-decoration:none">repieces.fr</a> · <a href="mailto:contact@repieces.fr" class="rp-a" style="color:#5B21B6;text-decoration:none">contact@repieces.fr</a><br>
<span style="font-size:12px">Vous recevez cet e-mail car vous avez un compte Repieces. Réglez vos e-mails dans l’appli, rubrique Compte.</span>
</td></tr>
</table></td></tr></table></body></html>`;
}
async function sendMail({ to, subject, title, html, text, bcc, replyTo, preheader, note }) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS || !to) return false;
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.hostinger.com', port: Number(process.env.SMTP_PORT || 465), secure: true,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  try {
    await transport.sendMail({ from: `"Repieces" <${process.env.SMTP_USER}>`, to, bcc, replyTo, subject, text: text || subject, html: mailLayout(title || subject, html || '', preheader, { note }) });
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
  getDoc, putDoc, patchDoc, patchDocIf, delDoc, findByPath, loadCfg, fee, commRate, commOf, shipPrice, portCout, isAdminUser, adminPermsOf, adminCan, adminLog, TEAM_PERMS, teamMember, actingSeller, sendMail, mailLayout, mailBtn, mailInfo, mailCode, etatTxt, handler, readRaw };
