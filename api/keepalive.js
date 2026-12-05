// Appelé chaque jour par le cron Vercel (vercel.json) : une requête à l'API Supabase
// pour que le projet gratuit ne soit jamais mis en pause pour inactivité.
module.exports = async (req, res) => {
  const url = process.env.SUPABASE_URL || 'https://pmxbuuenztamtojcnypp.supabase.co';
  const key = process.env.SUPABASE_ANON_KEY || 'sb_publishable_B2Erb3n8A7Yi5E2_G5cztA_L-HZl2km';
  try {
    const r = await fetch(url + '/rest/v1/leads?select=id&limit=1', { headers: { apikey: key, Authorization: 'Bearer ' + key } });
    return res.status(200).json({ ok: r.ok, status: r.status, at: new Date().toISOString() });
  } catch (e) {
    return res.status(500).json({ ok: false, error: String(e && e.message) });
  }
};
