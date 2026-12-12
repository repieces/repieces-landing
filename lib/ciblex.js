// Ciblex — étiquettes d'expédition pour les envois des vendeurs pros (cahier des charges CDC003 v1.5).
// Un appel GET crée l'étiquette ET annonce le colis chez Ciblex (donc facturé en production) : jamais d'appel en double.
//
// Variables (toutes absentes = Ciblex désactivé, rien ne change dans l'appli) :
//   CIBLEX_KEY        clé API (48 caractères), peut couvrir plusieurs comptes expéditeurs
//   CIBLEX_EXP_CODE   compte expéditeur Ciblex par défaut (5 chiffres)
//   CIBLEX_CONTRAT    n° de contrat de la prestation de livraison (5 chiffres)
//   CIBLEX_ENV        'prod' pour service.ciblex.fr ; tout le reste = environnement de test qaweboptima
//   CIBLEX_LABELS     'on' pour autoriser la création d'étiquettes (comme BOXTAL_LABELS)
//   CIBLEX_SELLERS    ids des comptes vendeurs autorisés, séparés par des virgules ('*' = tous les pros vérifiés)
//   (prix, marge et gazole : Admin → Réglages, config.app.ciblex)
//   CIBLEX_OUTPUT     'PDF' (A4, défaut) ou 'ZPL' / 'EPL' (imprimante thermique 10x15)
// Un vendeur peut avoir son propre compte Ciblex : comptes.data.ciblex = { expCode, contrat } (prioritaire).
const C = require('./common');

const URLS = { test: 'https://qaweboptima.ciblex.fr/EtiquetteCiblex/label', prod: 'https://service.ciblex.fr/EtiquetteCiblex/Label' };
const MAX_KG = 30; // à confirmer avec le contrat Ciblex

const env = () => (process.env.CIBLEX_ENV === 'prod' ? 'prod' : 'test');
const configured = () => !!(process.env.CIBLEX_KEY && process.env.CIBLEX_EXP_CODE && process.env.CIBLEX_CONTRAT);

// Ciblex répond en ISO-8859-1 et limite les champs : on retire accents et caractères spéciaux.
function clean(s, max = 35) {
  return String(s == null ? '' : s).normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[’‘]/g, "'").replace(/[^\x20-\x7E]/g, ' ')
    .replace(/[&=?#]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
// Coupe une adresse longue en lignes de 35 caractères (adr1 à adr4), sans couper les mots.
function lines(s) {
  const words = clean(s, 200).split(' ').filter(Boolean); const out = []; let cur = '';
  for (const w of words) { if ((cur + ' ' + w).trim().length > 35) { if (cur) out.push(cur); cur = w.slice(0, 35); } else cur = (cur + ' ' + w).trim(); }
  if (cur) out.push(cur);
  return out.slice(0, 4);
}
function tel(t) { // format attendu 99.99.99.99.99
  let d = String(t || '').replace(/\D/g, ''); if (d.startsWith('33') && d.length === 11) d = '0' + d.slice(2);
  return /^0\d{9}$/.test(d) ? d.match(/../g).join('.') : '';
}
const kg = (p) => (+p > 0 ? Math.min(MAX_KG, Math.max(0.1, +p)).toFixed(2) : '');
const five = (v) => /^\d{5}$/.test(String(v || '').trim());

// Chaque vendeur pro expédie depuis chez lui : il lui faut son propre compte expéditeur Ciblex (exp_code), rattaché
// à la clé Repieces (une clé couvre plusieurs comptes) ou à son propre contrat. comptes.data.ciblex = { expCode, contrat, enlevement }.
// Le vendeur a-t-il droit à Ciblex ? (pro uniquement : jamais un particulier)
function sellerAllowed(seller) {
  if (!seller || seller.type === 'particulier') return false;
  if (seller.ciblex && five(seller.ciblex.expCode)) return true;
  const list = String(process.env.CIBLEX_SELLERS || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (list.includes('*')) return C.isVerifiedPro(seller);
  return list.includes(String(seller.id));
}

// Prix d'un envoi H12 selon l'offre Ciblex ATD/AH/26-32 du 25/11/2026 pour Espace Auto 92 (€ HT par lot).
// Grille : 9,50 € pour [0-1[ kg puis +0,40 € par kg jusqu'à [29-30[ (21,10 €). ≥ 30 kg ou ≥ 2 m linéaires = « hors norme »
// (55,85 €) : on ne le propose pas, la pièce reste en main propre. Poids facturé = max(poids réel, volumétrique 200 kg/m3).
// Ciblex est réservé au B2B (acheteur pro) : pas de supplément particulier (5 €). Sûreté 0,81 € + éco 0,10 € par colis,
// surcharge gazole mensuelle (indice CNR) réglée dans l'admin. Zones difficiles d'accès (+5 €) non gérées.
// Prix acheteur TTC = (coût HT × (1 + marge %) + marge fixe) × 1,2, arrondi aux 10 centimes supérieurs.
// La marge transport revient à Repieces, jamais au vendeur.
const H12 = { base: 9.5, pas: 0.4, csu: 0.81, er1: 0.1, maxKg: 30, volKgM3: 200 };
const CX_DEFAULT = { margePct: 0.2, margeFix: 2, gazole: 0.15, enl: 14.15 };
// enlevement : true si Ciblex passe déjà régulièrement chez ce vendeur ; sinon enlèvement ponctuel (ENL) facturé en plus.
function prix({ poids, dims, enlevement = false } = {}, cfg) {
  const c = { ...CX_DEFAULT, ...((cfg && cfg.ciblex) || {}) };
  const vol = dims && dims.l && dims.w && dims.h ? (dims.l * dims.w * dims.h) / 1e6 * H12.volKgM3 : 0; // cm → m3
  const kgF = Math.max(+poids || 1, vol);
  if (kgF >= H12.maxKg || (dims && (+dims.l || 0) >= 200)) return null; // hors norme : main propre
  const gas = Math.min(0.3, Math.max(0, +c.gazole || 0));
  const pct = Math.min(1, Math.max(0, +c.margePct || 0)), fix = Math.max(0, +c.margeFix || 0);
  const coutHT = (H12.base + Math.floor(kgF) * H12.pas) * (1 + gas) + H12.csu + H12.er1 + (enlevement ? 0 : Math.max(0, +c.enl || 0));
  const venteHT = coutHT * (1 + pct) + fix;
  const ttc = Math.ceil(venteHT * 1.2 * 10 - 1e-9) / 10;
  const r = (n) => Math.round(n * 100) / 100;
  return { kgFacture: r(kgF), coutHT: r(coutHT), ttc: r(ttc), margeHT: r(ttc / 1.2 - coutHT) };
}

// Construit les paramètres de l'appel à partir d'une commande et du compte vendeur.
function params(o, seller, buyer) {
  const own = (seller && seller.ciblex) || {};
  const expCode = five(own.expCode) ? own.expCode : process.env.CIBLEX_EXP_CODE;
  const contrat = five(own.contrat) ? own.contrat : process.env.CIBLEX_CONTRAT;
  if (!five(expCode) || !five(contrat)) throw C.httpErr(503, 'Ciblex : compte expéditeur ou contrat manquant (5 chiffres)');
  const sRue = seller.adresseMag || (seller.adresse && seller.adresse.rue);
  const sCp = seller.adresseMag ? seller.cp : seller.adresse && seller.adresse.cp;
  const sVille = seller.adresseMag ? seller.ville : seller.adresse && seller.adresse.ville;
  if (!sRue || !five(sCp) || !sVille) throw C.httpErr(400, 'Adresse d’expédition du vendeur incomplète (Compte → adresse)');
  const a = o.adresse || {};
  if (!a.rue || !five(a.cp) || !a.ville) throw C.httpErr(400, 'Adresse de livraison incomplète : Ciblex livre à une adresse, pas en point relais');
  const q = { label_type: 'STD', exp_code: expCode, contrat, exp_nom: clean(seller.nom || 'Repieces'), exp_cp: sCp, exp_ville: clean(sVille), exp_pays: 'FR',
    dest_nom: clean(a.nom || o.acheteurNom || (buyer && buyer.nom) || 'Client'), dest_cp: a.cp, dest_ville: clean(a.ville), dest_pays: 'FR',
    ref1: clean('RP ' + o.id, 50), ref2: clean(o.ref || o.titre || '', 50), logo: 'N', output: ['ZPL', 'EPL'].includes(process.env.CIBLEX_OUTPUT) ? process.env.CIBLEX_OUTPUT : 'PDF' };
  lines(sRue).forEach((l, i) => { q['exp_adr' + (i + 1)] = l; });
  lines(a.rue).forEach((l, i) => { q['dest_adr' + (i + 1)] = l; });
  const t = tel(a.tel || (buyer && buyer.tel)); if (t) q.dest_tel = t;
  if (buyer && buyer.email) q.dest_email = clean(buyer.email, 64);
  const w = kg(o.poids); if (w) q.poids = w; // poids estimé × quantité, calculé à la commande ; vide = 1 kg chez Ciblex
  return q;
}

function xmlErrors(t) {
  const out = []; const re = /<error>\s*<id>(\d+)<\/id>\s*<message>([\s\S]*?)<\/message>/g; let m;
  while ((m = re.exec(t))) out.push(m[1] + ' ' + m[2].trim());
  return out;
}

// Appelle Ciblex. Renvoie { tracking, pdfB64 | code, format }.
async function call(q) {
  if (!configured()) throw C.httpErr(503, 'Ciblex non configuré (CIBLEX_KEY, CIBLEX_EXP_CODE, CIBLEX_CONTRAT)');
  const url = URLS[env()] + '?' + new URLSearchParams({ ...q, k: String(process.env.CIBLEX_KEY).trim() }).toString();
  const r = await fetch(url, { method: 'GET' });
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.slice(0, 4).toString('latin1') === '%PDF') {
    // Le cahier des charges ne dit pas si le n° de suivi accompagne le PDF : on le cherche dans les en-têtes puis dans le fichier.
    const h = r.headers.get('x-cb') || r.headers.get('x-tracking') || r.headers.get('content-disposition') || '';
    const m = h.match(/\d{14}/) || buf.toString('latin1').match(/\b(\d{14})\b/);
    return { format: 'PDF', pdfB64: buf.toString('base64'), tracking: m ? (m[1] || m[0]) : null };
  }
  const t = buf.toString('latin1');
  const errs = xmlErrors(t);
  if (errs.length || !r.ok) { console.error('ciblex', r.status, t.slice(0, 800)); throw C.httpErr(errs.some((e) => /^901/.test(e)) ? 502 : 400, 'Ciblex : ' + (errs.join(' ; ') || 'réponse ' + r.status)); }
  const cb = (t.match(/<cb>\s*([^<\s]+)\s*<\/cb>/) || [])[1] || null;
  const code = (t.match(/<(zpl|epl)>([\s\S]*?)<\/\1>/i) || [])[2] || null;
  if (!code) throw C.httpErr(502, 'Ciblex : réponse inattendue');
  return { format: q.output, code, tracking: cb };
}

// Crée l'étiquette Ciblex d'une commande payée, une seule fois (verrou en base contre le double appel).
async function createLabel(sb, o) {
  if (o.ciblex && (o.ciblex.tracking || o.ciblex.createdAt)) return { already: true, ciblex: o.ciblex };
  if (o.status !== 'payee') throw C.httpErr(409, 'La commande doit être payée et pas encore expédiée');
  if (o.boxtal && o.boxtal.orderId) throw C.httpErr(409, 'Une étiquette Boxtal existe déjà pour cette commande');
  if (process.env.CIBLEX_LABELS !== 'on') throw C.httpErr(409, 'Étiquettes Ciblex pas encore activées : CIBLEX_LABELS=on dans Vercel.');
  const seller = await C.getDoc(sb, 'comptes', o.sellerId); const buyer = await C.getDoc(sb, 'comptes', o.buyerId);
  if (!sellerAllowed(seller)) throw C.httpErr(403, 'Envoi Ciblex réservé aux vendeurs pros autorisés');
  if (!buyer || buyer.type === 'particulier') throw C.httpErr(403, 'Envoi Ciblex réservé aux acheteurs professionnels (B2B)');
  const q = params(o, seller, buyer);
  const { error: lockErr } = await sb.from('vehicules').insert({ id: 'ciblex:' + o.id, data: { at: Date.now(), state: 'pending' } });
  if (lockErr) throw C.httpErr(409, 'Étiquette Ciblex déjà en cours de création pour cette commande');
  let res;
  try { res = await call(q); }
  catch (e) { await sb.from('vehicules').delete().eq('id', 'ciblex:' + o.id); throw e; } // rien n'a été créé chez Ciblex : on libère
  // Fichier gardé dans la table clé/valeur (pas dans la commande, lisible par l'acheteur).
  await sb.from('vehicules').upsert({ id: 'ciblex:' + o.id, data: { at: Date.now(), state: 'ok', format: res.format, b64: res.pdfB64 || Buffer.from(res.code || '', 'latin1').toString('base64'), tracking: res.tracking } });
  const ciblex = { tracking: res.tracking, format: res.format, env: env(), poids: q.poids || '1', createdAt: Date.now() };
  // Lien de suivi public : à ajouter quand Ciblex aura donné son format (pas dans le cahier des charges d'impression).
  await C.patchDoc(sb, 'commandes', o.id, { ciblex, carrier: 'Ciblex', tracking: res.tracking || o.tracking || null, updatedAt: Date.now() });
  return { ciblex };
}

// Renvoie le fichier de l'étiquette pour le vendeur (même forme que Boxtal : { name, b64 }).
async function labelFile(sb, o) {
  const { data } = await sb.from('vehicules').select('data').eq('id', 'ciblex:' + o.id).maybeSingle();
  const d = data && data.data;
  if (!d || d.state !== 'ok' || !d.b64) throw C.httpErr(404, 'Étiquette Ciblex pas encore disponible');
  const ext = d.format === 'PDF' ? 'pdf' : d.format.toLowerCase();
  return { name: 'Ciblex_' + (d.tracking || String(o.id).slice(-8)) + '.' + ext, b64: d.b64, format: d.format };
}

module.exports = { prix, env, configured, sellerAllowed, params, call, createLabel, labelFile, _t: { clean, lines, tel, kg, xmlErrors } };
