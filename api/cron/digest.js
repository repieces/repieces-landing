// Routines planifiées (Vercel Cron) — e-mail de pilotage envoyé à l'admin Repieces.
//   ?type=jour    (chaque matin)  : commandes non expédiées, colis bloqués, fonds à reverser, litiges,
//                                   nouvelles inscriptions et annonces des dernières 24 h.
//   ?type=semaine (chaque lundi)   : ventes et commissions de la semaine, demandes non satisfaites,
//                                   recherches sans résultat, questions du bot WhatsApp.
// Lecture seule : ne modifie aucune donnée. Une seule exécution par jour / semaine (verrou dans « vehicules »).
const C = require('../../lib/common');
const R = require('../../lib/registre');

const TO = process.env.DIGEST_TO || process.env.NOTIFY_TO || 'contact@repieces.fr';
const DAY = 864e5;
const docs = (rows) => (rows || []).map((r) => ({ ...(r.data || {}), id: r.id, _at: r.created_at ? Date.parse(r.created_at) : 0 }));
const fr = (t) => new Date(t).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: 'short' });
const ago = (t) => { const d = (Date.now() - t) / DAY; return d < 1 ? Math.round(d * 24) + ' h' : Math.floor(d) + ' j'; };
const row = (cells) => `<tr>${cells.map((c, i) => `<td style="padding:6px 8px;border-top:1px solid #eee;${i ? 'text-align:right;white-space:nowrap' : ''}">${c}</td>`).join('')}</tr>`;
const table = (rows, empty) => rows.length ? `<table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px;margin:6px 0 14px">${rows.join('')}</table>` : `<p style="color:#6E6C82;margin:4px 0 14px">${empty}</p>`;
const h = (t, n, tone) => `<h3 style="margin:18px 0 4px;font-size:16px">${t}${n != null ? ` <span style="display:inline-block;min-width:22px;padding:1px 8px;border-radius:10px;background:${tone || '#EDE9FE'};font-size:12px;text-align:center">${n}</span>` : ''}</h3>`;
const kpi = (items) => `<table role="presentation" width="100%" style="border-collapse:separate;border-spacing:6px;margin:6px -6px 8px"><tr>${items.map(([v, l]) => `<td style="background:#F6F4FB;border-radius:12px;padding:12px;text-align:center"><div style="font-size:20px;font-weight:800">${v}</div><div style="font-size:12px;color:#6E6C82">${l}</div></td>`).join('')}</tr></table>`;

async function once(sb, key) { const { error } = await sb.from('vehicules').insert({ id: 'digest:' + key, data: { at: Date.now() } }); return !error; }

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'non autorisé' });
  const type = (req.query && req.query.type) === 'semaine' ? 'semaine' : 'jour';
  const sb = C.admin();
  const now = Date.now();
  const today = new Date().toLocaleDateString('fr-CA', { timeZone: 'Europe/Paris' });
  if (!(req.query && req.query.force) && !(await once(sb, `${type}:${today}`))) return res.status(200).json({ skipped: 'déjà envoyé' });

  const [cmd, ann, cpt, lit, dem] = await Promise.all([
    sb.from('commandes').select('id,data,created_at').order('created_at', { ascending: false }).limit(3000),
    sb.from('annonces').select('id,data,created_at').order('created_at', { ascending: false }).limit(5000),
    sb.from('comptes').select('id,data,created_at').order('created_at', { ascending: false }).limit(3000),
    sb.from('litiges').select('id,data,created_at').limit(1000),
    sb.from('demandes').select('id,data,created_at').limit(3000)]);
  const C2 = docs(cmd.data).filter((c) => !c.test && c.status !== 'attente_paiement');
  const A = docs(ann.data), U = docs(cpt.data), L = docs(lit.data), D = docs(dem.data);
  const nom = (id) => { const c = U.find((x) => x.id === id); return C.esc((c && c.nom) || '—'); };
  let html = '', subject = '';

  if (type === 'jour') {
    const aExp = C2.filter((c) => c.status === 'payee' && c.mode !== 'retrait').sort((a, b) => (a.paidAt || 0) - (b.paidAt || 0));
    const retard = aExp.filter((c) => now - (c.paidAt || c.createdAt || now) > 2 * DAY);
    const bloques = C2.filter((c) => c.status === 'expediee' && now - (c.expedieAt || c.updatedAt || now) > 6 * DAY);
    const retraits = C2.filter((c) => c.status === 'payee' && c.mode === 'retrait');
    const aVerser = C2.filter((c) => c.payoutPending || (c.status === 'terminee' && !c.verse && !c.payout));
    const litiges = L.filter((l) => l.status === 'ouvert');
    const etiq = C2.filter((c) => c.boxtalError && c.status === 'payee');
    const inscrits = U.filter((u) => (u.createdAt || u._at) > now - DAY);
    const nouvelles = A.filter((a) => (a.createdAt || a._at) > now - DAY && a.status !== 'brouillon');
    const kycAtt = U.filter((u) => u.kyc === 'pending');
    const urgent = retard.length + bloques.length + litiges.length + etiq.length;
    subject = `Repieces · ${fr(now)} · ${urgent ? urgent + ' point' + (urgent > 1 ? 's' : '') + ' à traiter' : 'rien d’urgent'}`;
    html += kpi([[aExp.length, 'à expédier'], [bloques.length, 'colis bloqués'], [litiges.length, 'litiges ouverts'], [inscrits.length, 'inscriptions 24 h']]);
    html += h('Commandes non expédiées', aExp.length, retard.length ? '#FDE2E2' : null) + table(aExp.slice(0, 25).map((c) => row([`${C.esc(c.titre)}<br><span style="color:#888;font-size:12px">${nom(c.sellerId)} · ${C.invoiceNo(c)}</span>`, `payée il y a ${ago(c.paidAt || c.createdAt)}${now - (c.paidAt || 0) > 2 * DAY ? ' ⚠️' : ''}`])), 'Aucune commande en attente d’envoi.');
    if (etiq.length) html += h('Étiquettes en erreur', etiq.length, '#FDE2E2') + table(etiq.map((c) => row([C.esc(c.titre), C.esc(String(c.boxtalError).slice(0, 80))])), '');
    html += h('Colis bloqués (expédiés depuis plus de 6 jours)', bloques.length, bloques.length ? '#FDE2E2' : null) + table(bloques.slice(0, 20).map((c) => row([`${C.esc(c.titre)}<br><span style="color:#888;font-size:12px">${(c.boxtal && c.boxtal.tracking && c.boxtal.tracking.number) || c.tracking || 'sans suivi'}</span>`, `expédié il y a ${ago(c.expedieAt || c.updatedAt)}`])), 'Aucun colis bloqué.');
    if (retraits.length) html += h('Retraits en magasin en attente', retraits.length) + table(retraits.slice(0, 15).map((c) => row([C.esc(c.titre), nom(c.sellerId)])), '');
    html += h('Fonds à reverser', aVerser.length) + table(aVerser.slice(0, 20).map((c) => row([`${C.esc(c.titre)} · ${nom(c.sellerId)}`, C.eur(+c.net || 0)])), 'Aucun virement en attente.');
    html += h('Litiges ouverts', litiges.length, litiges.length ? '#FDE2E2' : null) + table(litiges.map((l) => row([`${C.esc(l.categorie || l.motif || 'litige')} · ${C.esc((C2.find((c) => c.id === l.orderId) || {}).titre || '')}`, `ouvert il y a ${ago(l.createdAt || l._at)}`])), 'Aucun litige.');
    if (kycAtt.length) html += h('Identités à vérifier', kycAtt.length) + table(kycAtt.map((u) => row([C.esc(u.nom || u.email || u.id), C.esc(u.type || '')])), '');
    html += h('Nouvelles inscriptions (24 h)', inscrits.length) + table(inscrits.slice(0, 30).map((u) => row([C.esc(u.nom || 'sans nom'), C.esc(u.type || 'particulier') + (u.ville ? ' · ' + C.esc(u.ville) : '')])), 'Aucune nouvelle inscription.');
    html += h('Nouvelles annonces (24 h)', nouvelles.length) + table(nouvelles.slice(0, 30).map((a) => row([`${C.esc(a.titre)}<br><span style="color:#888;font-size:12px">${nom(a.sellerId)}</span>`, `${C.eur(+a.prix || 0)} · ${C.esc(a.status)}`])), 'Aucune nouvelle annonce.');
  } else {
    const since = now - 7 * DAY;
    const ventes = C2.filter((c) => (c.paidAt || c.createdAt || 0) > since && !['annulee', 'remboursee'].includes(c.status));
    const volume = ventes.reduce((s, c) => s + (+c.total || 0), 0), comm = ventes.reduce((s, c) => s + (+c.commission || 0) + (+c.fee || 0), 0);
    const annul = C2.filter((c) => (c.updatedAt || 0) > since && ['annulee', 'remboursee'].includes(c.status));
    const ouvertes = D.filter((d) => R.demandeOuverte(d, now));
    const nouvAnn = A.filter((a) => (a.createdAt || a._at) > since && a.status !== 'brouillon');
    const sinceDay = new Date(since).toISOString().slice(0, 10).replace(/-/g, '');
    const { data: ms } = await sb.from('vehicules').select('id,data').like('id', 'miss:%').limit(20000);
    const agg = new Map();
    for (const r of ms || []) { const [, day, t, ...rest] = r.id.split(':'); if (day < sinceDay || (t !== 'ref' && t !== 'texte')) continue; const d = r.data || {}; if (/^TEST.?REPIECES/i.test(d.q || '')) continue; const k = t + ':' + rest.join(':'); const a = agg.get(k) || { q: d.q, t, n: 0 }; a.n += d.n || 0; agg.set(k, a); }
    const miss = [...agg.values()].sort((a, b) => b.n - a.n).slice(0, 15);
    const { data: wa } = await sb.from('vehicules').select('id,data').like('id', 'wa:%').limit(300);
    const questions = [];
    for (const r of wa || []) { const conv = r.data || {}; for (const m of (conv.turns || []).slice(-30)) { if ((m.at || 0) > since && m.role === 'user' && typeof m.content === 'string' && m.content.trim()) questions.push(m.content.slice(0, 140)); } }
    subject = `Repieces · semaine du ${fr(since)} · ${ventes.length} vente${ventes.length > 1 ? 's' : ''}, ${C.eur(comm)} de commissions`;
    html += kpi([[ventes.length, 'ventes'], [C.eur(volume), 'volume payé'], [C.eur(comm), 'commissions + frais'], [nouvAnn.length, 'nouvelles annonces']]);
    html += h('Ventes de la semaine', ventes.length) + table(ventes.slice(0, 30).map((c) => row([`${C.esc(c.titre)}<br><span style="color:#888;font-size:12px">${nom(c.sellerId)} · ${C.esc(c.status)}</span>`, `${C.eur(+c.total || 0)} · comm. ${C.eur((+c.commission || 0) + (+c.fee || 0))}`])), 'Aucune vente cette semaine.');
    if (annul.length) html += h('Annulations et remboursements', annul.length, '#FDE2E2') + table(annul.map((c) => row([C.esc(c.titre), C.esc(c.annulePar || c.status)])), '');
    // Registre des demandes non satisfaites : besoins les plus demandés + satisfaction de la semaine.
    const reg = await R.load(sb).catch(() => []);
    const top = reg.filter((n) => n.statut === 'ouvert' || n.statut === 'offre_dispo').slice(0, 10);
    const st = R.stats(D, since, now + 1);
    html += h('Registre : besoins les plus demandés', top.length) + kpi([[st.creees, 'demandes créées'], [st.satisfaites, 'trouvées sur Repieces'], [st.taux == null ? '—' : Math.round(st.taux * 100) + ' %', 'taux de satisfaction'], [st.delaiMedianJours == null ? '—' : st.delaiMedianJours + ' j', 'délai médian']])
      + table(top.map((n) => row([`${C.esc(n.label || (n.refs || [])[0] || n.key)}${(n.veh || [])[0] ? ` · <span style="color:#888">${C.esc(n.veh[0])}</span>` : ''}`, `${n.signaux || 0} signal${(n.signaux || 0) > 1 ? 'aux' : ''}${n.statut === 'offre_dispo' ? ' · offre en ligne' : ''}`])), 'Registre vide pour l’instant.');
    html += h('Demandes « Je cherche » non satisfaites', ouvertes.length) + table(ouvertes.slice(0, 20).map((d) => row([`${C.esc(d.label || '')}${d.veh ? ` · <span style="color:#888">${C.esc(d.veh)}</span>` : ''}`, `il y a ${ago(d.createdAt || d._at)}`])), 'Aucune demande ouverte.');
    html += h('Recherches sans résultat (7 j)', miss.length) + table(miss.map((x) => row([`${x.t === 'ref' ? '<code>' + C.esc(x.q) + '</code>' : C.esc(x.q)}`, x.n + ' fois'])), 'Aucune recherche restée sans résultat.');
    html += h('Questions posées au bot WhatsApp (7 j)', questions.length) + (questions.length ? `<ul style="margin:6px 0 14px;padding-left:18px;font-size:14px">${questions.slice(-25).map((q) => `<li style="margin:3px 0">${C.esc(q)}</li>`).join('')}</ul><p style="color:#6E6C82;font-size:13px">À relire : celles où le bot a mal répondu sont des réponses types à améliorer.</p>` : '<p style="color:#6E6C82">Aucune question cette semaine.</p>');
  }
  html += `<p style="margin-top:18px">${C.mailBtn('Ouvrir l’administration', `${C.APP_URL}/#admin`)}</p><p style="font-size:12px;color:#888">Rapport automatique ${type === 'jour' ? 'quotidien' : 'hebdomadaire'} de Repieces, lecture seule.</p>`;
  const ok = await C.sendMail({ to: TO, subject, note: false, title: type === 'jour' ? 'Votre point du matin' : 'Votre récap de la semaine', html });
  return res.status(200).json({ ok, type, to: TO });
};
