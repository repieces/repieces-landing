// Tâche quotidienne (Vercel Cron) : applique les baisses automatiques arrivées à échéance.
// Sûre si elle tourne deux fois : chaque baisse est verrouillée sur sa date d'échéance (`next`),
// une seconde exécution ne retrouve plus la même échéance et ne baisse donc rien.
// Jamais sous le prix plancher. Prévient le vendeur (résumé du jour) et les acheteurs intéressés.
const C = require('../../lib/common');
const B = require('../../lib/baisse');

const MAX_ANNONCES = 400, MAX_MAILS = 120;
const norm = (r) => String(r || '').replace(/[\s.\-]/g, '').toUpperCase();

async function premiereFois(sb, key) {
  const { error } = await sb.from('vehicules').insert({ id: 'notif:' + key, data: { at: Date.now() } });
  return !error; // clé déjà présente = déjà envoyé
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'non autorisé' });
  const sb = C.admin();
  const now = Date.now();
  const { data, error } = await sb.from('annonces').select('id,data')
    .eq('data->>status', 'active').eq('data->baisse->>on', 'true').limit(5000);
  if (error) return res.status(500).json({ error: error.message });

  const dues = (data || []).map((r) => ({ ...r.data, id: r.id }))
    .filter((a) => a.baisse && !a.baisse.suspendu && !a.baisse.fini && a.baisse.next && +a.baisse.next <= now && (+a.qte || 0) > 0)
    .slice(0, MAX_ANNONCES);

  const faites = []; let finies = 0;
  for (const a of dues) {
    const b = a.baisse; const etape = (+b.etape || 0) + 1;
    const nouveau = B.prixEtape(b, etape);
    const lockNext = String(b.next);
    let next = +b.next + b.jours * B.DAY; if (next <= now) next = now + b.jours * B.DAY;
    let doc;
    if (nouveau >= +a.prix - 0.001) { // déjà au plancher (ou prix modifié à la main plus bas) : la baisse s'arrête
      doc = { ...a, baisse: { ...b, fini: true, next: null, majAt: now } }; finies++;
    } else {
      doc = { ...a, prix: nouveau, baisse: { ...b, etape, next: nouveau <= +b.plancher ? null : next, fini: nouveau <= +b.plancher, derniere: now, majAt: now } };
    }
    const { id, ...d } = doc;
    const { data: upd, error: e2 } = await sb.from('annonces').update({ data: { ...d, id } })
      .eq('id', id).eq('data->baisse->>next', lockNext).select('id');
    if (e2 || !upd || !upd.length) continue; // déjà traitée par une autre exécution
    if (doc.prix !== a.prix) faites.push({ a, de: +a.prix, a2: doc.prix, etape });
  }

  // Notifications
  let mails = 0;
  if (faites.length) {
    const { data: als } = await sb.from('alertes').select('data').limit(5000);
    const alertes = (als || []).map((r) => r.data || {}).filter((x) => x.userId);
    const parVendeur = {};
    for (const f of faites) {
      (parVendeur[f.a.sellerId] = parVendeur[f.a.sellerId] || []).push(f);
      if (mails >= MAX_MAILS) continue;
      if (!(await premiereFois(sb, `baisse:${f.a.id}:${f.etape}`))) continue;
      const refs = new Set((f.a.refs || []).map(norm)); const compat = new Set((f.a.compat || []).map(String));
      const dest = new Set();
      for (const al of alertes) {
        if (al.userId === f.a.sellerId || dest.has(al.userId)) continue;
        const ok = (al.aid && al.aid === f.a.id) || (al.ref && refs.has(norm(al.ref))) || (al.vk && compat.has(String(al.vk)) && (!al.pk || !f.a.pk || al.pk === f.a.pk));
        if (ok) dest.add(al.userId);
        if (dest.size >= 30) break;
      }
      for (const u of dest) {
        if (mails >= MAX_MAILS) break;
        const c = await C.getDoc(sb, 'comptes', u);
        if (!c || !c.email || (c.notifs && c.notifs.alertes === false)) continue;
        await C.sendMail({ to: c.email, subject: `Prix en baisse : ${f.a.titre} à ${C.eur(f.a2)}`, title: 'Le prix vient de baisser',
          html: `<p><b>${C.esc(f.a.titre)}</b> passe de <s>${C.eur(f.de)}</s> à <b>${C.eur(f.a2)}</b>.</p><p>${[C.etatTxt(f.a), f.a.qte > 1 ? `${f.a.qte} disponibles` : 'dernière disponible'].filter(Boolean).join(' · ').replace(/^./, (x) => x.toUpperCase())}.</p>${C.mailBtn('Voir la pièce', `${C.APP_URL}/#annonce-${f.a.id}`)}` });
        mails++;
      }
    }
    const jour = new Date(now).toISOString().slice(0, 10);
    for (const [sid, list] of Object.entries(parVendeur)) {
      if (mails >= MAX_MAILS) break;
      if (!(await premiereFois(sb, `baisses-vendeur:${sid}:${jour}`))) continue;
      const c = await C.getDoc(sb, 'comptes', sid);
      if (!c || !c.email || (c.notifs && c.notifs.baisses === false)) continue;
      const lignes = list.slice(0, 20).map((f) => `<tr><td style="padding:8px 0;border-top:1px solid #E5E5EA" class="rp-line">${C.esc(f.a.titre)}</td><td class="rp-line" style="padding:8px 0 8px 10px;border-top:1px solid #E5E5EA;text-align:right;white-space:nowrap"><s class="rp-m" style="color:#8E8E93">${C.eur(f.de)}</s> → <b>${C.eur(f.a2)}</b></td></tr>`).join('');
      await C.sendMail({ to: c.email, subject: `${list.length} prix baissé${list.length > 1 ? 's' : ''} automatiquement aujourd’hui`, title: 'Vos baisses automatiques du jour',
        html: `<p>Comme prévu, ${list.length > 1 ? 'ces annonces ont' : 'cette annonce a'} baissé pour se vendre plus vite. Jamais sous votre prix plancher.</p><table role="presentation" width="100%" style="border-collapse:collapse">${lignes}</table>${list.length > 20 ? `<p>… et ${list.length - 20} autres.</p>` : ''}<p class="rp-m" style="color:#6C6C70">Vous pouvez suspendre ou modifier une baisse à tout moment dans Mon stock.</p>${C.mailBtn('Voir mon stock', `${C.APP_URL}/#stock`)}` });
      mails++;
    }
  }
  return res.status(200).json({ echues: dues.length, baissees: faites.length, finies, mails });
};
module.exports.config = { maxDuration: 60 };
