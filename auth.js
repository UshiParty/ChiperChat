'use strict';
// ─── Accounts, sessions & password reset (REST) ───────────────────────────────
// Backs the product's "remember me across browser restarts" promise: every visitor
// — even an anonymous one — gets a persisted account keyed by a device id, plus a
// long-lived session token. Email accounts add a scrypt-hashed password and the
// forgot/reset flow. Tokens are bearer tokens kept in the client's localStorage and
// also handed to the socket handshake so realtime knows the real user.

const express = require('express');
const crypto  = require('crypto');
const { Users, Sessions, Resets, publicUser } = require('./db');
const { sendResetEmail, hasSmtp } = require('./mailer');

const SESSION_TTL = 1000 * 60 * 60 * 24 * 60; // 60 days
const RESET_TTL   = 1000 * 60 * 60;           // 1 hour
const isProd      = process.env.NODE_ENV === 'production';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';

const uid    = () => crypto.randomBytes(16).toString('hex');
const newTok = () => crypto.randomBytes(32).toString('hex');

// ─── Password hashing (scrypt — no native deps) ───────────────────────────────
// Cost params are stored in the hash (scrypt$N$r$p$salt$hash) so they can be raised
// later without breaking old hashes. Async so concurrent logins don't block the loop.
const SCRYPT = { N: 1 << 15, r: 8, p: 1, keylen: 64, maxmem: 128 * 1024 * 1024 };
function scryptAsync(pw, salt, keylen, opts) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(String(pw), salt, keylen, opts, (e, dk) => (e ? reject(e) : resolve(dk))));
}
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const { N, r, p, keylen, maxmem } = SCRYPT;
  const dk = await scryptAsync(pw, salt, keylen, { N, r, p, maxmem });
  return `scrypt$${N}$${r}$${p}$${salt.toString('hex')}$${dk.toString('hex')}`;
}
async function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const parts = stored.split('$');
  let N, r, p, saltHex, hashHex;
  if (parts.length === 6)       { [, N, r, p, saltHex, hashHex] = parts; N = +N; r = +r; p = +p; }
  else if (parts.length === 4)  { [, saltHex, hashHex] = parts; N = 16384; r = 8; p = 1; } // legacy
  else return false;
  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expected = Buffer.from(hashHex, 'hex');
    const dk = await scryptAsync(pw, salt, expected.length, { N, r, p, maxmem: 256 * 1024 * 1024 });
    return dk.length === expected.length && crypto.timingSafeEqual(dk, expected);
  } catch { return false; }
}

// ─── Google ID-token verification (JWKS / RS256 — no native deps) ──────────────
let _jwks = { keys: [], at: 0 };
async function googleKeys() {
  if (_jwks.keys.length && Date.now() - _jwks.at < 3600000) return _jwks.keys;
  const data = await fetch('https://www.googleapis.com/oauth2/v3/certs').then(r => r.json());
  _jwks = { keys: data.keys || [], at: Date.now() };
  return _jwks.keys;
}
const b64urlJson = seg => JSON.parse(Buffer.from(String(seg).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
async function verifyGoogleIdToken(credential) {
  const parts = String(credential || '').split('.');
  if (parts.length !== 3) throw new Error('malformed');
  const header = b64urlJson(parts[0]);
  if (header.alg !== 'RS256') throw new Error('alg');
  const jwk = (await googleKeys()).find(k => k.kid === header.kid);
  if (!jwk) throw new Error('no_key');
  const pub = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const sig = Buffer.from(parts[2].replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (!crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), pub, sig)) throw new Error('bad_sig');
  const p = b64urlJson(parts[1]);
  if (p.iss !== 'accounts.google.com' && p.iss !== 'https://accounts.google.com') throw new Error('iss');
  if (p.aud !== GOOGLE_CLIENT_ID) throw new Error('aud');
  if (!p.exp || p.exp * 1000 < Date.now()) throw new Error('expired');
  if (p.email_verified !== true && p.email_verified !== 'true') throw new Error('email_unverified');
  return p;
}

// ─── Token / user resolution helpers ──────────────────────────────────────────
function bearerToken(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  if (m) return m[1].trim();
  return (req.body && req.body.token) || null;
}
function userFromToken(tok) { return tok ? Sessions.user(tok) : null; }

function requireUser(req, res, next) {
  const tok = bearerToken(req);
  const u   = userFromToken(tok);
  if (!u) return res.status(401).json({ error: 'unauthorized' });
  req.user = u; req.token = tok;
  next();
}

// ─── Tiny in-memory rate limiter (per ip+bucket) ──────────────────────────────
const hits = new Map();
function rateLimit(bucket, max, windowMs) {
  return (req, res, next) => {
    const key = bucket + ':' + (req.ip || req.socket.remoteAddress || '?');
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset < now) { e = { n: 0, reset: now + windowMs }; hits.set(key, e); }
    if (++e.n > max) return res.status(429).json({ error: 'too_many_requests' });
    next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, e] of hits) if (e.reset < now) hits.delete(k); }, 60000).unref?.();

const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const clean   = (s, n) => String(s == null ? '' : s).slice(0, n).trim();

function issueSession(userId) {
  const tok = newTok();
  Sessions.create(tok, userId, SESSION_TTL);
  return tok;
}
function ok(res, user, token) { res.json({ user: publicUser(user), token }); }

// ──────────────────────────────────────────────────────────────────────────────
const router = express.Router();

// Restore a session on page load. Tries the bearer/stored token first, then falls
// back to the device id so even anonymous users return to their identity.
router.post('/restore', rateLimit('restore', 120, 60000), (req, res) => {
  const tok = bearerToken(req);
  const u   = userFromToken(tok);
  if (u) return ok(res, u, tok);
  const dev = clean(req.body.deviceId, 80);
  if (dev) {
    const du = Users.byDevice(dev);
    if (du) return ok(res, du, issueSession(du.id));
  }
  res.json({ user: null, token: null });
});

// Persisted anonymous identity, keyed by device id (survives browser restarts).
router.post('/anon', rateLimit('anon', 30, 60000), (req, res) => {
  const dev = clean(req.body.deviceId, 80);
  if (!dev) return res.status(400).json({ error: 'device_required' });
  let u = Users.byDevice(dev);
  if (!u) {
    u = Users.insert({
      id: uid(), authType: 'device', deviceId: dev,
      username: clean(req.body.username, 32) || 'Anonymous',
      country:  clean(req.body.country, 50)  || 'Other',
    });
  }
  ok(res, u, issueSession(u.id));
});

router.post('/signup', rateLimit('signup', 10, 60000), async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const pw    = String(req.body.password || '');
  const uname = clean(req.body.username, 32) || email.split('@')[0];
  if (!emailRe.test(email))  return res.status(400).json({ error: 'invalid_email' });
  if (pw.length < 6)         return res.status(400).json({ error: 'weak_password' });
  if (Users.byEmail(email))  return res.status(409).json({ error: 'email_taken' });
  const dev = clean(req.body.deviceId, 80) || null;
  let u;
  try {
    u = Users.insert({
      id: uid(), authType: 'email', username: uname, email,
      passwordHash: await hashPassword(pw), country: clean(req.body.country, 50) || 'Other',
    });
  } catch { return res.status(409).json({ error: 'email_taken' }); }   // unique-constraint race
  if (dev) Users.adoptDevice(u.id, dev);
  ok(res, Users.byId(u.id), issueSession(u.id));
});

router.post('/login', rateLimit('login', 20, 60000), async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const pw    = String(req.body.password || '');
  const u = Users.byEmail(email);
  if (!u || !(await verifyPassword(pw, u.password_hash)))
    return res.status(401).json({ error: 'bad_credentials' });
  const dev = clean(req.body.deviceId, 80) || null;
  if (dev) Users.adoptDevice(u.id, dev);
  ok(res, Users.byId(u.id), issueSession(u.id));
});

// Google sign-in. The GSI credential (an RS256 ID token) is cryptographically
// verified against Google's JWKS, and iss/aud/exp/email_verified are checked, before
// we trust the email. Requires GOOGLE_CLIENT_ID — without it we cannot verify `aud`,
// so the endpoint refuses rather than trusting an unverified token.
router.post('/google', rateLimit('google', 30, 60000), async (req, res) => {
  if (!GOOGLE_CLIENT_ID) return res.status(503).json({ error: 'google_not_configured' });
  let payload;
  try { payload = await verifyGoogleIdToken(req.body.credential); }
  catch { return res.status(401).json({ error: 'bad_credential' }); }
  const email = clean(payload.email, 120).toLowerCase();
  if (!emailRe.test(email)) return res.status(400).json({ error: 'no_email' });
  let u = Users.byEmail(email);
  if (!u) {
    const base = clean(payload.given_name || payload.name || 'User', 24).replace(/\s+/g, '');
    u = Users.insert({
      id: uid(), authType: 'google', email,
      username: (base || 'User') + '_' + ((crypto.randomBytes(1)[0]) % 100),
      avatar: clean(payload.picture, 300) || null,
    });
  } else if (!u.avatar && payload.picture) {
    Users.update(u.id, { avatar: clean(payload.picture, 300) });
    u = Users.byId(u.id);
  }
  const dev = clean(req.body.deviceId, 80) || null;
  if (dev) { Users.adoptDevice(u.id, dev); u = Users.byId(u.id); }
  ok(res, u, issueSession(u.id));
});

router.post('/logout', (req, res) => {
  const tok = bearerToken(req);
  if (tok) Sessions.destroy(tok);
  res.json({ ok: true });
});

// Always 200 (no account enumeration). In dev (no SMTP) the link comes back so it's testable.
router.post('/forgot', rateLimit('forgot', 5, 60000), async (req, res) => {
  const email = clean(req.body.email, 120).toLowerCase();
  const u = Users.byEmail(email);
  let devLink = null;
  if (u && u.password_hash) {
    const tok = newTok();
    Resets.create(tok, u.id, RESET_TTL);
    // Only hand the link back over the wire for a loopback (local-dev) caller with no
    // SMTP — never to a remote client, so a misconfigured NODE_ENV can't leak tokens.
    const ip = req.ip || req.socket.remoteAddress || '';
    const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    try { const r = await sendResetEmail(u.email, tok); if (isLocal && !hasSmtp) devLink = r.devLink || null; }
    catch (e) { console.error('[forgot] send failed:', e.message); }
  }
  res.json({ ok: true, devLink });
});

router.post('/reset', rateLimit('reset', 10, 60000), async (req, res) => {
  const tok = clean(req.body.token, 200);
  const pw  = String(req.body.password || '');
  if (pw.length < 6) return res.status(400).json({ error: 'weak_password' });
  const userId = Resets.consume(tok);
  if (!userId) return res.status(400).json({ error: 'invalid_or_expired' });
  Users.update(userId, { passwordHash: await hashPassword(pw) });
  res.json({ ok: true });
});

router.get('/me', requireUser, (req, res) => ok(res, req.user, req.token));

router.patch('/me', requireUser, (req, res) => {
  const p = req.body || {};
  const patch = {};
  for (const k of ['username', 'country', 'avatar', 'isVisible', 'allowDM', 'notifications', 'sounds']) {
    if (p[k] !== undefined) patch[k] = k === 'username' ? clean(p[k], 32)
                                     : k === 'country'  ? clean(p[k], 50)
                                     : k === 'avatar'   ? clean(p[k], 300) || null
                                     : !!p[k];
  }
  const u = Users.update(req.user.id, patch);
  ok(res, u, req.token);
});

module.exports = {
  router, hashPassword, verifyPassword, userFromToken, requireUser,
  bearerToken, issueSession, SESSION_TTL, rateLimit,
};
