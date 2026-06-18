'use strict';
/*
 * CipherChat example bot — a tiny, dependency-free reference for the bot API.
 *
 * 1. In the app: open Groups → 🤖 Bots → Create a bot → copy its token.
 * 2. Add the bot to a group (group settings → "Add a bot", or this bot can join a
 *    code itself — see joinByCode below).
 * 3. Run:  BOT_TOKEN=bot_xxx node bot-example.js
 *    (optionally  BASE=http://localhost:3000  JOIN_CODE=ABC123 )
 *
 * It long-polls /api/bot/updates and replies. Commands:
 *   /ping            → "pong 🏓"
 *   /echo <text>     → repeats your text
 *   /roll [N]        → rolls a d-N (default 6)
 *   /help            → lists commands
 * Any other message gets a friendly nudge (only when the bot is @-addressed-ish,
 * i.e. the message starts with "/").
 */

const BASE  = (process.env.BASE || 'http://localhost:3000').replace(/\/+$/, '');
const TOKEN = process.env.BOT_TOKEN || process.argv[2];
const JOIN  = process.env.JOIN_CODE || null;

if (!TOKEN) {
  console.error('Missing token. Usage:  BOT_TOKEN=bot_xxx node bot-example.js');
  process.exit(1);
}

const auth = { Authorization: 'Bot ' + TOKEN, 'Content-Type': 'application/json' };

async function api(path, opts = {}) {
  const res = await fetch(BASE + path, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`${res.status} ${path}: ${JSON.stringify(data)}`);
  return data;
}

async function reply(groupId, text, replyTo) {
  return api(`/api/bot/groups/${groupId}/messages`, {
    method: 'POST',
    body: JSON.stringify({ text, replyTo: replyTo || undefined }),
  });
}

function handle(text) {
  const [cmd, ...rest] = text.trim().split(/\s+/);
  const arg = rest.join(' ');
  switch (cmd.toLowerCase()) {
    case '/ping': return 'pong 🏓';
    case '/echo': return arg || '(nothing to echo)';
    case '/roll': {
      const n = Math.max(2, Math.min(1000, parseInt(arg, 10) || 6));
      return `🎲 rolled a ${1 + Math.floor(Math.random() * n)} (d${n})`;
    }
    case '/help':
      return 'Commands: /ping · /echo <text> · /roll [N] · /help';
    default:
      return cmd.startsWith('/') ? `Unknown command "${cmd}". Try /help` : null;
  }
}

async function main() {
  const me = await api('/api/bot/me');
  console.log(`🤖 ${me.bot.username} online. In ${me.groups.length} group(s).`);

  if (JOIN) {
    try { const g = await api('/api/bot/join', { method: 'POST', body: JSON.stringify({ code: JOIN }) }); console.log('Joined group:', g.group.name); }
    catch (e) { console.error('Join failed:', e.message); }
  }

  // Start at the latest cursor so we don't reply to old history on boot.
  let cursor = 0;
  try { cursor = (await api('/api/bot/updates?after=0&limit=1')).cursor || 0; } catch {}

  console.log('Polling for messages… (Ctrl+C to stop)');
  for (;;) {
    try {
      const { messages, cursor: next } = await api(`/api/bot/updates?after=${cursor}`);
      cursor = next;
      for (const m of messages) {
        if (!m.user || m.user.id === me.bot.id || !m.body) continue;   // skip system / self / non-text
        const out = handle(m.body);
        if (out) { await reply(m.groupId, out, m.id); console.log(`↩︎  ${m.groupId}: ${out}`); }
      }
    } catch (e) {
      console.error('poll error:', e.message);
    }
    await new Promise(r => setTimeout(r, 1500));
  }
}

main().catch(e => { console.error(e); process.exit(1); });
