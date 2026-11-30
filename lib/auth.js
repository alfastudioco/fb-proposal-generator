const crypto = require('crypto');

// Sign-in for the whole tool. Two roles, no accounts:
//   owner -- OWNER_PASSWORD; everything.
//   staff -- STAFF_PIN; only the staff cost page's endpoints
//            (api/proposals.js ?resource=jobs|staff|costs|receipt-upload).
// A successful sign-in sets an HttpOnly cookie "<role>.<expires>.<sig>".
// The signing key mixes in that role's current password, so changing
// OWNER_PASSWORD or STAFF_PIN on Vercel signs out every device using the
// old one. The pages themselves stay static; every api/ handler calls
// requireRole() before touching data, and the browser sends the user to
// /login.html when it gets a 401 (auth-guard.js).

const COOKIE_NAME = 'fbpg_session';
const MAX_AGE_SECONDS = 60 * 60 * 24 * 90; // ~90 days
const ROLES = ['owner', 'staff'];

function passwordFor(role) {
  const value = role === 'owner' ? process.env.OWNER_PASSWORD : process.env.STAFF_PIN;
  return value ? String(value) : '';
}

function signingKey(role) {
  const base = process.env.AUTH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const password = passwordFor(role);
  if (!base || !password) return null;
  return crypto.createHmac('sha256', base).update(`${role}:${password}`).digest();
}

function signature(role, expires) {
  const key = signingKey(role);
  if (!key) return null;
  return crypto.createHmac('sha256', key).update(`${role}.${expires}`).digest('base64url');
}

function sameText(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function readCookie(req, name) {
  const header = (req.headers && req.headers.cookie) || '';
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return '';
}

// The signed-in role, or null.
function getRole(req) {
  const [role, expires, sig] = readCookie(req, COOKIE_NAME).split('.');
  if (!ROLES.includes(role) || !sig) return null;
  const exp = Number(expires);
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return null;
  const expected = signature(role, expires);
  if (!expected || !sameText(sig, expected)) return null;
  return role;
}

// Returns the role when it's one of `roles` (owner always passes);
// otherwise sends a 401 and returns null -- callers just `return`.
function requireRole(req, res, ...roles) {
  const role = getRole(req);
  if (role && (role === 'owner' || roles.includes(role))) return role;
  res.status(401).json({ error: 'Please sign in', signIn: true });
  return null;
}

function checkPassword(role, given) {
  const real = passwordFor(role);
  if (!ROLES.includes(role) || !real || !given) return false;
  return sameText(String(given).trim(), real.trim());
}

function sessionCookie(role) {
  const expires = Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS;
  const value = `${role}.${expires}.${signature(role, String(expires))}`;
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${MAX_AGE_SECONDS}`;
}

function clearedCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

module.exports = { getRole, requireRole, checkPassword, sessionCookie, clearedCookie, passwordFor };
