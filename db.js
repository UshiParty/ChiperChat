'use strict';
// ─── Persistence layer ────────────────────────────────────────────────────────
// CipherChat v3 keeps its blind-relay 1:1 chats E2EE and unstored. This DB only
// persists the things the product now needs to *remember*: accounts (so a session
// is restored when you reopen Chrome — even anonymously), password-reset tokens,
// group chats (server-relayed, deliberately not E2EE), uploaded media, and bots.
//
// Storage is the Node 22+/24 built-in `node:sqlite` (synchronous, zero native
// build). The file lives in ./data so it survives restarts.

const { DatabaseSync } = require('node:sqlite');
const path   = require('path');
const fs     = require('fs');
const crypto = require('crypto');
const genId  = () => crypto.randomBytes(16).toString('hex');

const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'cipherchat.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  auth_type     TEXT NOT NULL DEFAULT 'device',
  username      TEXT NOT NULL,
  country       TEXT DEFAULT 'Other',
  email         TEXT,
  email_lc      TEXT,
  password_hash TEXT,
  avatar        TEXT,
  device_id     TEXT,
  is_visible    INTEGER NOT NULL DEFAULT 1,
  allow_dm      INTEGER NOT NULL DEFAULT 1,
  notifications INTEGER NOT NULL DEFAULT 1,
  sounds        INTEGER NOT NULL DEFAULT 1,
  chats         INTEGER NOT NULL DEFAULT 0,
  messages      INTEGER NOT NULL DEFAULT 0,
  keys          INTEGER NOT NULL DEFAULT 0,
  is_bot        INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email  ON users(email_lc)  WHERE email_lc  IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_device ON users(device_id) WHERE device_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_resets (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS groups (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  join_code   TEXT NOT NULL,
  avatar      TEXT,
  type        TEXT NOT NULL DEFAULT 'group',   -- 'group' (code-joinable) | 'dm' (2-person friend conversation)
  created_at  INTEGER NOT NULL,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_groups_code ON groups(join_code);

CREATE TABLE IF NOT EXISTS group_members (
  group_id  TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  role      TEXT NOT NULL DEFAULT 'member',
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, user_id),
  FOREIGN KEY(group_id) REFERENCES groups(id) ON DELETE CASCADE,
  FOREIGN KEY(user_id)  REFERENCES users(id)  ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS group_messages (
  id         TEXT PRIMARY KEY,
  group_id   TEXT NOT NULL,
  user_id    TEXT,
  kind       TEXT NOT NULL DEFAULT 'text',
  body       TEXT,
  media_id   TEXT,
  reply_to   TEXT,
  created_at INTEGER NOT NULL,
  edited_at  INTEGER,
  deleted_at INTEGER,
  pinned     INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY(group_id) REFERENCES groups(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gm_group ON group_messages(group_id, created_at);

CREATE TABLE IF NOT EXISTS message_reactions (
  message_id TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  emoji      TEXT NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji),
  FOREIGN KEY(message_id) REFERENCES group_messages(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS media (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT,
  mime       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'image',
  bytes      BLOB NOT NULL,
  size       INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bots (
  id          TEXT PRIMARY KEY,
  token       TEXT NOT NULL,
  owner_id    TEXT NOT NULL,
  webhook_url TEXT,
  created_at  INTEGER NOT NULL,
  FOREIGN KEY(id)       REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(owner_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_token ON bots(token);

-- Friendships: one row per relationship, stored as an ordered pair (a_id < b_id) so a
-- pair can never be duplicated. 'pending' until accepted; on accept we mint a 'dm' group
-- (dm_id) that carries the persistent, server-stored conversation (reuses group_messages).
CREATE TABLE IF NOT EXISTS friendships (
  a_id       TEXT NOT NULL,
  b_id       TEXT NOT NULL,
  requester  TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',   -- 'pending' | 'accepted'
  dm_id      TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (a_id, b_id),
  FOREIGN KEY(a_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY(b_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_friend_a ON friendships(a_id);
CREATE INDEX IF NOT EXISTS idx_friend_b ON friendships(b_id);
`);

// Migrations for databases created before these columns existed (CREATE IF NOT EXISTS
// won't add columns to an existing table). Each ALTER throws if the column is already
// there — that's expected and ignored.
for (const sql of [
  'ALTER TABLE group_messages ADD COLUMN edited_at INTEGER',
  'ALTER TABLE group_messages ADD COLUMN deleted_at INTEGER',
  'ALTER TABLE group_messages ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE groups ADD COLUMN type TEXT NOT NULL DEFAULT 'group'",
  // Message requests reuse the DM machinery: a 'dm' group can be 'pending' (a request the
  // recipient hasn't accepted) or 'open' (active conversation). NULL = a friend DM / group.
  'ALTER TABLE groups ADD COLUMN request_state TEXT',
  'ALTER TABLE groups ADD COLUMN requester_id  TEXT',
]) { try { db.exec(sql); } catch {} }
// Index touching `pinned` must come after the migration that guarantees the column.
try { db.exec('CREATE INDEX IF NOT EXISTS idx_gm_pinned ON group_messages(group_id, pinned)'); } catch {}

// ─── Prepared statements (compiled once) ──────────────────────────────────────
const S = {};
const prep = (k, sql) => (S[k] || (S[k] = db.prepare(sql)));

const now = () => Date.now();

// Map a DB user row to the public profile shape the client expects.
function publicUser(row) {
  if (!row) return null;
  return {
    id:        row.id,
    authType:  row.auth_type,
    username:  row.username,
    country:   row.country || 'Other',
    email:     row.email || null,
    avatar:    row.avatar || null,
    isVisible: !!row.is_visible,
    allowDM:   !!row.allow_dm,
    notifications: !!row.notifications,
    sounds:    !!row.sounds,
    chats:     row.chats    || 0,
    messages:  row.messages || 0,
    keys:      row.keys     || 0,
    isBot:     !!row.is_bot,
  };
}

const Users = {
  byId(id) {
    return prep('u_byId', 'SELECT * FROM users WHERE id = ?').get(id) || null;
  },
  byEmail(email) {
    if (!email) return null;
    return prep('u_byEmail', 'SELECT * FROM users WHERE email_lc = ?').get(String(email).toLowerCase()) || null;
  },
  byDevice(deviceId) {
    if (!deviceId) return null;
    return prep('u_byDevice', 'SELECT * FROM users WHERE device_id = ?').get(deviceId) || null;
  },
  insert(u) {
    const t = now();
    prep('u_ins', `INSERT INTO users
      (id, auth_type, username, country, email, email_lc, password_hash, avatar, device_id,
       is_visible, allow_dm, notifications, sounds, chats, messages, keys, is_bot, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?, ?,?,?,?, ?,?,?, ?, ?,?)`).run(
      u.id, u.authType || 'device', u.username, u.country || 'Other',
      u.email || null, u.email ? String(u.email).toLowerCase() : null,
      u.passwordHash || null, u.avatar || null, u.deviceId || null,
      u.isVisible === false ? 0 : 1, u.allowDM === false ? 0 : 1,
      u.notifications === false ? 0 : 1, u.sounds === false ? 0 : 1,
      u.chats || 0, u.messages || 0, u.keys || 0, u.isBot ? 1 : 0, t, t);
    return Users.byId(u.id);
  },
  // Patch a whitelisted set of columns. Accepts camelCase keys.
  update(id, patch) {
    const map = {
      username: 'username', country: 'country', avatar: 'avatar',
      isVisible: 'is_visible', allowDM: 'allow_dm',
      notifications: 'notifications', sounds: 'sounds',
      chats: 'chats', messages: 'messages', keys: 'keys',
      passwordHash: 'password_hash', email: 'email',
    };
    const sets = [], vals = [];
    for (const [k, col] of Object.entries(map)) {
      if (patch[k] === undefined) continue;
      let v = patch[k];
      if (typeof v === 'boolean') v = v ? 1 : 0;
      sets.push(col + ' = ?'); vals.push(v);
      if (k === 'email') { sets.push('email_lc = ?'); vals.push(v ? String(v).toLowerCase() : null); }
    }
    if (!sets.length) return Users.byId(id);
    sets.push('updated_at = ?'); vals.push(now());
    vals.push(id);
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return Users.byId(id);
  },
  incStats(id, { chats = 0, messages = 0, keys = 0 }) {
    prep('u_stats', 'UPDATE users SET chats = chats + ?, messages = messages + ?, keys = keys + ?, updated_at = ? WHERE id = ?')
      .run(chats, messages, keys, now(), id);
  },
  // Bind a device id to a real (email/google) account so token-less restore on the
  // next browser open returns THIS identity, not the throwaway anon one. We only ever
  // reclaim the device from a disposable anonymous holder — never from another account.
  adoptDevice(userId, deviceId) {
    if (!deviceId) return;
    const holder = Users.byDevice(deviceId);
    if (holder) {
      if (holder.id === userId) return;
      if (holder.auth_type !== 'device' || holder.email_lc) return; // don't steal a real account's device
      prep('u_cleardev', 'UPDATE users SET device_id = NULL, updated_at = ? WHERE id = ?').run(now(), holder.id);
    }
    prep('u_setdev', 'UPDATE users SET device_id = ?, updated_at = ? WHERE id = ?').run(deviceId, now(), userId);
  },
};

const Sessions = {
  create(token, userId, ttlMs) {
    const t = now();
    prep('s_ins', 'INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?,?,?,?)')
      .run(token, userId, t, t + ttlMs);
  },
  user(token) {
    if (!token) return null;
    const row = prep('s_get', 'SELECT * FROM sessions WHERE token = ?').get(token);
    if (!row) return null;
    if (row.expires_at < now()) { Sessions.destroy(token); return null; }
    return Users.byId(row.user_id);
  },
  destroy(token) { prep('s_del', 'DELETE FROM sessions WHERE token = ?').run(token); },
  purgeExpired() { prep('s_purge', 'DELETE FROM sessions WHERE expires_at < ?').run(now()); },
};

const Resets = {
  create(token, userId, ttlMs) {
    const t = now();
    prep('r_ins', 'INSERT INTO password_resets (token, user_id, created_at, expires_at, used) VALUES (?,?,?,?,0)')
      .run(token, userId, t, t + ttlMs);
  },
  consume(token) {
    const row = prep('r_get', 'SELECT * FROM password_resets WHERE token = ?').get(token);
    if (!row || row.used || row.expires_at < now()) return null;
    prep('r_use', 'UPDATE password_resets SET used = 1 WHERE token = ?').run(token);
    return row.user_id;
  },
};

const Media = {
  insert(m) {
    prep('m_ins', 'INSERT INTO media (id, owner_id, mime, kind, bytes, size, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(m.id, m.ownerId || null, m.mime, m.kind || 'image', m.bytes, m.size, now());
  },
  get(id) { return prep('m_get', 'SELECT * FROM media WHERE id = ?').get(id) || null; },
  // Drop media older than a cutoff that no message references (uploaded-but-never-sent
  // or left behind by deleted messages) so blobs can't accumulate unbounded.
  reapOrphans(beforeTs) {
    return prep('m_reap', `DELETE FROM media WHERE created_at < ?
      AND id NOT IN (SELECT media_id FROM group_messages WHERE media_id IS NOT NULL)`).run(beforeTs).changes;
  },
};

const Groups = {
  create(g) {
    prep('g_ins', 'INSERT INTO groups (id, name, owner_id, join_code, avatar, created_at) VALUES (?,?,?,?,?,?)')
      .run(g.id, g.name, g.ownerId, g.joinCode, g.avatar || null, now());
    Groups.addMember(g.id, g.ownerId, 'owner');
    return Groups.byId(g.id);
  },
  byId(id)   { return prep('g_byId', 'SELECT * FROM groups WHERE id = ?').get(id) || null; },
  byCode(c)  { return prep('g_byCode', 'SELECT * FROM groups WHERE join_code = ?').get(String(c || '').toUpperCase()) || null; },
  addMember(groupId, userId, role = 'member') {
    prep('g_addm', 'INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?,?,?,?)')
      .run(groupId, userId, role, now());
  },
  removeMember(groupId, userId) {
    prep('g_rmm', 'DELETE FROM group_members WHERE group_id = ? AND user_id = ?').run(groupId, userId);
  },
  isMember(groupId, userId) {
    return !!prep('g_ism', 'SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId);
  },
  memberRole(groupId, userId) {
    const r = prep('g_role', 'SELECT role FROM group_members WHERE group_id = ? AND user_id = ?').get(groupId, userId);
    return r ? r.role : null;
  },
  members(groupId) {
    return prep('g_members', `SELECT gm.role, gm.joined_at, u.id, u.username, u.country, u.avatar, u.auth_type, u.is_bot
      FROM group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id = ? ORDER BY gm.joined_at ASC`).all(groupId).map(r => ({
        id: r.id, username: r.username, country: r.country, avatar: r.avatar,
        authType: r.auth_type, isBot: !!r.is_bot, role: r.role,
      }));
  },
  // Groups a user belongs to, with member count. Pass type='group' to exclude DMs (for
  // the Groups list) or omit it to get everything (used for socket room auto-subscribe).
  forUser(userId, type) {
    const rows = prep('g_forUser', `SELECT g.*, gm.role AS my_role,
        (SELECT COUNT(*) FROM group_members x WHERE x.group_id = g.id) AS member_count
      FROM groups g JOIN group_members gm ON gm.group_id = g.id
      WHERE gm.user_id = ? ORDER BY g.created_at DESC`).all(userId).map(r => ({
        id: r.id, name: r.name, ownerId: r.owner_id, joinCode: r.join_code,
        avatar: r.avatar, type: r.type || 'group', createdAt: r.created_at,
        role: r.my_role, memberCount: r.member_count,
      }));
    return type ? rows.filter(r => r.type === type) : rows;
  },
  // Mint a 2-person DM "group" backing a friendship. join_code is a throwaway unique
  // value (DMs are never code-joinable) so the NOT-NULL/unique constraint is satisfied.
  createDM(aId, bId, requestState = null, requesterId = null) {
    const id = genId();
    prep('g_insdm', 'INSERT INTO groups (id, name, owner_id, join_code, avatar, type, request_state, requester_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, '', aId, 'dm_' + crypto.randomBytes(9).toString('hex'), null, 'dm', requestState, requesterId, now());
    Groups.addMember(id, aId, 'member');
    Groups.addMember(id, bId, 'member');
    return Groups.byId(id);
  },
  // The existing 2-person DM 'group' between two users, if any (friend DM or message request).
  dmBetween(aId, bId) {
    return prep('g_dmbtw', `SELECT g.* FROM groups g
        WHERE g.type = 'dm'
          AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?)
          AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?)
          AND (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) = 2
        LIMIT 1`).get(aId, bId) || null;
  },
  // Raw DM rows a user belongs to (id + request fields) — the server hydrates the rest.
  dmsForUser(userId) {
    return prep('g_dmsfor', `SELECT g.id, g.request_state, g.requester_id, g.created_at
        FROM groups g JOIN group_members gm ON gm.group_id = g.id
        WHERE g.type = 'dm' AND gm.user_id = ? ORDER BY g.created_at DESC`).all(userId);
  },
  setRequestState(id, state) { prep('g_reqstate', 'UPDATE groups SET request_state = ? WHERE id = ?').run(state, id); },
  rename(id, name) { prep('g_ren', 'UPDATE groups SET name = ? WHERE id = ?').run(name, id); },
  destroy(id)      { prep('g_del', 'DELETE FROM groups WHERE id = ?').run(id); },
};

const GroupMessages = {
  insert(m) {
    prep('gm_ins', `INSERT INTO group_messages (id, group_id, user_id, kind, body, media_id, reply_to, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      m.id, m.groupId, m.userId || null, m.kind || 'text',
      m.body || null, m.mediaId || null, m.replyTo || null, m.createdAt || now());
    return GroupMessages.byId(m.id);
  },
  byId(id) { return prep('gm_byId', 'SELECT rowid AS seq, * FROM group_messages WHERE id = ?').get(id) || null; },
  // Fully hydrated single message (author + reactions) — for broadcasting a just-sent message.
  full(id) {
    const m = prep('gm_full', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(id);
    return m ? hydrate(m) : null;
  },
  // Recent history for a group (oldest→newest), with author + reactions hydrated.
  recent(groupId, limit = 80) {
    const rows = prep('gm_recent', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? ORDER BY m.rowid DESC LIMIT ?`).all(groupId, limit).reverse();
    return rows.map(hydrate);
  },
  // For bot long-poll: messages across all groups a bot belongs to, after a cursor.
  sinceForUser(userId, afterSeq, limit = 50) {
    const rows = prep('gm_since', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m
      JOIN group_members gm ON gm.group_id = m.group_id AND gm.user_id = ?
      LEFT JOIN users u ON u.id = m.user_id
      WHERE m.rowid > ? ORDER BY m.rowid ASC LIMIT ?`).all(userId, afterSeq || 0, limit);
    return rows.map(hydrate);
  },
  // Older history before a seq cursor (for scroll-up pagination), oldest→newest.
  older(groupId, beforeSeq, limit = 40) {
    const rows = prep('gm_older', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? AND m.rowid < ? ORDER BY m.rowid DESC LIMIT ?`).all(groupId, beforeSeq || 0, limit).reverse();
    return rows.map(hydrate);
  },
  pinnedFor(groupId) {
    const rows = prep('gm_pinned', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? AND m.pinned = 1 AND m.deleted_at IS NULL ORDER BY m.rowid DESC`).all(groupId);
    return rows.map(hydrate);
  },
  search(groupId, q, limit = 50) {
    const like = '%' + String(q).replace(/[\\%_]/g, c => '\\' + c) + '%';
    const rows = prep('gm_search', `SELECT m.rowid AS seq, m.*, u.username, u.avatar, u.auth_type, u.is_bot
      FROM group_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.group_id = ? AND m.deleted_at IS NULL AND m.body LIKE ? ESCAPE '\\'
      ORDER BY m.rowid DESC LIMIT ?`).all(groupId, like, limit);
    return rows.map(hydrate);
  },
  edit(id, body)     { prep('gm_edit', 'UPDATE group_messages SET body = ?, edited_at = ? WHERE id = ?').run(body, now(), id); return GroupMessages.full(id); },
  softDelete(id)     { prep('gm_del', 'UPDATE group_messages SET deleted_at = ?, body = NULL, media_id = NULL, pinned = 0 WHERE id = ?').run(now(), id); return GroupMessages.full(id); },
  setPinned(id, on)  { prep('gm_pin', 'UPDATE group_messages SET pinned = ? WHERE id = ?').run(on ? 1 : 0, id); return GroupMessages.full(id); },
  maxSeq() {
    const r = prep('gm_max', 'SELECT MAX(rowid) AS s FROM group_messages').get();
    return (r && r.s) || 0;
  },
};

function hydrate(m) {
  const deleted = !!m.deleted_at;
  return {
    id: m.id, seq: m.seq, groupId: m.group_id, kind: deleted ? 'deleted' : m.kind,
    body: deleted ? null : m.body, mediaId: deleted ? null : m.media_id, replyTo: m.reply_to, createdAt: m.created_at,
    editedAt: m.edited_at || null, deletedAt: m.deleted_at || null, pinned: !!m.pinned,
    user: (m.user_id && m.username != null) ? { id: m.user_id, username: m.username, avatar: m.avatar, authType: m.auth_type, isBot: !!m.is_bot } : null,
    reactions: deleted ? [] : Reactions.forMessage(m.id),
  };
}

const Reactions = {
  toggle(messageId, userId, emoji) {
    const has = prep('rx_has', 'SELECT 1 FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
      .get(messageId, userId, emoji);
    if (has) {
      prep('rx_del', 'DELETE FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?')
        .run(messageId, userId, emoji);
      return false;
    }
    prep('rx_ins', 'INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (?,?,?)')
      .run(messageId, userId, emoji);
    return true;
  },
  forMessage(messageId) {
    const rows = prep('rx_for', 'SELECT emoji, user_id FROM message_reactions WHERE message_id = ?').all(messageId);
    const out = {};
    rows.forEach(r => { (out[r.emoji] || (out[r.emoji] = [])).push(r.user_id); });
    return Object.entries(out).map(([emoji, users]) => ({ emoji, count: users.length, users }));
  },
};

const Bots = {
  create(b) {
    prep('b_ins', 'INSERT INTO bots (id, token, owner_id, webhook_url, created_at) VALUES (?,?,?,?,?)')
      .run(b.id, b.token, b.ownerId, b.webhookUrl || null, now());
    return Bots.byId(b.id);
  },
  byId(id)    { return prep('b_byId', 'SELECT * FROM bots WHERE id = ?').get(id) || null; },
  byToken(t)  { if (!t) return null; return prep('b_byToken', 'SELECT * FROM bots WHERE token = ?').get(t) || null; },
  forOwner(ownerId) {
    return prep('b_forOwner', `SELECT b.*, u.username, u.avatar FROM bots b JOIN users u ON u.id = b.id
      WHERE b.owner_id = ? ORDER BY b.created_at DESC`).all(ownerId).map(r => ({
        id: r.id, token: r.token, username: r.username, avatar: r.avatar,
        webhookUrl: r.webhook_url, createdAt: r.created_at,
      }));
  },
  setWebhook(id, url) { prep('b_hook', 'UPDATE bots SET webhook_url = ? WHERE id = ?').run(url || null, id); },
  destroy(id) { prep('b_del', 'DELETE FROM bots WHERE id = ?').run(id); },
};

// ─── Friends (persistent contacts + their DM conversations) ───────────────────
const Friends = {
  // Canonical ordering so (a,b) and (b,a) map to the same row.
  pair(x, y) { return x < y ? [x, y] : [y, x]; },
  between(x, y) {
    const [a, b] = Friends.pair(x, y);
    return prep('f_get', 'SELECT * FROM friendships WHERE a_id = ? AND b_id = ?').get(a, b) || null;
  },
  // Send (or auto-accept) a request from `from` to `to`. Returns { status, row }.
  request(from, to) {
    const [a, b] = Friends.pair(from, to);
    const cur = Friends.between(from, to);
    if (cur) {
      if (cur.status === 'accepted') return { status: 'accepted', row: cur };
      // A pending request the OTHER person sent → accepting it now makes us friends.
      if (cur.requester !== from) return { status: 'accepted', row: Friends.accept(from, to) };
      return { status: 'pending', row: cur };   // I already asked; nothing changes.
    }
    prep('f_ins', 'INSERT INTO friendships (a_id, b_id, requester, status, dm_id, created_at) VALUES (?,?,?,?,?,?)')
      .run(a, b, from, 'pending', null, now());
    return { status: 'pending', row: Friends.between(from, to) };
  },
  // `accepter` accepts a pending request from `other`. Mints the DM on first accept.
  accept(accepter, other) {
    const [a, b] = Friends.pair(accepter, other);
    const row = Friends.between(accepter, other);
    if (!row) return null;
    if (row.status === 'accepted') return row;
    if (row.requester === accepter) return row;   // can't accept your own outgoing request
    const dm = Groups.createDM(accepter, other);
    prep('f_acc', 'UPDATE friendships SET status = ?, dm_id = ? WHERE a_id = ? AND b_id = ?')
      .run('accepted', dm.id, a, b);
    return Friends.between(accepter, other);
  },
  // Delete a still-pending request (decliner ignores it). No DM exists yet.
  decline(x, y) {
    const [a, b] = Friends.pair(x, y);
    prep('f_decl', "DELETE FROM friendships WHERE a_id = ? AND b_id = ? AND status = 'pending'").run(a, b);
  },
  // Remove a friend (or cancel an outgoing request). Destroys the DM conversation too.
  remove(x, y) {
    const [a, b] = Friends.pair(x, y);
    const row = Friends.between(x, y);
    if (row && row.dm_id) Groups.destroy(row.dm_id);   // cascades messages/members/reactions
    prep('f_del', 'DELETE FROM friendships WHERE a_id = ? AND b_id = ?').run(a, b);
    return row;
  },
  // All relationships touching a user, normalised to { otherId, status, requester, dmId }.
  forUser(userId) {
    return prep('f_foruser', 'SELECT * FROM friendships WHERE a_id = ? OR b_id = ?').all(userId, userId)
      .map(r => ({ otherId: r.a_id === userId ? r.b_id : r.a_id, status: r.status, requester: r.requester, dmId: r.dm_id, createdAt: r.created_at }));
  },
};

module.exports = {
  db, now, publicUser,
  Users, Sessions, Resets, Media, Groups, GroupMessages, Reactions, Bots, Friends,
};
