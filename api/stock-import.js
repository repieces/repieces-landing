// POST /api/stock-import — import de stock professionnel (fichier Excel/CSV ou copier-coller), par lots de 500 lignes.
// body.action :
//   'batch'   : { importId, rows:[{line, marque, ref, qty, price, designation?, public_price?, poids?, ean?, category?}], mode, defaults, last?, meta? }
//               → bilan du lot ; au dernier lot (last:true), le rapport complet est archivé dans l'historique.
//   'history' : 20 derniers imports du compte (bilan + erreurs).
//   'recherchees' : registre des demandes non satisfaites rapproché du stock de la boutique (anonyme).
//   'besoin-masquer' : { key, afficher? } « Pas pour moi » sur un besoin.
//   'demandes' / 'prevenir' : acheteurs intéressés par mes annonces / les prévenir.
// Réservé aux comptes professionnels (garage, magasin, distributeur, fournisseur) et à l'admin.
const C = require('../lib/common');
const B = require('../lib/baisse');
const S = require('../lib/stock');
const R = require('../lib/registre');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const sid = await C.actingSeller(req, sb, user, 'annonces'); // employé : agit pour le magasin
  const seller = await C.getDoc(sb, 'comptes', sid);
  if (!seller) throw C.httpErr(403, 'Compte introuvable');
  if (seller.statut && seller.statut !== 'actif') throw C.httpErr(403, 'Compte suspendu.');
  const b = req.json || {};
  // import de fichier : réservé aux pros ; réglages d'annonces (baisse, prix, demandes) : tous les vendeurs
  if (['batch', 'history'].includes(b.action) && seller.type === 'particulier' && !C.isAdminUser(user, seller)) throw C.httpErr(403, 'L’import de stock est réservé aux comptes professionnels.');

  if (b.action === 'history') {
    const { data } = await sb.from('vehicules').select('id,data').like('id', `import:${sid}:%`).order('id', { ascending: false }).limit(20);
    return res.status(200).json({ imports: (data || []).map((r) => r.data) });
  }
  if (b.action === 'recherchees') {
    // Marketplace inversée : ce que les acheteurs cherchent sur REpieces (anonyme : jamais qui cherche).
    // Source : le registre des demandes non satisfaites (lib/registre), rapproché du stock de la boutique
    // (en ligne, stock privé, brouillon, suspendue). Aucun objectif ni classement : une simple aide.
    const [needs, { data: mine }] = await Promise.all([R.load(sb),
      sb.from('annonces').select('id,data').eq('data->>sellerId', sid).in('data->>status', ['active', 'stock', 'brouillon', 'retiree']).limit(5000)]);
    const stock = (mine || []).map((r) => ({ ...(r.data || {}), id: r.id }));
    const masques = new Set(Array.isArray(seller.besoinsMasques) ? seller.besoinsMasques : []);
    const ouverts = needs.filter((n) => n.statut === 'ouvert' || n.statut === 'offre_dispo');
    const pourVous = [], autres = [];
    for (const n of ouverts) {
      if (masques.has(n.key)) continue;
      const hits = [];
      for (const a of stock) { const m = R.match(n, a); if (m !== 'aucun') hits.push({ aid: a.id, titre: a.titre, status: a.status, niveau: m }); if (hits.length >= 3) break; }
      const v = { ...R.vuePro(n), offreEnLigne: n.statut === 'offre_dispo' };
      if (hits.length) pourVous.push({ ...v, stock: hits.sort((x, y) => (x.niveau === 'confirme' ? 0 : 1) - (y.niveau === 'confirme' ? 0 : 1)) });
      else if (autres.length < 150) autres.push(v);
    }
    // Ancien format (écran actuel) : recherches anonymes et demandes, conservés le temps de la nouvelle interface.
    const recherches = ouverts.filter((n) => n.src && n.src.recherche + n.src.wa > 0 && !(n.src.demande + n.src.alerte)).slice(0, 80)
      .map((n) => ({ type: String(n.key).startsWith('ref:') ? 'ref' : 'texte', q: n.label, n: n.signaux, last: n.last, veh: (n.veh || []).slice(0, 3) }));
    const demandes = ouverts.filter((n) => n.src && n.src.demande > 0).slice(0, 80)
      .map((n) => ({ label: n.label, veh: (n.veh || [])[0] || '', vk: n.vk || '', pk: n.pk || '', n: n.personnes || n.src.demande, last: n.last }));
    return res.status(200).json({ pourVous: pourVous.slice(0, 100), autres, masques: masques.size, recherches, demandes });
  }
  if (b.action === 'besoin-masquer') {
    // « Pas pour moi » : le besoin disparaît de la liste de la boutique (réversible avec afficher:true).
    const key = String(b.key || '').slice(0, 120); if (!key) throw C.httpErr(400, 'Besoin manquant');
    const set = new Set(Array.isArray(seller.besoinsMasques) ? seller.besoinsMasques : []);
    if (b.afficher) set.delete(key); else set.add(key);
    await C.patchDoc(sb, 'comptes', sid, { besoinsMasques: [...set].slice(-500) });
    return res.status(200).json({ ok: true, masques: set.size });
  }
  if (b.action === 'demandes' || b.action === 'prevenir') {
    // Rapproche le stock du vendeur des recherches acheteurs (alertes + « Je cherche »), sans révéler qui cherche.
    let q = sb.from('annonces').select('id,data').eq('data->>sellerId', sid).in('data->>status', b.action === 'prevenir' ? ['active'] : ['active', 'stock', 'brouillon', 'retiree']).limit(5000);
    if (b.action === 'prevenir') q = q.eq('id', String(b.aid || ''));
    const { data: ann } = await q;
    const [{ data: als }, { data: dms }] = await Promise.all([sb.from('alertes').select('data').limit(10000), sb.from('demandes').select('data').limit(5000)]);
    const now = Date.now();
    const alertes = (als || []).map((r) => r.data || {}).filter((x) => R.alerteBesoin(x) && x.userId !== sid);
    const demandes = (dms || []).map((r) => r.data || {}).filter((x) => R.demandeOuverte(x, now) && x.userId !== sid);
    const res2 = {};
    // Règle de rapprochement unique (lib/registre) : « confirme » = fiable, « a_verifier » = à vérifier.
    for (const row of ann || []) {
      const a = { ...(row.data || {}), id: row.id };
      const qui = new Set(); let fiable = false; const exemples = [];
      for (const s2 of [...alertes, ...demandes]) {
        const m = R.match(s2, a); if (m === 'aucun') continue;
        qui.add(s2.userId); if (m === 'confirme') fiable = true;
        if (exemples.length < 3) exemples.push([s2.label || s2.ref, s2.veh].filter(Boolean).join(' · '));
      }
      if (qui.size) res2[row.id] = { n: qui.size, users: [...qui], fiable, exemples, status: a.status };
    }
    if (b.action === 'demandes') return res.status(200).json({ match: Object.fromEntries(Object.entries(res2).map(([k, v]) => [k, v.n])), detail: Object.fromEntries(Object.entries(res2).map(([k, v]) => [k, { n: v.n, fiable: v.fiable, exemples: v.exemples, status: v.status }])) });
    const a = (ann || [])[0]; const m = a && (a.data || {}).status === 'active' && res2[a.id];
    if (!m) return res.status(200).json({ envoyes: 0 });
    let envoyes = 0;
    for (const u of m.users.slice(0, 30)) {
      const { error: dup } = await sb.from('vehicules').insert({ id: `notif:prevenir:${a.id}:${u}`, data: { at: Date.now() } });
      if (dup) continue; // déjà prévenu pour cette pièce
      const c = await C.getDoc(sb, 'comptes', u);
      if (!c || !c.email || (c.notifs && c.notifs.alertes === false)) continue;
      const d = a.data;
      await C.sendMail({ to: c.email, subject: `Une pièce correspond à votre recherche : ${d.titre}`, title: 'Ce que vous cherchez est disponible',
        html: `<p><b>${C.esc(d.vendeur && d.vendeur.nom || 'Un vendeur')}</b> propose <b>${C.esc(d.titre)}</b> à <b>${C.eur(+d.prix)}</b>${C.etatTxt(d) ? ', ' + C.etatTxt(d) : ''}.</p><p>Vérifiez la compatibilité avec votre plaque avant d’acheter : le paiement reste bloqué jusqu’à la réception.</p>${C.mailBtn('Voir la pièce', `${C.APP_URL}/#annonce-${a.id}`)}` });
      envoyes++;
    }
    return res.status(200).json({ envoyes });
  }
  if (b.action === 'bulk') {
    // Édition groupée de SES annonces : { ids:[…≤500], patch:{ remisePct | baisse | paliers | minQte | visibilite | status:'retiree' } }
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))].slice(0, 500);
    const p = b.patch || {};
    if (!ids.length) throw C.httpErr(400, 'Aucune annonce sélectionnée');
    const { data } = await sb.from('annonces').select('id,data').in('id', ids);
    const now = Date.now(); const docs = []; const refus = [];
    for (const row of data || []) {
      const a = { ...row.data, id: row.id };
      if (a.sellerId !== sid) continue; // jamais l'annonce d'un autre
      if (!['active'].includes(a.status)) continue; // masquée par la modération : figée
      if ('remisePct' in p) { // remise ponctuelle : baisse réelle du prix (tracée dans l'historique par la base)
        const pct = Math.max(0, Math.min(80, Number(p.remisePct) || 0));
        const nouveau = Math.round(+a.prix * (1 - pct / 100) * 10) / 10;
        if (a.baisse && a.baisse.on && nouveau < +a.baisse.plancher) { refus.push({ id: a.id, raison: 'sous le prix plancher' }); continue; }
        a.prix = nouveau;
        if (a.baisse && a.baisse.on) a.baisse = { ...a.baisse, depart: nouveau, etape: 0, next: now + a.baisse.jours * B.DAY, fini: false };
      }
      if (p.baisse) { // { action:'activer'|'suspendre'|'reprendre'|'desactiver', pct, jours, plancher | plancherPct }
        const q = p.baisse;
        if (q.action === 'activer') {
          const r = B.regle(+a.prix, q, a.baisse);
          if (r.erreur) { refus.push({ id: a.id, raison: r.erreur }); continue; }
          a.baisse = r;
        } else if (a.baisse) {
          if (q.action === 'suspendre') a.baisse = { ...a.baisse, suspendu: true };
          if (q.action === 'reprendre') a.baisse = { ...a.baisse, suspendu: false, next: Math.max(+a.baisse.next || 0, now + B.DAY) };
          if (q.action === 'desactiver') a.baisse = { ...a.baisse, on: false };
        }
      }
      if ('paliers' in p) a.paliers = (Array.isArray(p.paliers) ? p.paliers : []).slice(0, 5)
        .map((x) => ({ min: Math.max(2, Math.min(100000, parseInt(x.min, 10) || 0)), pct: Math.max(1, Math.min(80, Number(x.pct) || 0)) }))
        .filter((x) => x.min >= 2 && x.pct > 0);
      if ('minQte' in p) a.minQte = Math.max(1, Math.min(10000, parseInt(p.minQte, 10) || 1));
      if ('visibilite' in p) a.visibilite = p.visibilite === 'pro' ? 'pro' : 'public';
      if (p.status === 'retiree') a.status = 'retiree';
      a.updatedAt = now; docs.push(a);
    }
    for (let i = 0; i < docs.length; i += 250) {
      const { error } = await sb.from('annonces').upsert(docs.slice(i, i + 250).map((d) => ({ id: d.id, data: d })));
      if (error) throw C.httpErr(500, 'Mise à jour impossible');
    }
    return res.status(200).json({ updated: docs.length, docs, refus });
  }
  if (b.action !== 'batch') throw C.httpErr(400, 'Action inconnue');
  const importId = String(b.importId || '').replace(/[^a-z0-9]/gi, '').slice(0, 24);
  if (!importId) throw C.httpErr(400, 'Identifiant d’import manquant');

  let r;
  try { r = await S.upsertStock(sb, seller, b.rows, { mode: b.mode, defaults: b.defaults, source: 'import' }); }
  catch (e) { throw C.httpErr(e.status || 500, e.message); }

  // Cumul du rapport d'import (une entrée par import, mise à jour à chaque lot)
  const hid = `import:${sid}:${importId}`;
  const { data: prev } = await sb.from('vehicules').select('data').eq('id', hid).maybeSingle();
  const h = (prev && prev.data) || { id: importId, at: Date.now(), file: String((b.meta && b.meta.file) || 'Copier-coller').slice(0, 120), mode: b.mode, total: +(b.meta && b.meta.total) || 0,
    created: 0, updated: 0, retired: 0, unchanged: 0, skipped: 0, errors: [] };
  for (const k of ['created', 'updated', 'retired', 'unchanged', 'skipped']) h[k] += r[k];
  h.errors = h.errors.concat(r.errors).slice(0, 500);
  h.nErrors = (h.nErrors || 0) + r.errors.length;
  if (b.last) h.doneAt = Date.now();
  await sb.from('vehicules').upsert({ id: hid, data: h });
  res.status(200).json({ ...r, report: { ...h, errors: undefined } });
});
