// POST /api/stock-import — import de stock professionnel (fichier Excel/CSV ou copier-coller), par lots de 500 lignes.
// body.action :
//   'batch'   : { importId, rows:[{line, marque, ref, qty, price, designation?, public_price?, poids?, ean?, category?}], mode, defaults, last?, meta? }
//               → bilan du lot ; au dernier lot (last:true), le rapport complet est archivé dans l'historique.
//   'history' : 20 derniers imports du compte (bilan + erreurs).
//   'recherchees' : références et pièces cherchées par les acheteurs (anonyme), pour la marketplace inversée.
// Réservé aux comptes professionnels (garage, magasin, distributeur, fournisseur) et à l'admin.
const C = require('../lib/common');
const B = require('../lib/baisse');
const S = require('../lib/stock');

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
    // Sources : recherches par référence ou par texte restées sans résultat (30 j) + demandes « Je cherche » ouvertes (90 j).
    const since = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const [{ data: ms }, { data: dms }] = await Promise.all([
      sb.from('vehicules').select('id,data').like('id', 'miss:%').limit(20000),
      sb.from('demandes').select('data').limit(3000)]);
    const agg = new Map();
    for (const r of ms || []) { const [, day, type, ...rest] = r.id.split(':'); if (day < since) continue; if (type !== 'ref' && type !== 'texte') continue; const k = type + ':' + rest.join(':'); const d = r.data || {};
      const a = agg.get(k) || { type, q: d.q, n: 0, last: 0, veh: [] }; a.n += d.n || 0; if ((d.last || 0) > a.last) { a.last = d.last; a.q = d.q || a.q; }
      for (const v of d.veh || []) if (!a.veh.includes(v) && a.veh.length < 3) a.veh.push(v); agg.set(k, a); }
    const recherches = [...agg.values()].filter((x) => x.q && String(x.q).length >= 3).sort((x, y) => y.n - x.n || y.last - x.last).slice(0, 80);
    const dg = new Map();
    for (const r of dms || []) { const d = r.data || {}; if (d.status !== 'ouverte' || d.userId === sid) continue; if (d.createdAt && Date.now() - d.createdAt > 90 * 864e5) continue;
      const k = (d.vk || '') + '|' + (d.pk || '') + '|' + String(d.label || '').toLowerCase().trim(); const g = dg.get(k) || { label: d.label, veh: d.veh || '', vk: d.vk || '', pk: d.pk || '', n: 0, last: 0 };
      g.n++; g.last = Math.max(g.last, d.createdAt || 0); dg.set(k, g); }
    const demandes = [...dg.values()].sort((x, y) => y.n - x.n || y.last - x.last).slice(0, 80);
    return res.status(200).json({ recherches, demandes });
  }
  if (b.action === 'demandes' || b.action === 'prevenir') {
    // Rapproche le stock du vendeur des recherches acheteurs (alertes + « Je cherche »), sans révéler qui cherche.
    const norm = (r) => String(r || '').replace(/[\s.\-]/g, '').toUpperCase();
    const mots = (t) => new Set(String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 3));
    let q = sb.from('annonces').select('id,data').eq('data->>sellerId', sid).in('data->>status', b.action === 'prevenir' ? ['active'] : ['active', 'stock', 'brouillon', 'retiree']).limit(5000);
    if (b.action === 'prevenir') q = q.eq('id', String(b.aid || ''));
    const { data: ann } = await q;
    const [{ data: als }, { data: dms }] = await Promise.all([sb.from('alertes').select('data').limit(5000), sb.from('demandes').select('data').limit(3000)]);
    const alertes = (als || []).map((r) => r.data || {}).filter((x) => x.userId && x.userId !== sid && x.type !== 'suivi');
    const demandes = (dms || []).map((r) => r.data || {}).filter((x) => x.userId && x.userId !== sid && x.status === 'ouverte');
    const res2 = {};
    for (const row of ann || []) {
      const a = row.data || {}; const refs = new Set((a.refs || []).map(norm)); const compat = new Set((a.compat || []).map(String)); const mt = mots(a.titre);
      const qui = new Set(); let fiable = false; const exemples = [];
      for (const al of alertes) { const byRef = al.ref && refs.has(norm(al.ref)); if (byRef || (al.vk && compat.has(String(al.vk)) && (!al.pk || !a.pk || al.pk === a.pk))) { qui.add(al.userId); fiable = true; if (exemples.length < 3) exemples.push(al.label || al.ref || ''); } }
      for (const d of demandes) { const toks = String(`${d.label || ''} ${d.texte || ''}`).toUpperCase().split(/[^A-Z0-9.\-]+/).map(norm).filter((x) => x.length >= 5); const byRef = toks.some((x) => refs.has(x)); const commun = [...mots(d.label)].filter((w) => mt.has(w)).length; const byVeh = d.vk && compat.has(String(d.vk)) && (d.pk ? d.pk === a.pk : commun >= 1);
        if (byRef || byVeh || commun >= 2) { qui.add(d.userId); if (byRef || byVeh) fiable = true; if (exemples.length < 3) exemples.push([d.label, d.veh].filter(Boolean).join(' · ')); } }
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
