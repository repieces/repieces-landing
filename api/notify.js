// POST /api/notify { type, id } — e-mails transactionnels déclenchés par une action dans l'app.
// Le serveur relit l'objet en base, vérifie que l'appelant est bien l'auteur de l'action,
// puis écrit au bon destinataire. Rien n'est envoyé deux fois pour le même événement (sauf messages, regroupés).
// Types : offre, offre_reponse, expedie, message, litige, retour, demande, annonce (alertes acheteurs).
const C = require('../lib/common');

const ADMIN = process.env.NOTIFY_TO || 'contact@repieces.fr';
const btn = (label, hash) => `<p><a href="${C.APP_URL}/${hash || ''}" style="display:inline-block;background:#5B21B6;color:#fff;text-decoration:none;padding:10px 16px;border-radius:10px;font-weight:700">${label}</a></p>`;

async function once(sb, key) {
  const id = 'notif:' + key;
  const { data } = await sb.from('vehicules').select('id').eq('id', id).maybeSingle();
  if (data) return false;
  await sb.from('vehicules').upsert({ id, data: { at: Date.now() } });
  return true;
}
async function mailTo(sb, compteId, msg) {
  const c = await C.getDoc(sb, 'comptes', compteId);
  if (!c || !c.email || (c.notifs && c.notifs[msg.pref] === false)) return false;
  return C.sendMail({ to: c.email, subject: msg.subject, title: msg.title, html: msg.html });
}

module.exports = C.handler(async (req, res) => {
  const sb = C.admin();
  const user = await C.requireUser(req, sb);
  const me = user.id;
  const { type } = req.json || {};
  const id = String((req.json && req.json.id) || '').slice(0, 80);
  if (!id) throw C.httpErr(400, 'Identifiant manquant');
  let sent = 0;

  if (type === 'offre') {
    const o = await C.getDoc(sb, 'offres', id);
    if (!o || o.buyerId !== me) throw C.httpErr(403, 'Accès refusé');
    if (await once(sb, `offre:${id}`)) sent += +(await mailTo(sb, o.sellerId, { pref: 'offres', subject: `Nouvelle offre : ${C.eur(+o.prix)} pour ${o.titre || 'votre pièce'}`, title: 'Vous avez reçu une offre',
      html: `<p>Un acheteur propose <b>${C.eur(+o.prix)}</b> pour « ${C.esc(o.titre || '')} » (prix affiché ${C.eur(+o.prixInitial || 0)}).</p>${o.msg ? `<p>« ${C.esc(String(o.msg).slice(0, 300))} »</p>` : ''}<p>Acceptez, refusez ou contre-proposez sous 48 h.</p>${btn('Répondre à l’offre', '#ventes')}` }));
  } else if (type === 'offre_reponse') {
    const o = await C.getDoc(sb, 'offres', id);
    if (!o || o.sellerId !== me || !['acceptee', 'refusee', 'contre'].includes(o.status)) throw C.httpErr(403, 'Accès refusé');
    const t = { acceptee: [`Offre acceptée : ${o.titre || ''} à ${C.eur(+o.prix)}`, 'Votre offre est acceptée', `Le vendeur accepte <b>${C.eur(+o.prix)}</b>. Finalisez l’achat au prix convenu depuis l’annonce.`],
      refusee: [`Offre refusée : ${o.titre || ''}`, 'Votre offre n’a pas été retenue', 'Le vendeur a décliné votre proposition. Vous pouvez toujours acheter au prix affiché ou faire une autre offre.'],
      contre: [`Contre-proposition : ${o.titre || ''} à ${C.eur(+o.contre)}`, 'Le vendeur vous fait une contre-proposition', `Le vendeur propose <b>${C.eur(+o.contre)}</b>. Achetez à ce prix depuis l’annonce si cela vous convient.`] }[o.status];
    if (await once(sb, `offre_rep:${id}:${o.status}`)) sent += +(await mailTo(sb, o.buyerId, { pref: 'offres', subject: t[0], title: t[1], html: `<p>${t[2]}</p>${btn('Voir l’annonce', '#annonce-' + o.aid)}` }));
  } else if (type === 'expedie') {
    const o = await C.getDoc(sb, 'commandes', id);
    if (!o || o.sellerId !== me || o.status !== 'expediee') throw C.httpErr(403, 'Accès refusé');
    if (await once(sb, `expedie:${id}`)) sent += +(await mailTo(sb, o.buyerId, { pref: 'commandes', subject: `Votre colis est parti${o.tracking ? ' · suivi ' + o.tracking : ''}`, title: 'Votre pièce est en route',
      html: `<p>« ${C.esc(o.titre)} » vient d’être expédiée${o.carrier ? ` par ${C.esc(o.carrier)}` : ''}${o.tracking ? `, numéro de suivi <b>${C.esc(o.tracking)}</b>` : ''}.</p><p>À réception, vérifiez la pièce puis confirmez dans l’appli : c’est ce qui libère le paiement du vendeur. Un souci ? « Signaler un problème » bloque les fonds.</p>${btn('Suivre ma commande', '#commandes')}` }));
  } else if (type === 'message') {
    const m = await C.getDoc(sb, 'messages', id);
    if (!m || m.from !== me || !m.to) throw C.httpErr(403, 'Accès refusé');
    const slot = Math.floor(Date.now() / (15 * 60 * 1000)); // au plus un e-mail par fil et par quart d'heure
    if (await once(sb, `msg:${m.to}:${m.thread || ''}:${slot}`)) {
      const from = await C.getDoc(sb, 'comptes', me);
      sent += +(await mailTo(sb, m.to, { pref: 'messages', subject: `Nouveau message de ${from && from.nom ? from.nom : 'un membre Repieces'}`, title: 'Vous avez un nouveau message',
        html: `<p>« ${C.esc(String(m.text || m.texte || '').slice(0, 400))} »</p>${btn('Répondre', '#messages')}<p style="font-size:12px;color:#6E6C82">Pour votre sécurité, gardez les échanges et le paiement sur Repieces.</p>` }));
    }
  } else if (type === 'litige' || type === 'retour') {
    const o = await C.getDoc(sb, 'commandes', id);
    if (!o || o.buyerId !== me || o.status !== (type === 'litige' ? 'litige' : 'retour')) throw C.httpErr(403, 'Accès refusé');
    if (await once(sb, `${type}:${id}`)) {
      const no = C.invoiceNo(o);
      const what = type === 'litige' ? 'un problème' : 'un retour (rétractation)';
      await C.sendMail({ to: ADMIN, subject: `${type === 'litige' ? 'Litige' : 'Retour'} ouvert · ${no} · ${o.titre}`, title: `Arbitrage à faire : ${type}`, html: `<p>L’acheteur signale ${what} sur la commande ${no} (« ${C.esc(o.titre)} », ${C.eur(o.total)}). Les fonds restent bloqués.</p>${btn('Ouvrir l’administration', '#admin')}` });
      sent += 1 + +(await mailTo(sb, o.sellerId, { pref: 'commandes', subject: `${type === 'litige' ? 'Litige' : 'Retour'} sur la vente ${no}`, title: type === 'litige' ? 'L’acheteur signale un problème' : 'L’acheteur retourne la pièce',
        html: `<p>Sur « ${C.esc(o.titre)} », l’acheteur a ouvert ${what}. Les fonds restent bloqués le temps que Repieces examine le dossier (48 h). Vous pouvez répondre dans la messagerie de la commande.</p>${btn('Voir la vente', '#ventes')}` }));
    }
  } else if (type === 'demande') {
    const d = await C.getDoc(sb, 'demandes', id);
    if (!d || d.userId !== me) throw C.httpErr(403, 'Accès refusé');
    if (await once(sb, `demande:${id}`)) { await C.sendMail({ to: ADMIN, subject: `Je cherche : ${d.label || d.texte || 'pièce'}`, title: 'Nouvelle demande « Je cherche »', html: `<p>${C.esc(d.label || '')} ${d.texte ? '— ' + C.esc(String(d.texte).slice(0, 300)) : ''}</p>` }); sent++; }
  } else if (type === 'annonce') {
    const a = await C.getDoc(sb, 'annonces', id);
    if (!a || a.sellerId !== me || a.status !== 'active') throw C.httpErr(403, 'Accès refusé');
    if (await once(sb, `annonce:${id}`)) {
      const { data } = await sb.from('alertes').select('data').limit(2000);
      const compat = new Set((a.compat || []).map(String));
      const refs = new Set((a.refs || []).map((r) => String(r).replace(/[\s.\-]/g, '').toUpperCase()));
      const seen = new Set();
      for (const row of data || []) {
        const al = row.data || {};
        if (!al.userId || al.userId === me || seen.has(al.userId)) continue;
        const byRef = al.ref && refs.has(String(al.ref).replace(/[\s.\-]/g, '').toUpperCase());
        const byVeh = al.vk && compat.has(String(al.vk)) && (!al.pk || !a.pk || al.pk === a.pk);
        if (!byRef && !byVeh) continue;
        seen.add(al.userId);
        sent += +(await mailTo(sb, al.userId, { pref: 'alertes', subject: `Disponible : ${a.titre}`, title: 'La pièce que vous cherchez est en ligne',
          html: `<p>« ${C.esc(a.titre)} » vient d’être publiée à <b>${C.eur(+a.prix)}</b>${al.label ? ` (votre alerte : ${C.esc(al.label)})` : ''}. Les pièces de déstockage partent vite.</p>${btn('Voir la pièce', '#annonce-' + a.id)}` }));
        if (seen.size >= 50) break;
      }
    }
  } else throw C.httpErr(400, 'Type inconnu');

  res.status(200).json({ ok: true, sent });
});
