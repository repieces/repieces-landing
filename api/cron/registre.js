// Tâche quotidienne (Vercel Cron, 05:10 UTC) : registre des demandes non satisfaites.
//  1. Demandes « Je cherche » : rappel 7 jours avant l'expiration (lien pour prolonger), puis expiration à 90 jours.
//  2. Reconstruction du registre (lignes need: de la table vehicules, sans donnée personnelle).
//  3. Le lundi : récap facultatif aux pros dont le stock correspond à des pièces recherchées cette semaine
//     (désactivable : Compte → E-mails → « Pièces recherchées par les acheteurs »). Aucun objectif, aucune relance.
// Sûre si elle tourne deux fois : chaque e-mail est verrouillé (clé notif:…).
const C = require('../../lib/common');
const R = require('../../lib/registre');

const DAY = R.DAY;
const MAX_MAILS = 150;

async function premiereFois(sb, key) {
  const { error } = await sb.from('vehicules').insert({ id: 'notif:' + key, data: { at: Date.now() } });
  return !error;
}

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'non autorisé' });
  const sb = C.admin();
  const now = Date.now();
  let mails = 0, rappels = 0, expirees = 0;

  // 1. Expiration et rappel J-7
  const { data: dm, error } = await sb.from('demandes').select('id,data').eq('data->>status', 'ouverte').limit(5000);
  if (error) return res.status(500).json({ error: error.message });
  for (const row of dm || []) {
    const d = { ...(row.data || {}), id: row.id };
    if (!d.createdAt) continue;
    const fin = R.demandeFin(d);
    if (fin <= now) {
      const { error: e2 } = await sb.from('demandes').update({ data: { ...d, status: 'expiree', expireeAt: now } }).eq('id', d.id).eq('data->>status', 'ouverte');
      if (!e2) expirees++;
      continue;
    }
    if (fin - now <= 7 * DAY && mails < MAX_MAILS && d.userId && (await premiereFois(sb, `demande-j7:${d.id}:${fin}`))) {
      const c = await C.getDoc(sb, 'comptes', d.userId);
      if (!c || !c.email || (c.notifs && c.notifs.alertes === false)) continue;
      const jours = Math.max(1, Math.ceil((fin - now) / DAY));
      const ok = await C.sendMail({ to: c.email, subject: `Votre demande « ${d.label || 'pièce'} » expire dans ${jours} jour${jours > 1 ? 's' : ''}`, title: 'Vous cherchez toujours cette pièce ?',
        html: `<p>Votre demande « ${C.esc(d.label || 'une pièce')} »${d.veh ? ` pour ${C.esc(d.veh)}` : ''} sera close le ${new Date(fin).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'long' })}.</p><p>Vous la cherchez encore ? Prolongez-la de 90 jours en un clic. Vous l’avez trouvée ? Clôturez-la pour ne plus recevoir d’e-mails.</p>${C.mailBtn('Gérer ma demande', `${C.APP_URL}/#demandes`)}`, note: false });
      if (ok) { mails++; rappels++; }
    }
  }

  // 2. Registre
  let besoins = [];
  try { besoins = await R.rebuild(sb, now); } catch (e) { console.error(e); return res.status(500).json({ error: e.message, expirees, rappels }); }

  // 3. Le lundi : récap facultatif aux pros (pièces recherchées depuis 7 jours qui correspondent à leur stock)
  let recaps = 0;
  const lundi = new Date(now).getUTCDay() === 1;
  if (lundi) {
    const semaine = new Date(now).toISOString().slice(0, 10);
    const recents = besoins.filter((n) => (n.statut === 'ouvert' || n.statut === 'offre_dispo') && (n.last || 0) > now - 7 * DAY);
    if (recents.length) {
      const [{ data: pros }, { data: ann }] = await Promise.all([
        sb.from('comptes').select('id,data').neq('data->>type', 'particulier').limit(3000),
        sb.from('annonces').select('id,data').in('data->>status', ['active', 'stock', 'brouillon', 'retiree']).limit(20000)]);
      const parVendeur = new Map();
      for (const r of ann || []) { const a = { ...(r.data || {}), id: r.id }; if (!a.sellerId) continue; if (!parVendeur.has(a.sellerId)) parVendeur.set(a.sellerId, []); parVendeur.get(a.sellerId).push(a); }
      for (const p of pros || []) {
        if (mails >= MAX_MAILS) break;
        const c = { ...(p.data || {}), id: p.id };
        if (!c.email || !c.type || (c.statut && c.statut !== 'actif') || (c.notifs && (c.notifs.besoins === false || c.notifs.alertes === false))) continue;
        const stock = parVendeur.get(c.id); if (!stock || !stock.length) continue;
        const masques = new Set(c.besoinsMasques || []);
        const lignes = [];
        for (const n of recents) {
          if (masques.has(n.key)) continue;
          const hit = stock.find((a) => R.match(n, a) !== 'aucun');
          if (hit) lignes.push({ n, a: hit });
          if (lignes.length >= 10) break;
        }
        if (!lignes.length || !(await premiereFois(sb, `besoins-hebdo:${c.id}:${semaine}`))) continue;
        const rows = lignes.map(({ n, a }) => `<tr><td class="rp-line" style="padding:8px 0;border-top:1px solid #E5E5EA">${C.esc(n.label || (n.refs || [])[0] || 'Pièce')}${(n.veh || [])[0] ? `<br><span class="rp-m" style="color:#8E8E93;font-size:13px">${C.esc(n.veh[0])}</span>` : ''}</td><td class="rp-line" style="padding:8px 0 8px 10px;border-top:1px solid #E5E5EA;text-align:right;font-size:13px">${C.esc(a.titre || '')}<br><span class="rp-m" style="color:#8E8E93">${a.status === 'active' ? 'en ligne' : 'dans votre stock'}</span></td></tr>`).join('');
        const ok = await C.sendMail({ to: c.email, subject: `${lignes.length} pièce${lignes.length > 1 ? 's' : ''} de votre stock recherchée${lignes.length > 1 ? 's' : ''} cette semaine`, title: 'Ce que les acheteurs cherchent chez vous',
          html: `<p>Pour info, des acheteurs ont cherché ces pièces sur Repieces cette semaine, et votre stock semble les avoir. Rien d’obligatoire : publiez-les si cela vous arrange.</p><table role="presentation" width="100%" style="border-collapse:collapse">${rows}</table><p class="rp-m" style="color:#6C6C70;font-size:14px">La compatibilité exacte reste à vérifier sur chaque fiche. Ce récap se désactive dans Compte → E-mails.</p>${C.mailBtn('Voir les pièces recherchées', `${C.APP_URL}/#metier`)}`, note: false });
        if (ok) { mails++; recaps++; }
      }
    }
  }
  return res.status(200).json({ besoins: besoins.length, ouverts: besoins.filter((n) => n.statut === 'ouvert').length, offres: besoins.filter((n) => n.statut === 'offre_dispo').length, expirees, rappels, recaps });
};
module.exports.config = { maxDuration: 60 };
