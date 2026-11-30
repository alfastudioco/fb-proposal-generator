const { getRole, requireRole, checkPassword, sessionCookie, clearedCookie } = require('../lib/auth');

// Two jobs, in one file to stay under Vercel's function limit:
//
// 1. Sign-in (lib/auth.js), open to everyone:
//      POST ?action=login  { role: 'owner'|'staff', password }  -> sets the cookie
//      POST ?action=logout                                       -> clears it
//      GET  ?action=me                                           -> { role } (null when signed out)
//
// 2. GET (no action), owner or staff: hands the browser the two values it needs
//    to upload blueprint files directly to Supabase Storage (see
//    api/blueprint-upload-url.js, app.js's uploadBlueprintFile) and receipt photos
//    (costs.js). Both are
//    safe to expose: the anon key alone grants nothing without a matching
//    RLS policy or, for uploads, a one-time signed-upload token -- it is
//    never the service role key.

const FAILED_SIGN_IN_DELAY_MS = 800; // slows down guessing

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const action = req.query && req.query.action;

  if (action === 'me') return res.status(200).json({ role: getRole(req) });

  if (action === 'logout') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    res.setHeader('Set-Cookie', clearedCookie());
    return res.status(200).json({ ok: true });
  }

  if (action === 'login') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const { role, password } = req.body || {};
    if (!checkPassword(role, password)) {
      await new Promise((r) => setTimeout(r, FAILED_SIGN_IN_DELAY_MS));
      return res.status(401).json({ error: role === 'staff' ? 'Wrong PIN' : 'Wrong password' });
    }
    res.setHeader('Set-Cookie', sessionCookie(role));
    return res.status(200).json({ role });
  }

  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  if (!requireRole(req, res, 'staff')) return; // owner passes too; staff need it for receipt uploads

  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    return res.status(500).json({ error: 'SUPABASE_URL / SUPABASE_ANON_KEY are not configured' });
  }
  return res.status(200).json({ supabaseUrl, supabaseAnonKey });
};
