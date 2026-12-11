// Tâche quotidienne (Vercel Cron) : purge des clés techniques de l'assistant WhatsApp dans la table « vehicules ».
//  wam:<id>             verrou « message déjà traité »  → supprimé après 7 jours
//  waday:<date>:<num>   compteur de questions du jour   → supprimé après 3 jours
//  rlwa:<date>:<num>    compteur de plaques du jour     → supprimé après 3 jours
// Les conversations (wa:<num>), le cache des plaques (plate:) et les autres clés ne sont jamais touchés.
// Les dates sont lues dans la clé ou la donnée puis filtrées en code (l'ordre alphabétique Postgres ignore la ponctuation).
const C = require('../../lib/common');

const DAY = 864e5, MAX = 5000, BATCH = 200;

module.exports = async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.authorization !== `Bearer ${secret}`) return res.status(401).json({ error: 'non autorisé' });
  const sb = C.admin();
  const now = Date.now();
  const limDate = new Date(now - 3 * DAY).toISOString().slice(0, 10);
  const out = {};
  const del = async (ids) => {
    let n = 0;
    for (let i = 0; i < ids.length; i += BATCH) {
      const part = ids.slice(i, i + BATCH);
      const { error } = await sb.from('vehicules').delete().in('id', part);
      if (error) throw new Error(error.message);
      n += part.length;
    }
    return n;
  };
  try {
    const { data: wam } = await sb.from('vehicules').select('id, t:data->>t').like('id', 'wam:%').limit(MAX);
    out.wam = await del((wam || []).filter((r) => +r.t && now - +r.t > 7 * DAY).map((r) => r.id));
    for (const p of ['waday', 'rlwa']) {
      const { data } = await sb.from('vehicules').select('id').like('id', p + ':%').limit(MAX);
      out[p] = await del((data || []).filter((r) => { const d = r.id.split(':')[1] || ''; return /^\d{4}-\d{2}-\d{2}$/.test(d) && d < limDate; }).map((r) => r.id));
    }
    return res.status(200).json({ ok: true, supprimes: out });
  } catch (e) {
    console.error('purge-wa', e.message);
    return res.status(500).json({ ok: false, error: e.message, supprimes: out });
  }
};
