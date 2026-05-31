'use strict';
const express = require('express');
const http    = require('http');
const { Server } = require('socket.io');
const path    = require('path');
const crypto  = require('crypto');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, {
  cors: { origin: '*' },
  pingTimeout: 60000,
  pingInterval: 25000,
});

app.use(express.static(path.join(__dirname)));
app.get('/',           (_, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/api/config', (_, res) => res.json({
  googleClientId: process.env.GOOGLE_CLIENT_ID || '',
}));

// ─── State ─────────────────────────────────────────────────────────────────
const waitingQueue = [];       // [{ socketId, username, country }]
const rooms        = new Map();// roomId → { users:[sid,sid], type:'random'|'dm' }
const socketToRoom = new Map();// sid → roomId
const socketMeta   = new Map();// sid → UserMeta

// UserMeta shape:
// { username, country, isVisible, allowDM, authType, email, inQueue }

// ─── Helpers ────────────────────────────────────────────────────────────────
const uid = () => crypto.randomBytes(16).toString('hex');

function removeFromQueue(sid) {
  const i = waitingQueue.findIndex(u => u.socketId === sid);
  if (i !== -1) {
    waitingQueue.splice(i, 1);
    const m = socketMeta.get(sid);
    if (m) m.inQueue = false;
  }
}

function destroyRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  room.users.forEach(sid => {
    socketToRoom.delete(sid);
    io.sockets.sockets.get(sid)?.leave(roomId);
  });
  rooms.delete(roomId);
}

function buildOnlineList() {
  const list = [];
  socketMeta.forEach((m, sid) => {
    if (m.isVisible) {
      list.push({
        socketId: sid,
        username: m.username,
        country:  m.country,
        authType: m.authType,
        allowDM:  m.allowDM,
        busy:     socketToRoom.has(sid) || m.inQueue,
      });
    }
  });
  return list;
}

function broadcastOnline() {
  io.emit('online_users', buildOnlineList());
}

function createRoom(sid1, sid2, type) {
  const roomId = uid();
  rooms.set(roomId, { users: [sid1, sid2], type });
  socketToRoom.set(sid1, roomId);
  socketToRoom.set(sid2, roomId);
  const s1 = io.sockets.sockets.get(sid1);
  const s2 = io.sockets.sockets.get(sid2);
  if (!s1 || !s2) { destroyRoom(roomId); return null; }
  s1.join(roomId);
  s2.join(roomId);
  return roomId;
}

// ─── Socket handlers ────────────────────────────────────────────────────────
io.on('connection', socket => {

  /* ── Register / update profile ── */
  socket.on('register', ({ username, country, isVisible = true, allowDM = true, authType = 'device', email = null }) => {
    socketMeta.set(socket.id, {
      username: String(username || 'Stranger').slice(0, 32),
      country:  String(country  || 'Unknown').slice(0, 50),
      isVisible: Boolean(isVisible),
      allowDM:   Boolean(allowDM),
      authType:  String(authType),
      email:     email ? String(email).slice(0, 64) : null,
      inQueue:   false,
    });
    broadcastOnline();
    socket.emit('online_users', buildOnlineList());
  });

  /* ── Update privacy settings ── */
  socket.on('update_settings', ({ isVisible, allowDM }) => {
    const m = socketMeta.get(socket.id);
    if (!m) return;
    if (isVisible !== undefined) m.isVisible = Boolean(isVisible);
    if (allowDM   !== undefined) m.allowDM   = Boolean(allowDM);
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
      const u1 = waitingQueue.shift();
      const u2 = waitingQueue.shift();
      const m1 = socketMeta.get(u1.socketId); if (m1) m1.inQueue = false;
      const m2 = socketMeta.get(u2.socketId); if (m2) m2.inQueue = false;

      const roomId = createRoom(u1.socketId, u2.socketId, 'random');
      if (!roomId) return;

      const meta1 = socketMeta.get(u1.socketId) || {};
      const meta2 = socketMeta.get(u2.socketId) || {};

      io.sockets.sockets.get(u1.socketId)?.emit('matched', {
        roomId, initiator: true, type: 'random',
        partner: { username: meta2.username, country: meta2.country, authType: meta2.authType },
      });
      io.sockets.sockets.get(u2.socketId)?.emit('matched', {
        roomId, initiator: false, type: 'random',
        partner: { username: meta1.username, country: meta1.country, authType: meta1.authType },
      });
      broadcastOnline();
    }
  });

  socket.on('cancel', () => {
    removeFromQueue(socket.id);
    socket.emit('cancelled');
    broadcastOnline();
  });

  /* ── Inbox message (bypasses busy/queue check, plaintext delivery) ── */
  socket.on('inbox_msg', ({ targetSocketId, text }) => {
    if (targetSocketId === socket.id) return;
    const tm = socketMeta.get(targetSocketId);
    const mm = socketMeta.get(socket.id);
    if (!tm) { socket.emit('dm_error', { msg: 'User not found or went offline.' }); return; }
    if (!tm.allowDM) { socket.emit('dm_error', { msg: `${tm.username} is not accepting messages.` }); return; }
    const safe = String(text || '').slice(0, 500).trim();
    if (!safe) return;
    io.to(targetSocketId).emit('inbox_msg', {
      fromId:  socket.id,
      from:    mm?.username || 'Stranger',
      country: mm?.country  || 'Unknown',
      text:    safe,
    });
    socket.emit('inbox_sent', { to: tm.username });
  });

  /* ── Direct message ── */
  socket.on('dm_request', ({ targetSocketId }) => {
    if (targetSocketId === socket.id) return;
    if (socketToRoom.has(socket.id)) {
      socket.emit('dm_error', { msg: 'You are already in a chat. Disconnect first.' });
      return;
    }
    const tm = socketMeta.get(targetSocketId);
    const mm = socketMeta.get(socket.id);
    if (!tm) { socket.emit('dm_error', { msg: 'User not found or went offline.' }); return; }
    if (!tm.allowDM) { socket.emit('dm_error', { msg: `${tm.username} is not accepting DMs.` }); return; }
    if (socketToRoom.has(targetSocketId) || tm.inQueue) {
      socket.emit('dm_error', { msg: `${tm.username} is currently busy.` });
      return;
    }

    const roomId = createRoom(socket.id, targetSocketId, 'dm');
    if (!roomId) return;

    io.sockets.sockets.get(socket.id)?.emit('matched', {
      roomId, initiator: true, type: 'dm',
      partner: { username: tm.username, country: tm.country, authType: tm.authType },
    });
    io.sockets.sockets.get(targetSocketId)?.emit('matched', {
      roomId, initiator: false, type: 'dm',
      partner: { username: mm?.username || 'Stranger', country: mm?.country || 'Unknown', authType: mm?.authType || 'device' },
    });
    broadcastOnline();
  });

  /* ── E2EE relay (server is blind to content) ── */
  socket.on('pubkey',  ({ roomId, pubkey }) => socket.to(roomId).emit('partner_pubkey', { pubkey }));

  socket.on('message', ({ roomId, ciphertext, iv }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    const m = socketMeta.get(socket.id) || {};
    socket.to(roomId).emit('message', { ciphertext, iv, from: m.username });
  });

  socket.on('typing', ({ roomId, isTyping }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('typing', { isTyping });
  });

  /* ── Mini-games relay (turn-based · server stays a blind relay) ── */
  socket.on('game_invite', ({ roomId, gameId }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    const m = socketMeta.get(socket.id) || {};
    socket.to(roomId).emit('game_invite', { gameId: String(gameId || '').slice(0, 24), from: m.username });
  });

  socket.on('game_decline', ({ roomId, gameId }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('game_declined', { gameId: String(gameId || '').slice(0, 24) });
  });

  // Accept → server coin-flips who is player 1 (moves first) and tells both sides their role.
  socket.on('game_accept', ({ roomId, gameId }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    const room = rooms.get(roomId);
    if (!room) return;
    const [a, b] = room.users;
    const gid   = String(gameId || '').slice(0, 24);
    const first = Math.random() < 0.5 ? a : b;
    io.to(a).emit('game_start', { gameId: gid, role: a === first ? 1 : 2 });
    io.to(b).emit('game_start', { gameId: gid, role: b === first ? 1 : 2 });
  });

  socket.on('game_move', ({ roomId, move }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('game_move', { move });
  });

  // Generic side-channel for forfeit / rematch handshake / leave.
  socket.on('game_event', ({ roomId, event, payload }) => {
    if (socketToRoom.get(socket.id) !== roomId) return;
    socket.to(roomId).emit('game_event', { event: String(event || '').slice(0, 32), payload });
  });

  /* ── Leave room ── */
  socket.on('leave_room', () => {
    const roomId = socketToRoom.get(socket.id);
    if (!roomId) return;
    const room = rooms.get(roomId);
    if (room) room.users.forEach(sid => {
      if (sid !== socket.id) io.to(sid).emit('partner_left');
    });
    destroyRoom(roomId);
    broadcastOnline();
  });

  /* ── Disconnect ── */
  socket.on('disconnect', () => {
    removeFromQueue(socket.id);
    const roomId = socketToRoom.get(socket.id);
    if (roomId) {
      const room = rooms.get(roomId);
      if (room) room.users.forEach(sid => {
        if (sid !== socket.id) io.to(sid).emit('partner_left');
      });
      destroyRoom(roomId);
    }
    socketMeta.delete(socket.id);
    broadcastOnline();
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`\n🔒 CipherChat → http://localhost:${PORT}\n`));
