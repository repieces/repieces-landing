// Registre des demandes non satisfaites : ce que les acheteurs cherchent sans le trouver sur Repieces.
//
// Un « besoin » regroupe tous les signaux qui portent sur la même pièce :
//   - recherches sans résultat sur le site (journal anonyme miss:AAAAMMJJ:type:clé) ;
//   - recherches sans résultat du bot WhatsApp (même journal, type « wa », anonyme) ;
//   - demandes « Je cherche » ouvertes (table demandes, nominatives) ;
//   - alertes véhicule + pièce ou référence (table alertes, nominatives).
// Stockage : une ligne need:<clé> dans la table clé/valeur « vehicules » (aucune migration SQL).
// Une ligne de besoin ne contient AUCUNE donnée personnelle : ni identifiant d'acheteur, ni nom, ni plaque.
//
// Le module expose aussi LA règle de rapprochement besoin ↔ annonce, utilisée partout (marketplace inversée,
// e-mails aux acheteurs, stock privé des pros, baisses de prix) :
//   confirme   : même référence (OEM, équivalence, Eurocode), ou KType du véhicule dans les données de
//                correspondance de l'annonce, ou compatibilité vérifiée (a.verifie) pour ce véhicule et cette pièce ;
//   a_verifier : véhicule déclaré par le vendeur sans vérification, ou désignation qui correspond ;
//   aucun      : rien en commun, « pas pour … » ce véhicule, pièce interdite, ou vendeur = demandeur.
// « a_verifier » n'est jamais présenté comme « compatible » à l'acheteur.

const DAY = 864e5;
const MISS_DAYS = 30;          // fenêtre des recherches anonymes
const DEMANDE_DAYS = 90;       // durée de vie d'une demande sans prolongation
const SEUIL_RECHERCHES = 3;    // recherches anonymes avant qu'un besoin devienne visible
const STATUTS = ['ouvert', 'offre_dispo', 'expire', 'ecarte'];
const RAISONS_CLOTURE = { repieces: 'Trouvée sur Repieces', ailleurs: 'Trouvée ailleurs', plus_besoin: 'Plus besoin' };

// ---------- normalisation ----------
const fold = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
// Référence : majuscules, sans espace ni ponctuation, O→0 et I→1 (mêmes tolérances que la recherche du site).
const normRef = (r) => String(r || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/O/g, '0').replace(/I/g, '1');
const STOP = new Set(['pour', 'avec', 'avant', 'arriere', 'gauche', 'droite', 'piece', 'pieces', 'neuf', 'neuve', 'occasion', 'jamais', 'montee', 'monte', 'origine', 'dans', 'kit']);
const mots = (t) => [...new Set(fold(t).split(/[^a-z0-9]+/).filter((w) => w.length > 3 && !STOP.has(w)))];
// Jetons qui ressemblent à une référence (au moins 5 caractères, au moins un chiffre).
const refTokens = (t) => fold(t).toUpperCase().split(/[^A-Z0-9.\-]+/).filter((x) => /\d/.test(x)).map(normRef).filter((x) => x.length >= 5);

// Pièces interdites (sécurité pyrotechnique) : jamais diffusées aux vendeurs.
const INTERDIT = /airbag|air bag|pretensionneur|pr[eé]tensionneur|pyrotechni|ceinture.{0,20}pyro|sac gonflable/i;
const interdit = (t) => INTERDIT.test(fold(t));
const estTest = (t) => /^TEST.?REPIECES/i.test(String(t || '').trim());

// ---------- clé canonique d'un besoin ----------
// Ordre : référence, sinon véhicule + type de pièce, sinon désignation.
function keyOf(sig) {
  const ref = sig.ref ? normRef(sig.ref) : (refTokens(`${sig.label || ''} ${sig.texte || ''}`)[0] || '');
  if (ref.length >= 5) return 'ref:' + ref.slice(0, 40);
  if (sig.vk && sig.pk) return `veh:${String(sig.vk).slice(0, 30)}:${String(sig.pk).slice(0, 30)}`;
  const w = mots(sig.label || sig.texte || '').sort().join('_').slice(0, 60);
  if (w.length >= 3) return (sig.vk ? `txt:${String(sig.vk).slice(0, 30)}:` : 'txt::') + w;
  return '';
}

// ---------- règle de rapprochement ----------
// need : { refs?, ref?, label?, texte?, vk?, ktype?, pk?, userId? } — annonce : document de la table annonces.
function exclu(need, a) {
  const ex = a && a.exclu; if (!ex) return false;
  return !!((ex.ktype && need.ktype && String(ex.ktype) === String(need.ktype)) || (ex.key && need.vk && String(ex.key) === String(need.vk)));
}
function annonceRefs(a) {
  // « TRW GDB1956 » donne TRWGDB1956 et GDB1956 : la marque devant la référence ne doit pas empêcher le rapprochement.
  const s = new Set();
  for (const r of (a.refs || []).concat(a.eurocode ? [a.eurocode] : [])) {
    const k = normRef(r); if (k.length >= 4) s.add(k);
    for (const t of refTokens(r)) s.add(t);
  }
  return s;
}
function needRefs(need) {
  const s = new Set((need.refs || []).map(normRef).filter((x) => x.length >= 5));
  if (need.ref) s.add(normRef(need.ref));
  for (const t of refTokens(`${need.label || ''} ${need.texte || ''}`)) s.add(t);
  return s;
}
function match(need, a) {
  if (!need || !a) return 'aucun';
  if (need.userId && a.sellerId && need.userId === a.sellerId) return 'aucun';
  if (interdit(`${a.titre || ''} ${a.cat || ''}`) || interdit(`${need.label || ''} ${need.texte || ''}`)) return 'aucun';
  if (exclu(need, a)) return 'aucun';
  const ar = annonceRefs(a);
  for (const r of needRefs(need)) if (ar.has(r)) return 'confirme';
  const samePart = !need.pk || !a.pk || need.pk === a.pk;
  if (need.ktype && (a.ktypes || []).map(String).includes(String(need.ktype)) && samePart && (need.pk || motsCommuns(need, a) >= 1)) return 'confirme';
  if (need.vk && (a.compat || []).map(String).includes(String(need.vk))) {
    if (need.pk && a.pk && need.pk === a.pk) return a.verifie ? 'confirme' : 'a_verifier';
    if (motsCommuns(need, a) >= 1) return 'a_verifier';
  }
  const lw = mots(need.label || need.texte || '');
  if (lw.length) {
    const titre = new Set(mots(`${a.titre || ''} ${a.marque || ''}`));
    const tous = lw.every((w) => titre.has(w));
    const vehOk = !need.vk || (a.compat || []).map(String).includes(String(need.vk)) || !(a.compat || []).length;
    if (tous && vehOk) return 'a_verifier';
  }
  return 'aucun';
}
function motsCommuns(need, a) {
  const t = new Set(mots(`${a.titre || ''} ${a.marque || ''}`));
  return mots(need.label || need.texte || '').filter((w) => t.has(w)).length;
}
// Annonce visible des acheteurs (même filtre que le bot WhatsApp).
const annonceDispo = (a) => a && a.status === 'active' && !a.test && (a.qte == null || +a.qte > 0);

// ---------- journal des recherches sans résultat ----------
const cleanQ = (s, n) => String(s || '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const missKey = (type, q) => (type === 'texte' || type === 'funnel' || type === 'wa'
  ? fold(q).replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60)
  : String(q).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40));
async function logMiss(sb, type, q, veh) {
  q = cleanQ(q, 80); const k = missKey(type, q);
  if (k.length < 3 || estTest(q)) return false;
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const id = `miss:${day}:${type}:${k.replace(/ /g, '_')}`;
  const { data } = await sb.from('vehicules').select('data').eq('id', id).maybeSingle();
  const d = (data && data.data) || { q, type, n: 0, first: Date.now(), veh: [] };
  d.n = Math.min((d.n || 0) + 1, 100000); d.last = Date.now(); d.q = q;
  const v = cleanQ(veh, 60); if (v && !(d.veh || []).includes(v) && (d.veh || []).length < 5) d.veh = [...(d.veh || []), v];
  const { error } = await sb.from('vehicules').upsert({ id, data: d });
  if (error) console.error('miss', error.message);
  return !error;
}

// ---------- construction du registre ----------
const demandeFin = (d) => (+d.prolongeAt || +d.createdAt || 0) + DEMANDE_DAYS * DAY;
const demandeOuverte = (d, now) => d && d.status === 'ouverte' && d.userId && (!d.createdAt || demandeFin(d) > now);
// Alertes qui expriment un besoin (pas le suivi d'une annonce ou d'une boutique).
const alerteBesoin = (al) => al && al.userId && !al.aid && al.type !== 'suivi' && al.type !== 'vendeur' && (al.ref || (al.vk && al.pk) || al.label);

// Construit les besoins en mémoire à partir des sources. Pur : pas d'accès base (testable).
// src = { misses:[{id,data}], demandes:[doc], alertes:[doc], annonces:[doc], anciens:{clé:data}, now }
function build(src) {
  const now = src.now || Date.now();
  const since = new Date(now - MISS_DAYS * DAY).toISOString().slice(0, 10).replace(/-/g, '');
  const needs = new Map(); const users = new Map();
  const get = (key, base) => {
    let n = needs.get(key);
    if (!n) { n = { key, label: base.label || '', refs: [], vk: base.vk || '', pk: base.pk || '', ktype: base.ktype || '', cat: base.cat || '', veh: [], src: { recherche: 0, wa: 0, demande: 0, alerte: 0 }, personnes: 0, first: now, last: 0 }; needs.set(key, n); users.set(key, new Set()); }
    if (!n.label && base.label) n.label = base.label;
    if (base.ref) { const r = normRef(base.ref); if (r.length >= 5 && !n.refs.includes(r) && n.refs.length < 5) n.refs.push(r); }
    if (base.veh && !n.veh.includes(base.veh) && n.veh.length < 5) n.veh.push(base.veh);
    return n;
  };
  const touch = (n, t) => { if (t) { n.first = Math.min(n.first, t); n.last = Math.max(n.last, t); } };
  for (const r of src.misses || []) {
    const [, day, type, ...rest] = String(r.id).split(':');
    if (day < since || !['ref', 'texte', 'wa'].includes(type)) continue;
    const d = r.data || {}; if (!d.q || estTest(d.q)) continue;
    const sig = type === 'ref' ? { ref: d.q, label: d.q } : { label: d.q };
    const key = keyOf(sig); if (!key) continue;
    const n = get(key, { ...sig, veh: (d.veh || [])[0] });
    for (const v of (d.veh || []).slice(1)) if (!n.veh.includes(v) && n.veh.length < 5) n.veh.push(v);
    n.src[type === 'wa' ? 'wa' : 'recherche'] += +d.n || 0; touch(n, +d.last || +d.first);
  }
  for (const d of src.demandes || []) {
    if (!demandeOuverte(d, now)) continue;
    const key = keyOf(d); if (!key) continue;
    const n = get(key, { label: d.label, vk: d.vk, pk: d.pk, ktype: d.ktype, veh: d.veh, ref: refTokens(`${d.label || ''} ${d.texte || ''}`)[0] });
    n.src.demande++; users.get(key).add(d.userId); touch(n, +d.prolongeAt || +d.createdAt);
  }
  for (const al of src.alertes || []) {
    if (!alerteBesoin(al)) continue;
    const key = keyOf(al); if (!key) continue;
    const n = get(key, { label: al.label, vk: al.vk, pk: al.pk, ktype: al.ktype, ref: al.ref });
    n.src.alerte++; users.get(key).add(al.userId); touch(n, +al.createdAt);
  }
  // Fusions décidées par l'admin : les signaux du besoin fusionné s'ajoutent au besoin cible.
  const anciensF = src.anciens || {};
  for (const n of [...needs.values()]) {
    const cible = anciensF[n.key] && anciensF[n.key].fusionneDans; if (!cible || cible === n.key) continue;
    const t = needs.get(cible) || get(cible, { label: (anciensF[cible] || {}).label || n.label, vk: (anciensF[cible] || {}).vk, pk: (anciensF[cible] || {}).pk });
    for (const k of Object.keys(t.src)) t.src[k] += n.src[k] || 0;
    for (const u of users.get(n.key)) users.get(cible).add(u);
    for (const r of n.refs) if (!t.refs.includes(r) && t.refs.length < 5) t.refs.push(r);
    for (const v of n.veh) if (!t.veh.includes(v) && t.veh.length < 5) t.veh.push(v);
    touch(t, n.first); touch(t, n.last);
    n.fusionne = true;
  }
  // Index des annonces en ligne pour le rapprochement (évite de tout comparer à tout).
  const dispo = (src.annonces || []).filter(annonceDispo);
  const byRef = new Map(), byVk = new Map(), byKt = new Map();
  const push = (m, k, a) => { if (!m.has(k)) m.set(k, []); m.get(k).push(a); };
  for (const a of dispo) {
    for (const r of annonceRefs(a)) push(byRef, r, a);
    for (const v of a.compat || []) push(byVk, String(v), a);
    for (const k of a.ktypes || []) push(byKt, String(k), a);
  }
  const anciens = src.anciens || {};
  const out = [];
  for (const n of needs.values()) {
    n.personnes = users.get(n.key).size;
    const nominatif = n.src.demande + n.src.alerte > 0;
    const anonymes = n.src.recherche + n.src.wa;
    if (!nominatif && anonymes < SEUIL_RECHERCHES && !n.fusionne) continue;
    n.signaux = anonymes + n.src.demande + n.src.alerte;
    // Candidats : par référence, véhicule, KType ; désignation seule → toutes les annonces.
    const cand = new Set();
    for (const r of n.refs) for (const a of byRef.get(r) || []) cand.add(a);
    if (n.vk) for (const a of byVk.get(String(n.vk)) || []) cand.add(a);
    if (n.ktype) for (const a of byKt.get(String(n.ktype)) || []) cand.add(a);
    if (!cand.size && !n.refs.length) for (const a of dispo) cand.add(a);
    const offres = [];
    for (const a of cand) { const m = match(n, a); if (m !== 'aucun') offres.push({ aid: a.id, niveau: m }); if (offres.length >= 5) break; }
    offres.sort((x, y) => (x.niveau === 'confirme' ? 0 : 1) - (y.niveau === 'confirme' ? 0 : 1));
    n.offres = offres;
    const old = anciens[n.key] || {};
    if (old.fusionneDans) { n.statut = 'ecarte'; n.fusionneDans = old.fusionneDans; n.ecarte = old.ecarte; }
    else if (old.statut === 'ecarte') { n.statut = 'ecarte'; n.ecarte = old.ecarte; }
    else if (interdit(n.label)) { n.statut = 'ecarte'; n.ecarte = { raison: 'Pièce interdite (sécurité)', auto: true }; }
    else n.statut = offres.length ? 'offre_dispo' : 'ouvert';
    if (offres.length && !old.offreDepuis) n.offreDepuis = now; else if (old.offreDepuis && offres.length) n.offreDepuis = old.offreDepuis;
    n.majAt = now;
    out.push(n);
  }
  // Besoins connus qui n'ont plus aucun signal : expirés (sauf écartés, qui le restent).
  const vus = new Set(out.map((n) => n.key));
  for (const [key, old] of Object.entries(anciens)) {
    if (vus.has(key) || old.statut === 'expire') continue;
    out.push({ ...old, statut: old.statut === 'ecarte' ? 'ecarte' : 'expire', offres: [], majAt: now, expireAt: old.statut === 'ecarte' ? old.expireAt : now });
  }
  return out.sort((x, y) => (y.signaux || 0) - (x.signaux || 0) || (y.last || 0) - (x.last || 0));
}

// ---------- accès base ----------
async function loadSources(sb) {
  const [ms, dm, al, an, old] = await Promise.all([
    sb.from('vehicules').select('id,data').like('id', 'miss:%').limit(20000),
    sb.from('demandes').select('id,data').limit(5000),
    sb.from('alertes').select('id,data').limit(10000),
    sb.from('annonces').select('id,data').eq('data->>status', 'active').limit(10000),
    sb.from('vehicules').select('id,data').like('id', 'need:%').limit(10000)]);
  const docs = (r) => ((r && r.data) || []).map((x) => ({ ...(x.data || {}), id: x.id }));
  const anciens = {}; for (const r of (old && old.data) || []) anciens[String(r.id).slice(5)] = r.data || {};
  return { misses: (ms && ms.data) || [], demandes: docs(dm), alertes: docs(al), annonces: docs(an), anciens };
}
// Reconstruit et enregistre le registre (tâche planifiée ou bouton admin). Ne touche qu'aux lignes need:.
async function rebuild(sb, now) {
  const src = await loadSources(sb); src.now = now || Date.now();
  const list = build(src);
  for (let i = 0; i < list.length; i += 500) {
    const rows = list.slice(i, i + 500).map((n) => ({ id: 'need:' + n.key, data: n }));
    const { error } = await sb.from('vehicules').upsert(rows);
    if (error) throw new Error('registre : ' + error.message);
  }
  return list;
}
// Lecture : registre enregistré, ou calculé à la volée s'il n'a encore jamais été construit.
async function load(sb) {
  const { data } = await sb.from('vehicules').select('id,data').like('id', 'need:%').limit(10000);
  if (data && data.length) return data.map((r) => r.data || {}).sort((x, y) => (y.signaux || 0) - (x.signaux || 0) || (y.last || 0) - (x.last || 0));
  const src = await loadSources(sb); return build(src);
}

// Vue sans donnée personnelle, pour les pros.
const vuePro = (n) => ({ key: n.key, label: n.label, refs: n.refs, veh: n.veh, vk: n.vk, pk: n.pk, cat: n.cat, signaux: n.signaux, personnes: n.personnes, last: n.last, statut: n.statut });

// ---------- satisfaction ----------
// Après une commande payée : les demandes « Je cherche » ouvertes de l'acheteur qui correspondent à la pièce
// achetée sont clôturées « Trouvée sur Repieces » (sert au taux de satisfaction).
async function onOrderPaid(sb, order) {
  if (!order || !order.buyerId) return 0;
  const aids = (order.items || []).map((x) => x.aid).filter(Boolean); if (order.aid) aids.push(order.aid);
  if (!aids.length) return 0;
  const [{ data: an }, { data: dm }] = await Promise.all([
    sb.from('annonces').select('id,data').in('id', [...new Set(aids)]),
    sb.from('demandes').select('id,data').eq('data->>userId', String(order.buyerId)).eq('data->>status', 'ouverte').limit(50)]);
  let n = 0; const now = Date.now();
  for (const row of dm || []) {
    const d = { ...(row.data || {}), id: row.id };
    const hit = (an || []).map((r) => ({ ...(r.data || {}), id: r.id })).find((a) => match({ ...d, userId: null }, a) !== 'aucun');
    if (!hit) continue;
    const { error } = await sb.from('demandes').update({ data: { ...d, status: 'close', closeRaison: 'repieces', closedAt: now, satisfaitePar: { aid: hit.id, orderId: order.id }, auto: true } }).eq('id', row.id).eq('data->>status', 'ouverte');
    if (!error) n++;
  }
  return n;
}

// Indicateurs : demandes créées, satisfaites sur Repieces, délai médian (jours), sur une période.
function stats(demandes, since, until) {
  until = until || Date.now();
  const creees = demandes.filter((d) => (+d.createdAt || 0) >= since && (+d.createdAt || 0) < until);
  const sat = demandes.filter((d) => d.status === 'close' && d.closeRaison === 'repieces' && (+d.closedAt || 0) >= since && (+d.closedAt || 0) < until);
  const delais = sat.map((d) => ((+d.closedAt || 0) - (+d.createdAt || 0)) / DAY).filter((x) => x >= 0).sort((a, b) => a - b);
  const med = delais.length ? (delais.length % 2 ? delais[(delais.length - 1) / 2] : (delais[delais.length / 2 - 1] + delais[delais.length / 2]) / 2) : null;
  return { creees: creees.length, satisfaites: sat.length, taux: creees.length ? sat.length / creees.length : null, delaiMedianJours: med == null ? null : Math.round(med * 10) / 10 };
}

module.exports = {
  DAY, MISS_DAYS, DEMANDE_DAYS, SEUIL_RECHERCHES, STATUTS, RAISONS_CLOTURE,
  fold, normRef, mots, refTokens, interdit, estTest, keyOf, match, exclu, annonceDispo,
  missKey, logMiss, demandeFin, demandeOuverte, alerteBesoin, build, loadSources, rebuild, load, vuePro, onOrderPaid, stats,
};
