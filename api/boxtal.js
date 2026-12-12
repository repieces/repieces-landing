// Boxtal API v3 — points relais, étiquettes d'expédition, suivi.
// POST /api/boxtal { action: 'relais', cp, ville? }           → points relais Mondial Relay autour du code postal (public)
// POST /api/boxtal { action: 'label', orderId }                → crée l'envoi Boxtal (vendeur de la commande ou admin)
// POST /api/boxtal?route=webhook                               → événements Boxtal DOCUMENT_CREATED / TRACKING_CHANGED
// Variables : BOXTAL_ACCESS_KEY, BOXTAL_SECRET_KEY, BOXTAL_ENV ('prod' par défaut, 'test' = api.boxtal.build),
//             BOXTAL_LABELS ('on' pour autoriser la création d'envois facturés). Webhooks : action 'subscribe' (admin).
const crypto = require('crypto');
const C = require('../lib/common');
const CX = require('../lib/ciblex');

const BASE = process.env.BOXTAL_ENV === 'test' ? 'https://api.boxtal.build' : 'https://api.boxtal.com';
const OFFERS = { relay: 'MONR-CpourToi', dom: 'POFR-ColissimoAccess' };
const PARCEL = { S: { length: 25, width: 20, height: 10, weight: 1 }, M: { length: 40, width: 30, height: 20, weight: 4 }, L: { length: 60, width: 40, height: 40, weight: 10 } };
const DAYS = ['MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY', 'SUNDAY'];
const DAYS_FR = ['lun', 'mar', 'mer', 'jeu', 'ven', 'sam', 'dim'];

function auth() {
  const a = process.env.BOXTAL_ACCESS_KEY, s = process.env.BOXTAL_SECRET_KEY;
  if (!a || !s) throw C.httpErr(503, 'Boxtal non configuré');
  return 'Basic ' + Buffer.from(`${a.trim()}:${s.trim()}`).toString('base64');
}
let TOKEN = null;
async function bearer() {
  if (TOKEN && TOKEN.exp > Date.now() + 60000) return TOKEN.v;
  const r = await fetch(BASE + '/iam/account-app/token', { method: 'POST', headers: { Authorization: auth(), Accept: 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.accessToken) throw C.httpErr(502, 'Boxtal : authentification refusée (' + r.status + ') — vérifiez BOXTAL_ACCESS_KEY / BOXTAL_SECRET_KEY');
  TOKEN = { v: j.accessToken, exp: Date.now() + (Number(j.expiresIn) || 3600) * 1000 };
  return TOKEN.v;
}
async function bx(method, path, body) {
  const r = await fetch(BASE + path, { method, headers: { Authorization: 'Bearer ' + await bearer(), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (_) { j = { raw: t.slice(0, 300) }; }
  if (!r.ok) {
    const det = (e) => { if (!e || typeof e !== 'object') return String(e); const f = e.field || e.path || e.propertyPath || e.property || e.target || ''; const d = e.message || e.detail || e.description || ''; const sub = e.violations || e.details || e.errors || e.fieldErrors || e.context; return [e.code, f, d, sub ? JSON.stringify(sub).slice(0, 400) : ''].filter(Boolean).join(' · '); };
    const list = Array.isArray(j.errors) ? j.errors : Array.isArray(j) ? j : null;
    let msg = (list && list.map(det).join(' ; ')) || [j.message, j.detail, j.violations && JSON.stringify(j.violations).slice(0, 400)].filter(Boolean).join(' · ') || j.error || j.raw || r.status;
    if (String(msg).length < 60) msg += ' — ' + t.replace(/\s+/g, ' ').slice(0, 500);
    console.error('boxtal', method, path, r.status, t.slice(0, 1500));
    throw C.httpErr(r.status === 401 || r.status === 403 ? 502 : 400, 'Boxtal : ' + msg);
  }
  return j;
}

function hours(od) {
  if (!od) return '';
  const today = (new Date().getDay() + 6) % 7;
  const p = od[DAYS[today]] || [];
  if (!p.length) return 'fermé aujourd’hui';
  return 'aujourd’hui ' + p.map((x) => `${x.openingTime}–${x.closingTime}`).join(', ');
}
function week(od) {
  if (!od) return [];
  return DAYS.map((d, i) => `${DAYS_FR[i]} ${(od[d] || []).map((x) => `${x.openingTime}-${x.closingTime}`).join(', ') || 'fermé'}`);
}

async function relais(req) {
  const b = req.json || {};
  const cp = String(b.cp || '').trim();
  if (!/^\d{5}$/.test(cp)) throw C.httpErr(400, 'Code postal invalide');
  const q = new URLSearchParams({ postalCode: cp, countryIsoCode: 'FR' });
  if (b.ville) q.set('city', String(b.ville).slice(0, 60));
  q.append('searchNetworks', 'MONR_NETWORK');
  const j = await bx('GET', '/shipping/v3.2/parcel-point-by-network?' + q.toString());
  const list = (j.content || j.nearbyParcelPoints || j || []);
  const arr = Array.isArray(list) ? list : (list.nearbyParcelPoints || []);
  const out = arr.slice(0, 10).map((x) => {
    const p = x.parcelPoint || x; const l = p.location || {};
    return { id: String(p.code), nom: p.name, adr: `${[l.number, l.street].filter(Boolean).join(' ')}, ${l.postalCode || ''} ${l.city || ''}`.trim(),
      cp: l.postalCode || '', ville: l.city || '', dist: x.distanceFromSearchLocation != null ? (x.distanceFromSearchLocation / 1000).toFixed(1) : '', h: hours(p.openingDays), semaine: week(p.openingDays),
      lat: l.position && l.position.latitude, lng: l.position && l.position.longitude, reseau: 'MONR' };
  });
  return { relais: out };
}

function relayDest(o, buyer) {
  const rl = o.relais || {}; const adr = String(rl.adr || '');
  const m = adr.match(/(\d{5})\s+([^,]+)\s*$/);
  const rue = adr.split(',')[0].trim() || 'Point relais';
  return { type: 'RESIDENTIAL', contact: { ...splitName(o.acheteurNom || (buyer && buyer.nom)), email: (buyer && buyer.email) || 'contact@repieces.fr', phone: phone(buyer && buyer.tel) },
    location: { ...parseAdr(rue), postalCode: rl.cp || (m && m[1]) || '', city: rl.ville || (m && m[2].trim()) || '', countryIsoCode: 'FR' } };
}
function splitName(n) { const p = String(n || '').trim().split(/\s+/); return { firstName: p[0] || 'Client', lastName: p.slice(1).join(' ') || p[0] || 'Repieces' }; }
function phone(t) { const d = String(t || '').replace(/[^\d+]/g, ''); return d.startsWith('0') ? '+33' + d.slice(1) : (d || '+33100000000'); }
function parseAdr(s) { const v = String(s || '').trim(); const m = v.match(/^(\d+(?:\s*[-/]\s*\d+)?\s*(?:bis|ter|b|t)?)[,\s]+(.*)$/i); return m && m[2] ? { number: m[1].replace(/\s+/g, ''), street: m[2].trim() } : { street: v || 'Adresse' }; }

let CONTENT = null;
async function contentId() {
  if (CONTENT) return CONTENT;
  const j = await bx('GET', '/shipping/v3.1/content-category?language=fr');
  const list = (j.content || j.categories || j || []);
  const arr = Array.isArray(list) ? list : [];
  const pick = arr.find((c) => /pi[eè]ces? (d[ée]tach|auto)|automobile|v[ée]hicule/i.test(c.label || c.description || c.name || '')) || arr[0];
  CONTENT = pick ? String(pick.id || pick.code) : 'content:v1:40110';
  return CONTENT;
}

// Renvoie le PDF de l'étiquette (base64) pour un téléchargement direct sans quitter l'appli.
async function labelPdf(req, sb) {
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  const o = await C.getDoc(sb, 'commandes', String((req.json && req.json.orderId) || ''));
  if (!o) throw C.httpErr(404, 'Commande introuvable');
  const sid = await C.actingSeller(req, sb, user, 'commandes');
  if (o.sellerId !== sid && !C.isAdminUser(user, me)) throw C.httpErr(403, 'Réservé au vendeur');
  const url = o.boxtal && o.boxtal.labelUrl;
  if (!url || !/^https:\/\/[a-z0-9.-]*boxtal\.com\//i.test(url)) throw C.httpErr(404, 'Étiquette pas encore disponible');
  const r = await fetch(url);
  if (!r.ok) throw C.httpErr(502, 'Étiquette indisponible chez Boxtal (' + r.status + ')');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4e6) throw C.httpErr(502, 'Étiquette trop volumineuse');
  return { name: 'etiquette-' + String(o.id).slice(-8) + '.pdf', b64: buf.toString('base64') };
}

async function label(req, sb) {
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  const o = await C.getDoc(sb, 'commandes', String((req.json && req.json.orderId) || ''));
  if (!o) throw C.httpErr(404, 'Commande introuvable');
  const sid = await C.actingSeller(req, sb, user, 'commandes');
  if (o.sellerId !== sid && !C.isAdminUser(user, me)) throw C.httpErr(403, 'Réservé au vendeur');
  try { const out = await createShipment(sb, o); if (o.boxtalError) await C.patchDoc(sb, 'commandes', o.id, { boxtalError: null }); return out; }
  catch (e) { try { await C.patchDoc(sb, 'commandes', o.id, { boxtalError: String(e && e.message || e).slice(0, 600) }); } catch (_) {} throw e; }
}

// Crée l'envoi Boxtal d'une commande payée (appelé par le vendeur, l'admin, ou automatiquement au paiement).
async function createShipment(sb, o) {
  if (o.boxtal && o.boxtal.orderId) return { already: true, boxtal: o.boxtal };
  if (o.status !== 'payee') throw C.httpErr(409, 'La commande doit être payée et pas encore expédiée');
  if (!OFFERS[o.mode]) throw C.httpErr(400, 'Pas d’étiquette pour un retrait en magasin');
  if (process.env.BOXTAL_LABELS !== 'on') throw C.httpErr(409, 'Étiquettes Boxtal pas encore activées (chaque envoi est facturé) : activez BOXTAL_LABELS=on dans Vercel.');
  const seller = await C.getDoc(sb, 'comptes', o.sellerId); const buyer = await C.getDoc(sb, 'comptes', o.buyerId);
  if (!seller || !seller.adresseMag && !seller.adresse) throw C.httpErr(400, 'Adresse d’expédition du vendeur manquante (Compte → adresse)');
  const sAdr = seller.adresseMag ? { ...parseAdr(seller.adresseMag), postalCode: seller.cp, city: seller.ville } : { ...parseAdr(seller.adresse.rue), postalCode: seller.adresse.cp, city: seller.adresse.ville };
  if (o.mode === 'relay' && !(o.relais && o.relais.id)) {
    // Ancienne commande sans code de point relais : on le retrouve par code postal + nom.
    const rl = o.relais || {}; const m = String(rl.adr || '').match(/(\d{5})\s+([^,]+)\s*$/);
    const cp = rl.cp || (m && m[1]); if (!cp) throw C.httpErr(400, 'Point relais sans code postal : impossible de créer l’étiquette');
    const { relais: list } = await relais({ json: { cp, ville: rl.ville || (m && m[2]) || '' } });
    const n = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const hit = list.find((x) => n(x.nom) === n(rl.nom)) || list.find((x) => n(x.adr).startsWith(n(String(rl.adr || '').split(',')[0])) && n(String(rl.adr || '').split(',')[0]).length > 5) || list.find((x) => n(x.nom).includes(n(rl.nom)) || n(rl.nom).includes(n(x.nom)));
    if (!hit) throw C.httpErr(400, 'Point relais « ' + (rl.nom || '?') + ' » introuvable chez Mondial Relay : contactez l’acheteur pour en choisir un autre.');
    o.relais = { ...rl, id: hit.id, cp: hit.cp, ville: hit.ville };
    await C.patchDoc(sb, 'commandes', o.id, { relais: o.relais });
  }
  const kg = +o.poids > 0 ? Math.min(30, Math.max(0.1, +o.poids)) : null;
  const base = kg ? (kg <= 1 ? PARCEL.S : kg <= 5 ? PARCEL.M : PARCEL.L) : (PARCEL[o.taille] || PARCEL.M);
  const dims = { ...base, weight: kg || base.weight };
  const dest = o.mode === 'dom'
    ? { type: 'RESIDENTIAL', contact: { ...splitName(o.adresse.nom), email: (buyer && buyer.email) || 'contact@repieces.fr', phone: phone(o.adresse.tel || (buyer && buyer.tel)) }, location: { ...parseAdr(o.adresse.rue), postalCode: o.adresse.cp, city: o.adresse.ville, countryIsoCode: 'FR' } }
    : relayDest(o, buyer);
  const body = {
    shippingOfferCode: OFFERS[o.mode], labelType: 'PDF_10x15', insured: false,
    shipment: {
      externalId: o.id,
      fromAddress: { type: seller.type === 'particulier' ? 'RESIDENTIAL' : 'BUSINESS', contact: { ...splitName(seller.nomContact || (seller.type === 'particulier' ? seller.nom : 'Service Expédition')), company: seller.type === 'particulier' ? undefined : seller.nom, email: seller.email || 'contact@repieces.fr', phone: phone(seller.tel) }, location: { ...sAdr, countryIsoCode: 'FR' } },
      toAddress: dest,
      packages: [{ type: 'PARCEL', externalId: o.id, ...dims, value: { value: Math.max(1, Math.round(o.prix || 1)), currency: 'EUR' }, content: { id: await contentId(), description: String(o.titre || 'Pièce automobile').slice(0, 80) } }],
      ...(o.mode === 'relay' && o.relais && o.relais.id ? { pickupPointCode: String(o.relais.id) } : {}),
    },
  };
  const j = await bx('POST', '/shipping/v3.1/shipping-order', body);
  const so = (j.content || j);
  const boxtal = { orderId: so.id, status: so.status, offer: OFFERS[o.mode], priceHT: so.deliveryPriceExclTax && so.deliveryPriceExclTax.value, eta: so.estimatedDeliveryDate || null, createdAt: Date.now() };
  await C.patchDoc(sb, 'commandes', o.id, { boxtal, carrier: o.mode === 'relay' ? 'Mondial Relay' : 'Colissimo', updatedAt: Date.now() });
  return { boxtal };
}

// Secret des webhooks Boxtal : dérivé de la clé secrète (aucune variable de plus à saisir).
function webhookSecret() { return crypto.createHmac('sha256', String(process.env.BOXTAL_SECRET_KEY || '').trim()).update('repieces-boxtal-webhook').digest('hex').slice(0, 40); }
const HOOK_URL = 'https://repieces.fr/api/boxtal?route=webhook';
async function subscribe(req, sb) {
  const user = await C.requireUser(req, sb); const me = await C.getDoc(sb, 'comptes', user.id);
  if (!C.isAdminUser(user, me)) throw C.httpErr(403, 'Réservé à l’administrateur');
  const cur = await bx('GET', '/shipping/v3.1/subscription');
  const list = cur.content || cur.subscriptions || [];
  const out = [];
  for (const type of ['DOCUMENT_CREATED', 'TRACKING_CHANGED']) {
    const ex = (Array.isArray(list) ? list : []).find((x) => x.eventType === type && x.callbackUrl === HOOK_URL);
    const body = { eventType: type, callbackUrl: HOOK_URL, webhookSecret: webhookSecret() };
    const r = ex ? await bx('PUT', '/shipping/v3.1/subscription/' + ex.id, body) : await bx('POST', '/shipping/v3.1/subscription', body);
    const sub = r.content || r; out.push({ type, id: sub.id, status: sub.status });
  }
  return { subscriptions: out };
}

const TRACK_STATUS = { SHIPPED: 'expediee', IN_TRANSIT: 'expediee', OUT_FOR_DELIVERY: 'expediee', REACHED_DELIVERY_PICKUP_POINT: 'expediee', DELIVERED: 'expediee' };
async function webhook(req, res) {
  const raw = await C.readRaw(req);
  const secret = webhookSecret();
  const sig = String(req.headers['x-bxt-signature'] || '');
  const exp = crypto.createHmac('sha256', secret).update(raw).digest('hex');
  if (!sig || sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return res.status(401).json({ error: 'signature' });
  let ev; try { ev = JSON.parse(raw.toString('utf8')); } catch (_) { return res.status(400).json({ error: 'json' }); }
  const sb = C.admin();
  const o = ev.shipmentExternalId ? await C.getDoc(sb, 'commandes', ev.shipmentExternalId) : null;
  if (!o) return res.status(200).json({ ignored: true });
  const now = Date.now();
  if (ev.type === 'DOCUMENT_CREATED') {
    const docs = (ev.payload && ev.payload.documents) || [];
    const lab = docs.find((d) => /LABEL/i.test(d.type || '')) || docs[0];
    await C.patchDoc(sb, 'commandes', o.id, { boxtal: { ...(o.boxtal || {}), documents: docs, labelUrl: lab && lab.url }, updatedAt: now });
    if (lab && lab.url) {
      const seller = await C.getDoc(sb, 'comptes', o.sellerId);
      if (seller && seller.email) await C.sendMail({ to: seller.email, subject: `Votre étiquette d’envoi est prête : ${o.titre}`, title: 'Votre étiquette d’envoi est prête',
        html: `<p>Imprimez l’étiquette, collez-la sur le colis et déposez-le ${o.mode === 'relay' ? 'dans un point Mondial Relay' : 'à La Poste'}.</p>${C.mailBtn('Télécharger l’étiquette', C.esc(lab.url))}<p class="rp-m" style="font-size:14px;color:#8E8E93">Expédiez sous 48 h ouvrées. Puis marquez la commande « expédiée » dans l’appli.</p>` });
    }
  } else if (ev.type === 'TRACKING_CHANGED') {
    const t = ((ev.payload && ev.payload.trackings) || [])[0] || {};
    const patch = { boxtal: { ...(o.boxtal || {}), tracking: { status: t.status, message: t.message, url: t.packageTrackingUrl, number: t.trackingNumber, at: t.trackingDateTime } }, tracking: t.trackingNumber || o.tracking || null, trackingUrl: t.packageTrackingUrl || o.trackingUrl || null, updatedAt: now };
    if (o.status === 'payee' && TRACK_STATUS[t.status]) { patch.status = 'expediee'; patch.expedieAt = now; }
    if (t.status === 'DELIVERED' || t.status === 'REACHED_DELIVERY_PICKUP_POINT') patch.livreAt = o.livreAt || now; // première livraison : point de départ des 3 jours avant libération des fonds
    await C.patchDoc(sb, 'commandes', o.id, patch);
  }
  return res.status(200).json({ ok: true });
}

// Ciblex (envois pros) : même contrôle d'accès que les étiquettes Boxtal. Désactivé tant que CIBLEX_LABELS ≠ on.
async function ciblexAction(req, sb, action) {
  const user = await C.requireUser(req, sb);
  const me = await C.getDoc(sb, 'comptes', user.id);
  const o = await C.getDoc(sb, 'commandes', String((req.json && req.json.orderId) || ''));
  if (!o) throw C.httpErr(404, 'Commande introuvable');
  const sid = await C.actingSeller(req, sb, user, 'commandes');
  if (o.sellerId !== sid && !C.isAdminUser(user, me)) throw C.httpErr(403, 'Réservé au vendeur');
  if (action === 'ciblex-pdf') return CX.labelFile(sb, o);
  try { const out = await CX.createLabel(sb, o); if (o.ciblexError) await C.patchDoc(sb, 'commandes', o.id, { ciblexError: null }); return out; }
  catch (e) { try { await C.patchDoc(sb, 'commandes', o.id, { ciblexError: String(e && e.message || e).slice(0, 600) }); } catch (_) {} throw e; }
}
// Test de la clé, réservé à l'admin et à l'environnement de test (en production chaque appel annonce un vrai colis).
async function ciblexPing(req, sb) {
  const user = await C.requireUser(req, sb); const me = await C.getDoc(sb, 'comptes', user.id);
  if (!C.isAdminUser(user, me)) throw C.httpErr(403, 'Réservé à l’administrateur');
  const info = { env: CX.env(), configured: CX.configured(), labels: process.env.CIBLEX_LABELS === 'on' };
  if (!info.configured || info.env !== 'test') return { ...info, test: info.configured ? 'non lancé (production)' : 'clés absentes' };
  try {
    const r = await CX.call({ label_type: 'STD', exp_code: process.env.CIBLEX_EXP_CODE, contrat: process.env.CIBLEX_CONTRAT, exp_nom: 'REPIECES TEST', exp_adr1: '1 RUE DE TEST', exp_cp: '92000', exp_ville: 'NANTERRE',
      dest_nom: 'DESTINATAIRE TEST', dest_adr1: '1 RUE DE TEST', dest_cp: '75001', dest_ville: 'PARIS', poids: '2.00', ref1: 'PING', output: 'ZPL' });
    return { ...info, test: 'ok', tracking: r.tracking };
  } catch (e) { return { ...info, test: e.message }; }
}

const main = C.handler(async (req, res) => {
  const action = (req.json && req.json.action) || '';
  const sb = action === 'relais' ? null : C.admin();
  if (action === 'relais') return res.status(200).json(await relais(req));
  if (action === 'ping') { const a = process.env.BOXTAL_ACCESS_KEY || '', k = process.env.BOXTAL_SECRET_KEY || ''; let tok = null; try { await bearer(); tok = 'ok'; } catch (e) { tok = e.message; } return res.status(200).json({ env: BASE, accessLen: a.trim().length, secretLen: k.trim().length, token: tok }); }
  if (action === 'label') return res.status(200).json(await label(req, sb));
  if (action === 'pdf') return res.status(200).json(await labelPdf(req, sb));
  if (action === 'subscribe') return res.status(200).json(await subscribe(req, sb));
  if (action === 'ciblex-label' || action === 'ciblex-pdf') return res.status(200).json(await ciblexAction(req, sb, action));
  if (action === 'ciblex-ping') return res.status(200).json(await ciblexPing(req, sb));
  throw C.httpErr(400, 'Action inconnue');
});

module.exports = async (req, res) => {
  if (req.query && req.query.route === 'webhook') {
    if (req.method !== 'POST') return res.status(405).end();
    try { return await webhook(req, res); } catch (e) { console.error(e); return res.status(500).json({ error: e.message }); }
  }
  try { const raw = await C.readRaw(req); req.body = raw.length ? JSON.parse(raw.toString('utf8')) : {}; } catch (_) { req.body = {}; }
  return main(req, res);
};
module.exports.config = { api: { bodyParser: false } };
module.exports.createShipment = createShipment;
