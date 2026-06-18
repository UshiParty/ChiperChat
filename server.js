'use strict';
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const crypto  = require('crypto');
const dns     = require('dns').promises;
const net     = require('net');

// ─── SSRF guard for bot webhooks ───────────────────────────────────────────────
// A bot owner sets an arbitrary webhook URL; the server POSTs to it. Block private,
// loopback, link-local and ULA targets so it can't be aimed at cloud metadata
// (169.254.169.254) or internal services. Re-resolved at fetch time (anti-rebinding).
function isPrivateIp(ip) {
  if (net.isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || a >= 224 ||
           (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ||
           (a === 100 && b >= 64 && b <= 127);   // CGNAT
  }
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  if (net.isIP(v) === 4) return isPrivateIp(v);
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
async function isSafeWebhookUrl(url) {
  let u; try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  try {
    const addrs = await dns.lookup(u.hostname, { all: true });
    return addrs.length > 0 && addrs.every(a => !isPrivateIp(a.address));
  } catch { return false; }
}

const db = require('./db');
const { Users, Sessions, Groups, GroupMessages, Reactions, Media, Bots, Friends, publicUser } = db;
const auth = require('./auth');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*' },
  pingTimeout: 60000,
  pingInterval: 25000,
  maxHttpBufferSize: 12e6,  // 1:1 E2EE media is base64 inside the encrypted envelope, then
                            // the ciphertext is base64'd again — headroom for that double-encode

});

app.use(express.json({ limit: '8mb' }));

// NOTE: we deliberately do NOT static-serve __dirname — that would expose db.js,
// auth.js and the SQLite file under ./data. Only index.html + uploaded media are public.
app.get('/',           (_, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api/config', (_, res) => res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || '' }));

app.use('/api/auth', auth.router);

const uid = () => crypto.randomBytes(16).toString('hex');

// ─── Media (images + voice notes for group chat; 1:1 stays E2EE off-server) ────
const MEDIA_MAX = 4 * 1024 * 1024;
app.post('/api/media', auth.requireUser, auth.rateLimit('media', 60, 60000), (req, res) => {
  let { dataB64, mime, kind } = req.body || {};
  if (!dataB64 || !mime) return res.status(400).json({ error: 'missing' });
  mime = String(mime).slice(0, 80);
  if (!/^(image|audio)\//.test(mime)) return res.status(415).json({ error: 'unsupported_type' });
  const b64 = String(dataB64).replace(/^data:[^;]+;base64,/, '');
  // Buffer.from(base64) silently drops invalid chars, so validate the charset up front.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 !== 0) return res.status(400).json({ error: 'bad_data' });
  let bytes;
  try { bytes = Buffer.from(b64, 'base64'); } catch { return res.status(400).json({ error: 'bad_data' }); }
  if (!bytes.length || bytes.length > MEDIA_MAX) return res.status(413).json({ error: 'too_large' });
  const id = uid();
  // Kind is derived from the mime type, never trusted from the client.
  Media.insert({ id, ownerId: req.user.id, mime, kind: mime.startsWith('audio') ? 'voice' : 'image', bytes, size: bytes.length });
  res.json({ id, url: '/api/media/' + id });
});
app.get('/api/media/:id', (req, res) => {
  const m = Media.get(String(req.params.id));
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m.mime);
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.end(Buffer.from(m.bytes));
});

// ─── Group join codes ──────────────────────────────────────────────────────────
function genCode() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no ambiguous chars
  let code;
  do { code = Array.from(crypto.randomBytes(6), b => A[b % A.length]).join(''); }
  while (Groups.byCode(code));
  return code;
}

function groupView(g, userId) {
  return {
    id: g.id, name: g.name, ownerId: g.owner_id, joinCode: g.join_code,
    avatar: g.avatar || null, createdAt: g.created_at,
    role: Groups.memberRole(g.id, userId), memberCount: Groups.members(g.id).length,
  };
}

// ─── Group REST ────────────────────────────────────────────────────────────────
app.post('/api/groups', auth.requireUser, (req, res) => {
  const name = String(req.body.name || '').slice(0, 60).trim() || 'New group';
  const g = Groups.create({ id: uid(), name, ownerId: req.user.id, joinCode: genCode() });
  res.json({ group: groupView(g, req.user.id) });
});

app.post('/api/groups/join', auth.requireUser, (req, res) => {
  const g = Groups.byCode(String(req.body.code || ''));
  if (!g) return res.status(404).json({ error: 'no_such_group' });
  const fresh = !Groups.isMember(g.id, req.user.id);
  Groups.addMember(g.id, req.user.id, 'member');
  if (fresh) {
    systemMessage(g.id, `${req.user.username} joined`);
    io.to('g:' + g.id).emit('group_members', { groupId: g.id, members: Groups.members(g.id) });
  }
  res.json({ group: groupView(g, req.user.id) });
});

app.get('/api/groups', auth.requireUser, (req, res) => {
  res.json({ groups: Groups.forUser(req.user.id, 'group') });   // exclude DM conversations
});

app.get('/api/groups/:id/messages', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  if (!Groups.isMember(id, req.user.id)) return res.status(403).json({ error: 'not_member' });
  const limit  = Math.min(+req.query.limit || 80, 200);
  const before = +req.query.before || 0;   // keyset cursor (a message seq) for scroll-up
  const messages = before ? GroupMessages.older(id, before, limit) : GroupMessages.recent(id, limit);
  res.json({ messages });
});

app.get('/api/groups/:id/search', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  if (!Groups.isMember(id, req.user.id)) return res.status(403).json({ error: 'not_member' });
  const q = String(req.query.q || '').trim().slice(0, 100);
  res.json({ messages: q ? GroupMessages.search(id, q, 50) : [] });
});

app.get('/api/groups/:id/pins', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  if (!Groups.isMember(id, req.user.id)) return res.status(403).json({ error: 'not_member' });
  res.json({ pins: GroupMessages.pinnedFor(id) });
});

app.get('/api/groups/:id/members', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  if (!Groups.isMember(id, req.user.id)) return res.status(403).json({ error: 'not_member' });
  res.json({ members: Groups.members(id) });
});

app.post('/api/groups/:id/leave', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  const g = Groups.byId(id);
  if (!g) return res.status(404).json({ error: 'no_such_group' });
  // The owner can't simply leave (it would orphan the group) — they delete it instead.
  if (g.owner_id === req.user.id) return res.status(400).json({ error: 'owner_cannot_leave' });
  Groups.removeMember(id, req.user.id);
  systemMessage(id, `${req.user.username} left`);
  io.to('g:' + id).emit('group_members', { groupId: id, members: Groups.members(id) });
  res.json({ ok: true });
});

app.patch('/api/groups/:id', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  const g = Groups.byId(id);
  if (!g) return res.status(404).json({ error: 'no_such_group' });
  if (g.owner_id !== req.user.id) return res.status(403).json({ error: 'not_owner' });
  const name = String(req.body.name || '').slice(0, 60).trim();
  if (name) { Groups.rename(id, name); io.to('g:' + id).emit('group_renamed', { groupId: id, name }); }
  res.json({ group: groupView(Groups.byId(id), req.user.id) });
});

app.delete('/api/groups/:id', auth.requireUser, (req, res) => {
  const id = String(req.params.id);
  const g = Groups.byId(id);
  if (!g) return res.status(404).json({ error: 'no_such_group' });
  if (g.owner_id !== req.user.id) return res.status(403).json({ error: 'not_owner' });
  io.to('g:' + id).emit('group_deleted', { groupId: id });
  Groups.destroy(id);
  res.json({ ok: true });
});

// Owner attaches one of their own bots to a group.
app.post('/api/groups/:id/bots', auth.requireUser, (req, res) => {
  const id  = String(req.params.id);
  const g   = Groups.byId(id);
  const bot = Bots.byId(String(req.body.botId || ''));
  if (!g)   return res.status(404).json({ error: 'no_such_group' });
  if (g.owner_id !== req.user.id)    return res.status(403).json({ error: 'not_owner' });
  if (!bot || bot.owner_id !== req.user.id) return res.status(404).json({ error: 'no_such_bot' });
  Groups.addMember(id, bot.id, 'bot');
  const botUser = Users.byId(bot.id);
  systemMessage(id, `${botUser ? botUser.username : 'A bot'} was added`);
  io.to('g:' + id).emit('group_members', { groupId: id, members: Groups.members(id) });
  res.json({ ok: true, members: Groups.members(id) });
});

// ─── Bot management (owner) ────────────────────────────────────────────────────
app.post('/api/bots', auth.requireUser, (req, res) => {
  const username = (String(req.body.username || '').slice(0, 30).trim() || 'Bot') + ' 🤖';
  const id  = uid();
  Users.insert({ id, authType: 'bot', username, isBot: true });
  const bot = Bots.create({ id, token: 'bot_' + crypto.randomBytes(20).toString('hex'), ownerId: req.user.id });
  res.json({ bot: { id, token: bot.token, username, webhookUrl: null } });
});
app.get('/api/bots', auth.requireUser, (req, res) => res.json({ bots: Bots.forOwner(req.user.id) }));
app.delete('/api/bots/:id', auth.requireUser, (req, res) => {
  const bot = Bots.byId(String(req.params.id));
  if (!bot || bot.owner_id !== req.user.id) return res.status(404).json({ error: 'no_such_bot' });
  // Deleting the bot's user row cascades (bots.id → users.id ON DELETE CASCADE) to the
  // bot row + memberships — a single atomic write, no orphan window.
  db.db.prepare('DELETE FROM users WHERE id = ?').run(bot.id);
  res.json({ ok: true });
});
app.post('/api/bots/:id/webhook', auth.requireUser, async (req, res) => {
  const bot = Bots.byId(String(req.params.id));
  if (!bot || bot.owner_id !== req.user.id) return res.status(404).json({ error: 'no_such_bot' });
  const url = String(req.body.url || '').slice(0, 400).trim() || null;
  if (url && !(await isSafeWebhookUrl(url))) return res.status(400).json({ error: 'bad_url' });
  Bots.setWebhook(bot.id, url);
  res.json({ ok: true });
});

// ─── Bot API (authenticated by bot token) ──────────────────────────────────────
function botAuth(req, res, next) {
  const h = req.headers.authorization || '';
  const m = /^Bot\s+(.+)$/i.exec(h);
  const tok = m ? m[1].trim() : String(req.query.token || '');
  const bot = Bots.byToken(tok);
  if (!bot) return res.status(401).json({ error: 'bad_bot_token' });
  req.bot = bot;
  next();
}
app.get('/api/bot/me', botAuth, (req, res) => {
  const u = Users.byId(req.bot.id);
  res.json({ bot: publicUser(u), groups: Groups.forUser(req.bot.id) });
});
app.get('/api/bot/updates', botAuth, (req, res) => {
  const after = +req.query.after || 0;
  const msgs  = GroupMessages.sinceForUser(req.bot.id, after, Math.min(+req.query.limit || 50, 100));
  const cursor = msgs.length ? msgs[msgs.length - 1].seq : after;
  res.json({ messages: msgs, cursor });
});
app.post('/api/bot/join', botAuth, (req, res) => {
  const g = Groups.byCode(String(req.body.code || ''));
  if (!g) return res.status(404).json({ error: 'no_such_group' });
  Groups.addMember(g.id, req.bot.id, 'bot');
  const u = Users.byId(req.bot.id);
  systemMessage(g.id, `${u ? u.username : 'A bot'} joined`);
  io.to('g:' + g.id).emit('group_members', { groupId: g.id, members: Groups.members(g.id) });
  res.json({ group: groupView(g, req.bot.id) });
});
app.post('/api/bot/groups/:id/messages', botAuth, (req, res) => {
  const id = String(req.params.id);
  if (!Groups.isMember(id, req.bot.id)) return res.status(403).json({ error: 'not_member' });
  const body = String(req.body.text || '').slice(0, 2000);
  if (!body && !req.body.replyTo) return res.status(400).json({ error: 'empty' });
  const m = GroupMessages.insert({ id: uid(), groupId: id, userId: req.bot.id, kind: 'text', body, replyTo: req.body.replyTo || null });
  broadcastGroupMessage(GroupMessages.full(m.id));
  res.json({ message: GroupMessages.full(m.id) });
});

// ─── Friends & direct messages ─────────────────────────────────────────────────
// A friendship is a persistent contact. Accepting one mints a "dm" group that carries
// the conversation (server-stored, like a group — NOT E2EE; the E2EE product is the
// anonymous 1:1 random/stranger chat, which stays blind-relayed and unstored).
//
// userSockets maps an authenticated user id → its live socket ids, so we can push a
// friend request / acceptance to a specific person and hot-join both parties to a new
// DM room without waiting for a reconnect.
const userSockets = new Map();   // userId → Set<socketId>
function trackUserSocket(userId, sid)   { if (!userId) return; let s = userSockets.get(userId); if (!s) userSockets.set(userId, s = new Set()); s.add(sid); }
function untrackUserSocket(userId, sid) { const s = userId && userSockets.get(userId); if (!s) return; s.delete(sid); if (!s.size) userSockets.delete(userId); }
function emitToUser(userId, event, payload) {
  const s = userSockets.get(userId); if (!s) return;
  for (const sid of s) io.to(sid).emit(event, payload);
}
function joinDmRoom(dmId, userIds) {
  for (const userId of userIds) {
    const s = userSockets.get(userId); if (!s) continue;
    for (const sid of s) io.sockets.sockets.get(sid)?.join('g:' + dmId);
  }
}
// Build the friend payload the client renders (other user + their DM id + last preview).
function friendCard(rel, myId) {
  const ou = Users.byId(rel.otherId);
  if (!ou) return null;
  const last = rel.dmId ? GroupMessages.recent(rel.dmId, 1)[0] || null : null;
  return { user: publicUser(ou), dmId: rel.dmId, since: rel.createdAt, lastMessage: last };
}

app.get('/api/friends', auth.requireUser, (req, res) => {
  const friends = [], incoming = [], outgoing = [];
  for (const rel of Friends.forUser(req.user.id)) {
    const ou = Users.byId(rel.otherId); if (!ou) continue;
    if (rel.status === 'accepted')       friends.push(friendCard(rel, req.user.id));
    else if (rel.requester === req.user.id) outgoing.push({ user: publicUser(ou) });
    else                                    incoming.push({ user: publicUser(ou) });
  }
  res.json({ friends: friends.filter(Boolean), incoming, outgoing });
});

app.post('/api/friends/request', auth.requireUser, (req, res) => {
  const targetId = String(req.body.userId || '');
  if (!targetId || targetId === req.user.id) return res.status(400).json({ error: 'bad_target' });
  const target = Users.byId(targetId);
  if (!target || target.is_bot) return res.status(404).json({ error: 'no_such_user' });
  const { status, row } = Friends.request(req.user.id, targetId);
  if (status === 'accepted') {
    joinDmRoom(row.dm_id, [req.user.id, targetId]);
    emitToUser(targetId,    'friends_changed', { reason: 'accepted' });
    emitToUser(req.user.id, 'friends_changed', { reason: 'accepted' });
    return res.json({ status, friend: friendCard({ otherId: targetId, dmId: row.dm_id, createdAt: row.created_at }, req.user.id) });
  }
  emitToUser(targetId, 'friend_request', { user: publicUser(req.user) });
  emitToUser(targetId, 'friends_changed', { reason: 'request' });
  res.json({ status });
});

app.post('/api/friends/accept', auth.requireUser, (req, res) => {
  const otherId = String(req.body.userId || '');
  const row = Friends.accept(req.user.id, otherId);
  if (!row || row.status !== 'accepted' || !row.dm_id) return res.status(400).json({ error: 'cannot_accept' });
  joinDmRoom(row.dm_id, [req.user.id, otherId]);
  emitToUser(otherId,     'friends_changed', { reason: 'accepted' });
  emitToUser(req.user.id, 'friends_changed', { reason: 'accepted' });
  res.json({ friend: friendCard({ otherId, dmId: row.dm_id, createdAt: row.created_at }, req.user.id) });
});

app.post('/api/friends/decline', auth.requireUser, (req, res) => {
  const otherId = String(req.body.userId || '');
  Friends.decline(req.user.id, otherId);
  emitToUser(otherId, 'friends_changed', { reason: 'declined' });
  res.json({ ok: true });
});

app.delete('/api/friends/:userId', auth.requireUser, (req, res) => {
  const otherId = String(req.params.userId || '');
  const row = Friends.remove(req.user.id, otherId);   // also destroys the DM conversation
  if (row && row.dm_id) io.to('g:' + row.dm_id).emit('group_deleted', { groupId: row.dm_id });
  emitToUser(otherId, 'friends_changed', { reason: 'removed' });
  res.json({ ok: true });
});

// ─── Message requests / direct conversations (stored, NOT E2EE) ─────────────────
// Messaging a non-friend creates a 'pending' DM the recipient sees in their Inbox —
// it never drags anyone into a live chat. Accepting promotes it to 'open'. Friend DMs
// (request_state NULL) and accepted requests both show up as 'open' conversations.
function dmCard(dmId, myId) {
  const g = Groups.byId(dmId);
  if (!g) return null;
  const other = Groups.members(dmId).find(m => m.id !== myId);
  if (!other) return null;
  const fr = Friends.between(myId, other.id);
  return {
    dmId,
    user: { id: other.id, username: other.username, country: other.country, avatar: other.avatar, authType: other.authType },
    lastMessage: GroupMessages.recent(dmId, 1)[0] || null,
    since:       g.created_at,
    state:       g.request_state || 'open',
    requesterId: g.requester_id || null,
    isFriend:    !!(fr && fr.status === 'accepted'),
  };
}

app.get('/api/inbox', auth.requireUser, (req, res) => {
  const me = req.user.id;
  const requests = [], conversations = [];
  for (const row of Groups.dmsForUser(me)) {
    const card = dmCard(row.id, me);
    if (!card) continue;
    if (card.state === 'pending' && card.requesterId !== me) requests.push(card);
    else conversations.push(card);   // open DMs + my own still-pending outgoing requests
  }
  res.json({ requests, conversations });
});

app.post('/api/dm/request', auth.requireUser, (req, res) => {
  const me = req.user.id;
  const targetId = String(req.body.userId || '');
  const text = String(req.body.text || '').slice(0, 2000).trim();
  if (!targetId || targetId === me) return res.status(400).json({ error: 'bad_target' });
  const target = Users.byId(targetId);
  if (!target || target.is_bot) return res.status(404).json({ error: 'no_such_user' });
  if (!target.allow_dm)         return res.status(403).json({ error: 'dm_disabled' });

  let dm = Groups.dmBetween(me, targetId);
  if (!dm) {
    dm = Groups.createDM(me, targetId, 'pending', me);
  } else if (dm.request_state === 'pending' && dm.requester_id === targetId) {
    // They already had a pending request to me — my reply accepts it.
    Groups.setRequestState(dm.id, 'open'); dm.request_state = 'open';
    emitToUser(targetId, 'dm_accepted', { dmId: dm.id });
  }
  joinDmRoom(dm.id, [me, targetId]);

  let msg = null;
  if (text) {
    msg = GroupMessages.full(GroupMessages.insert({ id: uid(), groupId: dm.id, userId: me, kind: 'text', body: text }).id);
    io.to('g:' + dm.id).emit('group_message', msg);
  }
  const state = dm.request_state || 'open';
  if (state === 'pending') emitToUser(targetId, 'dm_request', { dmId: dm.id, from: publicUser(req.user), message: msg });
  res.json({ dmId: dm.id, state, conversation: dmCard(dm.id, me) });
});

app.post('/api/dm/:dmId/accept', auth.requireUser, (req, res) => {
  const me = req.user.id, dmId = String(req.params.dmId || '');
  const g = Groups.byId(dmId);
  if (!g || g.type !== 'dm' || !Groups.isMember(dmId, me)) return res.status(404).json({ error: 'no_such_dm' });
  if (g.request_state === 'pending' && g.requester_id === me) return res.status(400).json({ error: 'cannot_accept_own' });
  Groups.setRequestState(dmId, 'open');
  joinDmRoom(dmId, Groups.members(dmId).map(m => m.id));
  if (g.requester_id) emitToUser(g.requester_id, 'dm_accepted', { dmId });
  res.json({ dmId, conversation: dmCard(dmId, me) });
});

app.post('/api/dm/:dmId/decline', auth.requireUser, (req, res) => {
  const me = req.user.id, dmId = String(req.params.dmId || '');
  const g = Groups.byId(dmId);
  if (!g || g.type !== 'dm' || !Groups.isMember(dmId, me)) return res.status(404).json({ error: 'no_such_dm' });
  if (g.request_state !== 'pending' || g.requester_id === me) return res.status(400).json({ error: 'cannot_decline' });
  const requester = g.requester_id;
  io.to('g:' + dmId).emit('group_deleted', { groupId: dmId });
  Groups.destroy(dmId);
  if (requester) emitToUser(requester, 'dm_declined', { dmId });
  res.json({ ok: true });
});

// ─── Group realtime broadcast + webhooks ───────────────────────────────────────
function systemMessage(groupId, text) {
  const m = GroupMessages.insert({ id: uid(), groupId, userId: null, kind: 'system', body: String(text).slice(0, 200) });
  io.to('g:' + groupId).emit('group_message', GroupMessages.full(m.id));
}

function broadcastGroupMessage(msg) {
  if (!msg) return;
  io.to('g:' + msg.groupId).emit('group_message', msg);
  if (msg.kind === 'system') return;
  // Fan out to any bot members that registered a webhook (skip the author bot).
  const authorId = msg.user && msg.user.id;
  for (const m of Groups.members(msg.groupId)) {
    if (!m.isBot || m.id === authorId) continue;
    const bot = Bots.byId(m.id);
    if (bot && bot.webhook_url) postWebhook(bot.webhook_url, msg);
  }
}
async function postWebhook(url, msg) {
  if (!(await isSafeWebhookUrl(url))) return;   // re-resolve at send time (anti DNS-rebinding)
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5000);
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'group_message', message: msg }),
    signal: ctrl.signal,
  }).catch(() => {}).finally(() => clearTimeout(t));
}

// ─── In-memory realtime state (1:1 random/DM, unchanged) ───────────────────────
const waitingQueue = [];
const rooms        = new Map();
const socketToRoom = new Map();
const socketMeta   = new Map();

function removeFromQueue(sid) {
  const i = waitingQueue.findIndex(u => u.socketId === sid);
  if (i !== -1) { waitingQueue.splice(i, 1); const m = socketMeta.get(sid); if (m) m.inQueue = false; }
}
function destroyRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  room.users.forEach(sid => { socketToRoom.delete(sid); io.sockets.sockets.get(sid)?.leave(roomId); });
  rooms.delete(roomId);
}
function buildOnlineList() {
  const list = [];
  socketMeta.forEach((m, sid) => {
    if (m.isVisible) list.push({
      socketId: sid, id: m.userId || null, username: m.username, country: m.country,
      authType: m.authType, allowDM: m.allowDM, busy: socketToRoom.has(sid) || m.inQueue,
    });
  });
  return list;
}
function broadcastOnline() { io.emit('online_users', buildOnlineList()); }
function createRoom(sid1, sid2, type) {
  const roomId = uid();
  rooms.set(roomId, { users: [sid1, sid2], type });
  socketToRoom.set(sid1, roomId);
  socketToRoom.set(sid2, roomId);
  const s1 = io.sockets.sockets.get(sid1);
  const s2 = io.sockets.sockets.get(sid2);
  if (!s1 || !s2) { destroyRoom(roomId); return null; }
  s1.join(roomId); s2.join(roomId);
  return roomId;
}

// Resolve the authenticated user from the socket handshake token (optional — 1:1
// works without it; group/reaction features require it).
io.use((socket, next) => {
  const tok = socket.handshake.auth && socket.handshake.auth.token;
  if (tok) { const u = Sessions.user(tok); if (u) socket.data.user = u; }
  next();
});

io.on('connection', socket => {
  // Auto-subscribe an authenticated socket to all of its conversation rooms (groups +
  // friend DMs), and register it so friend events can be pushed to this exact user.
  if (socket.data.user) {
    trackUserSocket(socket.data.user.id, socket.id);
    for (const g of Groups.forUser(socket.data.user.id)) socket.join('g:' + g.id);
  }

  /* ── Register / update profile (1:1 online list) ── */
  socket.on('register', ({ username, country, isVisible = true, allowDM = true, authType = 'device', email = null }) => {
    // For an authenticated socket, identity (username/authType/email) is taken from the
    // verified session — never from client-supplied values — so it can't be spoofed.
    const u = socket.data.user;
    socketMeta.set(socket.id, {
      userId:   u ? u.id : null,                       // exposed in the online list so friends map to live sockets
      username: String((u && u.username) || username || 'Stranger').slice(0, 32),
      country:  String(country  || 'Unknown').slice(0, 50),
      isVisible: Boolean(isVisible), allowDM: Boolean(allowDM),
      authType: u ? u.auth_type : String(authType),
      email:    u ? (u.email || null) : (email ? String(email).slice(0, 64) : null),
      inQueue: false,
    });
    broadcastOnline();
    socket.emit('online_users', buildOnlineList());
  });

  socket.on('update_settings', ({ isVisible, allowDM }) => {
    const m = socketMeta.get(socket.id);
    if (!m) return;
    if (isVisible !== undefined) m.isVisible = Boolean(isVisible);
    if (allowDM   !== undefined) m.allowDM   = Boolean(allowDM);
    broadcastOnline();
  });

  // The authenticated socket's identity is cached at connect time, so a PATCH /me
  // rename wouldn't show up live. Re-read the DB row, refresh the socket cache and
  // the online-list meta, then rebroadcast — no reconnect/reload needed.
  socket.on('identity_refresh', () => {
    const u = socket.data.user;
    if (!u) return;
    const fresh = Users.byId(u.id);
    if (!fresh) return;
    socket.data.user = fresh;
    const m = socketMeta.get(socket.id);
    if (m) m.username = String(fresh.username || 'Stranger').slice(0, 32);
    broadcastOnline();
  });

  /* ── Random matchmaking ── */
  socket.on('find', () => {
    if (socketToRoom.has(socket.id)) return;
    if (waitingQueue.find(u => u.socketId === socket.id)) return;
    const m = socketMeta.get(socket.id) || { username: 'Stranger', country: 'Unknown' };
    m.inQueue = true;
    waitingQueue.push({ socketId: socket.id, username: m.username, country: m.country });
    socket.emit('queued');
    broadcastOnline();
    if (waitingQueue.length >= 2) {
      const u1 = waitingQueue.shift(), u2 = waitingQueue.shift();
      const m1 = socketMeta.get(u1.socketId); if (m1) m1.inQueue = false;
      const m2 = socketMeta.get(u2.socketId); if (m2) m2.inQueue = false;
      const roomId = createRoom(u1.socketId, u2.socketId, 'random');
      if (!roomId) return;
      const meta1 = socketMeta.get(u1.socketId) || {}, meta2 = socketMeta.get(u2.socketId) || {};
      io.sockets.sockets.get(u1.socketId)?.emit('matched', { roomId, initiator: true,  type: 'random', partner: { username: meta2.username, country: meta2.country, authType: meta2.authType } });
      io.sockets.sockets.get(u2.socketId)?.emit('matched', { roomId, initiator: false, type: 'random', partner: { username: meta1.username, country: meta1.country, authType: meta1.authType } });
      broadcastOnline();
    }
  });

  socket.on('cancel', () => { removeFromQueue(socket.id); socket.emit('cancelled'); broadcastOnline(); });

  /* ── Inbox message (plaintext, bypasses busy/queue) ── */
  socket.on('inbox_msg', ({ targetSocketId, text }) => {
    if (targetSocketId === socket.id) return;
    const tm = socketMeta.get(targetSocketId), mm = socketMeta.get(socket.id);
    if (!tm) { socket.emit('dm_error', { msg: 'User not found or went offline.' }); return; }
    if (!tm.allowDM) { socket.emit('dm_error', { msg: `${tm.username} is not accepting messages.` }); return; }
    const safe = String(text || '').slice(0, 500).trim();
    if (!safe) return;
    io.to(targetSocketId).emit('inbox_msg', { fromId: socket.id, from: mm?.username || 'Stranger', country: mm?.country || 'Unknown', text: safe });
    socket.emit('inbox_sent', { to: tm.username });
  });

  /* ── Direct message ── */
  socket.on('dm_request', ({ targetSocketId }) => {
    if (targetSocketId === socket.id) return;
    if (socketToRoom.has(socket.id)) { socket.emit('dm_error', { msg: 'You are already in a chat. Disconnect first.' }); return; }
    const tm = socketMeta.get(targetSocketId), mm = socketMeta.get(socket.id);
    if (!tm) { socket.emit('dm_error', { msg: 'User not found or went offline.' }); return; }
    if (!tm.allowDM) { socket.emit('dm_error', { msg: `${tm.username} is not accepting DMs.` }); return; }
    if (socketToRoom.has(targetSocketId) || tm.inQueue) { socket.emit('dm_error', { msg: `${tm.username} is currently busy.` }); return; }
    const roomId = createRoom(socket.id, targetSocketId, 'dm');
    if (!roomId) return;
    io.sockets.sockets.get(socket.id)?.emit('matched', { roomId, initiator: true, type: 'dm', partner: { username: tm.username, country: tm.country, authType: tm.authType } });
    io.sockets.sockets.get(targetSocketId)?.emit('matched', { roomId, initiator: false, type: 'dm', partner: { username: mm?.username || 'Stranger', country: mm?.country || 'Unknown', authType: mm?.authType || 'device' } });
    broadcastOnline();
  });

  /* ── E2EE relay (server is blind) — text + media + reply + reactions ── */
  socket.on('pubkey',  ({ roomId, pubkey }) => socket.to(roomId).emit('partner_pubkey', { pubkey }));
  socket.on('message', ({ roomId, ciphertext, iv }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    const m = socketMeta.get(socket.id) || {};
    socket.to(roomId).emit('message', { ciphertext, iv, from: m.username });
  });
  socket.on('reaction', ({ roomId, msgId, emoji }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('reaction', { msgId: String(msgId || '').slice(0, 40), emoji: String(emoji || '').slice(0, 8) });
  });
  socket.on('typing', ({ roomId, isTyping }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('typing', { isTyping });
  });

  /* ── Group realtime ── */
  socket.on('group_subscribe', ({ groupId }) => {
    const u = socket.data.user; if (!u) return;
    if (Groups.isMember(String(groupId), u.id)) socket.join('g:' + groupId);
  });
  socket.on('group_send', ({ groupId, kind, body, mediaId, replyTo, clientId }) => {
    const u = socket.data.user; if (!u) return;
    groupId = String(groupId || '');
    if (!Groups.isMember(groupId, u.id)) return;
    kind = ['text', 'image', 'voice'].includes(kind) ? kind : 'text';
    const text = body != null ? String(body).slice(0, 4000) : null;
    if (kind === 'text' && !text) return;
    if (kind === 'image' || kind === 'voice') {
      if (!mediaId) return;
      const md = Media.get(String(mediaId));          // reject bogus/foreign media ids
      if (!md || (md.owner_id && md.owner_id !== u.id)) return;
    }
    const m = GroupMessages.insert({
      id: uid(), groupId, userId: u.id, kind, body: text,
      mediaId: mediaId ? String(mediaId).slice(0, 40) : null,
      replyTo: replyTo ? String(replyTo).slice(0, 40) : null,
    });
    const full = GroupMessages.full(m.id);
    if (full) full.clientId = clientId || null;
    broadcastGroupMessage(full);
  });
  socket.on('group_react', ({ groupId, messageId, emoji }) => {
    const u = socket.data.user; if (!u) return;
    groupId = String(groupId || '');
    if (!Groups.isMember(groupId, u.id)) return;
    const mid = String(messageId || '');
    const gm = GroupMessages.byId(mid);               // reaction must target a message in THIS group
    if (!gm || gm.group_id !== groupId) return;
    Reactions.toggle(mid, u.id, String(emoji || '').slice(0, 8));
    io.to('g:' + groupId).emit('group_reaction', { groupId, messageId: mid, reactions: Reactions.forMessage(mid) });
  });
  socket.on('group_typing', ({ groupId, isTyping }) => {
    const u = socket.data.user; if (!u) return;
    if (!Groups.isMember(String(groupId), u.id)) return;
    socket.to('g:' + groupId).emit('group_typing', { groupId, userId: u.id, username: u.username, isTyping: !!isTyping });
  });
  // Edit own text message.
  socket.on('group_edit', ({ groupId, messageId, body }) => {
    const u = socket.data.user; if (!u) return;
    groupId = String(groupId || '');
    const gm = GroupMessages.byId(String(messageId || ''));
    if (!gm || gm.group_id !== groupId || gm.user_id !== u.id || gm.deleted_at || gm.kind !== 'text') return;
    const text = String(body || '').slice(0, 4000).trim(); if (!text) return;
    GroupMessages.edit(gm.id, text);
    io.to('g:' + groupId).emit('group_message_update', GroupMessages.full(gm.id));
  });
  // Delete (soft) own message, or any message if you own the group.
  socket.on('group_delete', ({ groupId, messageId }) => {
    const u = socket.data.user; if (!u) return;
    groupId = String(groupId || '');
    const g = Groups.byId(groupId); const gm = GroupMessages.byId(String(messageId || ''));
    if (!g || !gm || gm.group_id !== groupId) return;
    if (gm.user_id !== u.id && g.owner_id !== u.id) return;
    GroupMessages.softDelete(gm.id);
    io.to('g:' + groupId).emit('group_message_update', GroupMessages.full(gm.id));
  });
  // Pin / unpin — owner only.
  socket.on('group_pin', ({ groupId, messageId, pinned }) => {
    const u = socket.data.user; if (!u) return;
    groupId = String(groupId || '');
    const g = Groups.byId(groupId); const gm = GroupMessages.byId(String(messageId || ''));
    if (!g || g.owner_id !== u.id || !gm || gm.group_id !== groupId || gm.deleted_at) return;
    GroupMessages.setPinned(gm.id, !!pinned);
    io.to('g:' + groupId).emit('group_message_update', GroupMessages.full(gm.id));
    io.to('g:' + groupId).emit('group_pins', { groupId, pins: GroupMessages.pinnedFor(groupId) });
  });

  /* ── Mini-games relay ── */
  socket.on('game_invite',  ({ roomId, gameId }) => { if (socketToRoom.get(socket.id) !== roomId) return; const m = socketMeta.get(socket.id) || {}; socket.to(roomId).emit('game_invite', { gameId: String(gameId || '').slice(0, 24), from: m.username }); });
  socket.on('game_decline', ({ roomId, gameId }) => { if (socketToRoom.get(socket.id) !== roomId) return; socket.to(roomId).emit('game_declined', { gameId: String(gameId || '').slice(0, 24) }); });
  socket.on('game_accept',  ({ roomId, gameId }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    const room = rooms.get(roomId); if (!room) return;
    const [a, b] = room.users; const gid = String(gameId || '').slice(0, 24);
    const first = Math.random() < 0.5 ? a : b;
    io.to(a).emit('game_start', { gameId: gid, role: a === first ? 1 : 2 });
    io.to(b).emit('game_start', { gameId: gid, role: b === first ? 1 : 2 });
  });
  socket.on('game_move',  ({ roomId, move })          => { if (socketToRoom.get(socket.id) !== roomId) return; socket.to(roomId).emit('game_move', { move }); });
  socket.on('game_event', ({ roomId, event, payload }) => { if (socketToRoom.get(socket.id) !== roomId) return; socket.to(roomId).emit('game_event', { event: String(event || '').slice(0, 32), payload }); });

  /* ── Leave room ── */
  socket.on('leave_room', () => {
    const roomId = socketToRoom.get(socket.id);
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (room) room.users.forEach(sid => { if (sid !== socket.id) io.to(sid).emit('partner_left'); });
    destroyRoom(roomId);
    broadcastOnline();
  });

  /* ── Disconnect ── */
  socket.on('disconnect', () => {
    if (socket.data.user) untrackUserSocket(socket.data.user.id, socket.id);
    removeFromQueue(socket.id);
    const roomId = socketToRoom.get(socket.id);
    if (roomId) {
      const room = rooms.get(roomId);
      if (room) room.users.forEach(sid => { if (sid !== socket.id) io.to(sid).emit('partner_left'); });
      destroyRoom(roomId);
    }
    socketMeta.delete(socket.id);
    broadcastOnline();
  });
});

// Final error handler — clean JSON, no stack-trace leakage (covers thrown sync errors
// and malformed-body 400s). Must be registered after all routes.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ error: status === 400 ? 'bad_request' : 'server_error' });
});

// Housekeeping: drop expired sessions + reap orphaned media (uploaded-but-never-sent,
// or left behind by deleted messages) hourly so the DB can't grow without bound.
setInterval(() => {
  try { Sessions.purgeExpired(); } catch {}
  try { Media.reapOrphans(Date.now() - 3600000); } catch {}
}, 3600000).unref?.();

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`\n🔒 CipherChat → http://localhost:${PORT}\n`));
