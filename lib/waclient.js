// Assistant WhatsApp : le numéro qui écrit a-t-il déjà une commande sur Repieces ?
// Règle métier : un conseiller humain n'est proposé qu'APRÈS une commande (acheteur ou vendeur).
// Le numéro WhatsApp est rapproché du téléphone saisi dans le compte (comptes.data.tel).
// Résultat gardé dans la conversation (6 h si non, 7 j si oui) pour ne pas relire la base à chaque message.

const OK_TTL = 7 * 864e5, KO_TTL = 6 * 3600e3;
const SANS_COMMANDE = new Set(['attente_paiement']);

// Ramène un numéro saisi (« 06 12 34 56 78 », « +33 6… », « 0033 6… ») au format WhatsApp (« 33612345678 »).
function waNum(t) {
  let d = String(t || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('0')) d = '33' + d.slice(1);
  if (d.startsWith('330')) d = '33' + d.slice(3);
  return d;
}

async function comptesDuNumero(sb, from) {
  const { data, error } = await sb.from('comptes').select('id, tel:data->>tel').not('data->>tel', 'is', null).limit(20000);
  if (error) throw new Error(error.message);
  return (data || []).filter((r) => waNum(r.tel) === from).map((r) => r.id);
}

async function aUneCommande(sb, ids) {
  if (!ids.length) return false;
  for (const champ of ['data->>buyerId', 'data->>sellerId']) {
    const { data, error } = await sb.from('commandes').select('id, status:data->>status').in(champ, ids).limit(50);
    if (error) throw new Error(error.message);
    if ((data || []).some((r) => !SANS_COMMANDE.has(r.status))) return true;
  }
  return false;
}

// conv.client = { ok, at } : met à jour le cache de la conversation et renvoie true / false.
// En cas d'erreur de lecture, on répond « non » sans mettre en cache (l'IA continue de répondre).
async function clientAvecCommande(sb, conv, from) {
  const c = conv.client;
  if (c && Date.now() - (c.at || 0) < (c.ok ? OK_TTL : KO_TTL)) return !!c.ok;
  try {
    const ok = await aUneCommande(sb, await comptesDuNumero(sb, from));
    conv.client = { ok, at: Date.now() };
    return ok;
  } catch (e) {
    console.error('whatsapp client', e.message);
    return false;
  }
}

// Le client demande-t-il un humain ? Volontairement étroit : « quelqu'un a un filtre ? » ne doit pas déclencher.
function demandeHumain(text) {
  const t = String(text || '').toLowerCase();
  if (/\b(conseill[eè]re?|humain|personne r[ée]elle|vraie personne)\b/.test(t)) return true;
  return /\b(parler|discuter|joindre|contacter|avoir|passer)\b.{0,25}\b(quelqu.?un|agent|une personne|responsable)\b/.test(t);
}

module.exports = { waNum, clientAvecCommande, demandeHumain };
