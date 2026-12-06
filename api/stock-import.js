// POST /api/stock-import — import de stock professionnel (fichier Excel/CSV ou copier-coller), par lots de 500 lignes.
// body.action :
//   'batch'   : { importId, rows:[{line, marque, ref, qty, price, designation?, public_price?, ean?, category?}], mode, defaults, last?, meta? }
//               → bilan du lot ; au dernier lot (last:true), le rapport complet est archivé dans l'historique.
//   'history' : 20 derniers imports du compte (bilan + erreurs).
// Réservé aux comptes professionnels (garage, magasin, distributeur, fournisseur) et à l'admin.
const C = require('../lib/common');
const S = require('../lib/stock');

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const seller = await C.getDoc(sb, 'comptes', user.id);
  if (!seller) throw C.httpErr(403, 'Compte introuvable');
  if (seller.type === 'particulier' && !C.isAdminUser(user, seller)) throw C.httpErr(403, 'L’import de stock est réservé aux comptes professionnels.');
  if (seller.statut && seller.statut !== 'actif') throw C.httpErr(403, 'Compte suspendu.');
  const b = req.json || {};

  if (b.action === 'history') {
    const { data } = await sb.from('vehicules').select('id,data').like('id', `import:${user.id}:%`).order('id', { ascending: false }).limit(20);
    return res.status(200).json({ imports: (data || []).map((r) => r.data) });
  }
  if (b.action === 'bulk') {
    // Édition groupée de SES annonces : { ids:[…≤500], patch:{ remisePct | paliers | minQte | visibilite | status:'retiree' } }
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(String))].slice(0, 500);
    const p = b.patch || {};
    if (!ids.length) throw C.httpErr(400, 'Aucune annonce sélectionnée');
    const { data } = await sb.from('annonces').select('id,data').in('id', ids);
    const now = Date.now(); const docs = [];
    for (const row of data || []) {
      const a = { ...row.data, id: row.id };
      if (a.sellerId !== user.id) continue; // jamais l'annonce d'un autre
      if (!['active'].includes(a.status)) continue; // masquée par la modération : figée
      if ('remisePct' in p) {
        const pct = Math.max(0, Math.min(80, Number(p.remisePct) || 0));
        const base = +a.prixRef > +a.prix ? +a.prixRef : +a.prix;
        a.prix = Math.round(base * (1 - pct / 100) * 100) / 100; a.prixRef = pct ? base : null;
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
    return res.status(200).json({ updated: docs.length, docs });
  }
  if (b.action !== 'batch') throw C.httpErr(400, 'Action inconnue');
  const importId = String(b.importId || '').replace(/[^a-z0-9]/gi, '').slice(0, 24);
  if (!importId) throw C.httpErr(400, 'Identifiant d’import manquant');

  let r;
  try { r = await S.upsertStock(sb, seller, b.rows, { mode: b.mode, defaults: b.defaults, source: 'import' }); }
  catch (e) { throw C.httpErr(e.status || 500, e.message); }

  // Cumul du rapport d'import (une entrée par import, mise à jour à chaque lot)
  const hid = `import:${user.id}:${importId}`;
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
