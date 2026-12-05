// API Pro Repieces v1 — pour Autodecision et les logiciels de gestion des magasins / garages.
// URL publiques (réécrites par vercel.json) : https://repieces.fr/api/v1/<route>
//   POST /api/v1/key        (JWT utilisateur depuis l'app) { action: 'create' | 'revoke' } → { key, webhookSecret } (affichés une seule fois)
//   GET  /api/v1/me         (clé API) → le compte vendeur
//   POST /api/v1/stock      (clé API) { items: [...] } → upsert par référence ; qty 0 retire l'annonce
//   GET  /api/v1/stock      (clé API) → annonces du vendeur
//   GET  /api/v1/search?ref=… (clé API) → annonces actives de tous les vendeurs pour cette référence
//   GET  /api/v1/orders?since=<ms> (clé API) → ventes du vendeur
// Webhook sortant « sale.created » : envoyé par api/stripe/webhook.js (signature HMAC-SHA256 de webhookSecret).
const crypto = require('crypto');
const C = require('../lib/common');

const CATS = ['filtration', 'freinage', 'moteur', 'transmission', 'suspension', 'carrosserie', 'eclairage', 'electrique', 'autre'];
const TAILLE_CAT = { filtration: 'S', freinage: 'M', moteur: 'M', transmission: 'M', suspension: 'L', carrosserie: 'L', eclairage: 'L', electrique: 'L', autre: 'M' };
const ETAT = { new_boxed: 'neuf-emballe', new_unboxed: 'neuf-sans-emballage', used: 'occasion', 'neuf-emballe': 'neuf-emballe', 'neuf-sans-emballage': 'neuf-sans-emballage', occasion: 'occasion' };
const MAX_ITEMS = 500;

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function refKey(s) { s = String(s || '').trim(); const t = s.split(/\s+/); if (t.length > 1 && /^[A-Za-zÀ-ÿ]{3,}$/.test(t[0])) s = t.slice(1).join(''); return s.toUpperCase().replace(/[^A-Z0-9]/g, ''); }
const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const num = (v) => { const x = parseFloat(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(x) ? x : NaN; };

function send(req, res, status, body) {
  const o = req.headers.origin || '';
  if (/^https:\/\/([a-z0-9-]+\.)?repieces\.fr$/.test(o)) { res.setHeader('Access-Control-Allow-Origin', o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

async function sellerFromKey(sb, req) {
  const h = req.headers.authorization || '';
  const key = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!/^rp_(live|test)_[A-Za-z0-9]{24,64}$/.test(key)) throw C.httpErr(401, 'Clé API manquante ou invalide (Authorization: Bearer rp_live_…).');
  const compte = await C.findByPath(sb, 'comptes', 'data->>apiKeyHash', sha256(key));
  if (!compte) throw C.httpErr(401, 'Clé API inconnue ou révoquée.');
  if (compte.statut === 'bloque') throw C.httpErr(403, 'Compte suspendu.');
  if (compte.type === 'particulier') throw C.httpErr(403, 'API réservée aux professionnels.');
  return compte;
}

function publicListing(a) {
  return { listing_id: a.id, ref: (a.refs || [])[0] || '', refs: a.refs || [], designation: a.titre, brand: a.marque || '', category: a.cat, condition: a.etat,
    qty: a.qte, price: a.prix, public_price: a.prixRef || null, pickup: !!a.retrait, status: a.status, external_id: a.externalId || null,
    seller: a.vendeur ? { name: a.vendeur.nom, city: a.vendeur.ville, postcode: a.vendeur.cp } : null,
    url: `${C.APP_URL}/#a/${a.id}`, updated_at: a.updatedAt || a.createdAt || null };
}

async function routeKey(sb, req) {
  const user = await C.requireUser(req, sb);
  const compte = await C.getDoc(sb, 'comptes', user.id);
  if (!compte) throw C.httpErr(400, 'Compte introuvable.');
  if (compte.type === 'particulier') throw C.httpErr(403, 'L’API est réservée aux comptes garage / magasin.');
  const action = (req.json && req.json.action) || 'create';
  if (action === 'revoke') {
    await C.patchDoc(sb, 'comptes', compte.id, { apiKeyHash: null, apiKeyPrefix: null, apiKeyAt: null, apiWebhookSecret: null });
    return { revoked: true };
  }
  const key = 'rp_live_' + crypto.randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
  const webhookSecret = 'whsec_rp_' + crypto.randomBytes(24).toString('hex');
  await C.patchDoc(sb, 'comptes', compte.id, { apiKeyHash: sha256(key), apiKeyPrefix: key.slice(0, 12), apiKeyAt: Date.now(), apiWebhookSecret: webhookSecret });
  return { key, webhookSecret, prefix: key.slice(0, 12), note: 'Conservez cette clé : elle ne sera plus affichée.' };
}

async function routeStockPost(sb, req, seller) {
  const items = Array.isArray(req.json && req.json.items) ? req.json.items : null;
  if (!items) throw C.httpErr(400, 'Corps attendu : { "items": [ … ] }');
  if (items.length > MAX_ITEMS) throw C.httpErr(413, `Maximum ${MAX_ITEMS} références par appel.`);
  const source = str((req.json && req.json.source) || 'api', 30).toLowerCase() || 'api';
  const now = Date.now();
  const out = { created: 0, updated: 0, retired: 0, unchanged: 0, errors: [] };
  for (let i = 0; i < items.length; i++) {
    const it = items[i] || {};
    try {
      const ref = str(it.ref, 60); const k = refKey(ref);
      if (!k) throw new Error('ref manquante');
      const id = 'ad_' + sha256(seller.id + ':' + k).slice(0, 20);
      const cur = await C.getDoc(sb, 'annonces', id);
      const qty = Math.max(0, Math.floor(num(it.qty)));
      if (!Number.isFinite(qty)) throw new Error('qty invalide');
      if (qty === 0) {
        if (cur && cur.status === 'active') { await C.patchDoc(sb, 'annonces', id, { status: 'retiree', qte: 0, updatedAt: now }); out.retired++; } else out.unchanged++;
        continue;
      }
      const price = Math.round(num(it.price) * 100) / 100;
      if (!(price > 0) || price > 100000) throw new Error('price invalide');
      const pub = num(it.public_price);
      const cat = CATS.includes(it.category) ? it.category : (cur && cur.cat) || 'autre';
      const etat = ETAT[it.condition] || (cur && cur.etat) || 'neuf-emballe';
      const extraRefs = Array.isArray(it.refs) ? it.refs.map((r) => str(r, 60)).filter((r) => r && refKey(r) !== k).slice(0, 10) : [];
      const photos = Array.isArray(it.photos) ? it.photos.map((u) => str(u, 500)).filter((u) => /^https:\/\//.test(u)).slice(0, 6) : null;
      const base = {
        titre: str(it.designation || it.title, 120) || (cur && cur.titre) || ref,
        marque: str(it.brand, 60) || (cur && cur.marque) || '',
        refs: [ref, ...extraRefs],
        cat, etat, prix: price, prixRef: pub > price ? Math.round(pub * 100) / 100 : null, qte: qty,
        taille: ['S', 'M', 'L'].includes(it.size) ? it.size : (cur && cur.taille) || TAILLE_CAT[cat] || 'M',
        ean: str(it.ean, 20) || (cur && cur.ean) || '',
        desc: str(it.description, 2000) || (cur && cur.desc) || `Stock ${seller.nom || 'magasin'}. Pièce neuve, disponible immédiatement.`,
        retrait: it.pickup === undefined ? (cur ? !!cur.retrait : true) : !!it.pickup,
        externalId: str(it.external_id, 80) || (cur && cur.externalId) || null,
        status: 'active', source, updatedAt: now,
      };
      if (photos) base.photos = photos;
      if (cur) {
        const same = cur.status === 'active' && cur.qte === base.qte && cur.prix === base.prix && cur.titre === base.titre && (cur.prixRef || null) === base.prixRef;
        await C.patchDoc(sb, 'annonces', id, base);
        same ? out.unchanged++ : out.updated++;
      } else {
        await C.putDoc(sb, 'annonces', id, seller._owner || seller.id, {
          ...base, id, motif: 'stock-dormant', prixSrc: '', photos: base.photos || [], compat: [], sellerId: seller.id,
          vendeur: { nom: seller.nom || '', type: seller.type, ville: seller.ville || '', cp: seller.cp || '', ventes: 0, note: 0 },
          verifie: false, boost: false, createdAt: now,
        });
        out.created++;
      }
    } catch (e) { out.errors.push({ index: i, ref: it && it.ref, error: e.message }); }
  }
  return out;
}

async function routeStockGet(sb, req, seller) {
  const { data, error } = await sb.from('annonces').select('data').eq('data->>sellerId', seller.id).limit(2000);
  if (error) throw C.httpErr(500, error.message);
  return { items: (data || []).map((r) => publicListing(r.data)) };
}

async function routeSearch(sb, req) {
  const k = refKey(req.query.ref || '');
  if (!k) throw C.httpErr(400, 'Paramètre ref requis (la recherche par plaque arrive avec l’API plaque).');
  const { data, error } = await sb.from('annonces').select('data').eq('data->>status', 'active').limit(5000);
  if (error) throw C.httpErr(500, error.message);
  const hits = (data || []).map((r) => r.data).filter((a) => (a.refs || []).some((r) => refKey(r) === k) && !a.test);
  hits.sort((a, b) => a.prix - b.prix);
  return { ref: k, results: hits.slice(0, 50).map(publicListing) };
}

async function routeOrders(sb, req, seller) {
  const since = Number(req.query.since || 0) || 0;
  const { data, error } = await sb.from('commandes').select('data').eq('data->>sellerId', seller.id).limit(1000);
  if (error) throw C.httpErr(500, error.message);
  const rows = (data || []).map((r) => r.data).filter((o) => o.status !== 'attente_paiement' && (o.updatedAt || o.createdAt || 0) > since);
  rows.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
  return { orders: rows.map((o) => ({
    order_id: o.id, number: C.invoiceNo(o), status: o.status, created_at: o.createdAt, paid_at: o.paidAt || null, updated_at: o.updatedAt || null,
    delivery: o.mode, relay: o.relais || null, pickup_code_required: o.mode === 'retrait',
    items: (o.items || []).map((x) => ({ listing_id: x.aid, designation: x.titre, qty: x.qte, price: x.prix })),
    subtotal: o.prix, commission: o.commission, net_amount: o.net, payout: o.payout || null,
    client: o.client || null, buyer_name: o.acheteurNom || '',
  })) };
}

module.exports = async (req, res) => {
  if (req.method === 'OPTIONS') return send(req, res, 204, {});
  const route = String((req.query && req.query.route) || '').replace(/^\/+|\/+$/g, '');
  try {
    let body = req.body || {};
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = {}; } }
    req.json = body;
    const sb = C.admin();
    if (route === 'key' && req.method === 'POST') return send(req, res, 200, await routeKey(sb, req));
    const seller = await sellerFromKey(sb, req);
    if (route === 'me' && req.method === 'GET') return send(req, res, 200, { seller_id: seller.id, name: seller.nom, type: seller.type, city: seller.ville || '', stripe_payouts: !!seller.stripePayoutsOk });
    if (route === 'stock' && req.method === 'POST') return send(req, res, 200, await routeStockPost(sb, req, seller));
    if (route === 'stock' && req.method === 'GET') return send(req, res, 200, await routeStockGet(sb, req, seller));
    if (route === 'search' && req.method === 'GET') return send(req, res, 200, await routeSearch(sb, req));
    if (route === 'orders' && req.method === 'GET') return send(req, res, 200, await routeOrders(sb, req, seller));
    return send(req, res, 404, { error: `Route inconnue : ${req.method} /api/v1/${route}` });
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(e);
    return send(req, res, status, { error: e.message || 'Erreur serveur' });
  }
};
