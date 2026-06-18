'use strict';

// ─── CONFIG ────────────────────────────────────────────────────────────────────
const BOT_TOKEN  = 'bot_74af7d039e25c55a45be5bade047b3ede198c07a';
const GEMINI_KEY = 'AQ.Ab8RN6L_b8gsREMFF9OZP73r9MJeUC1FswVzxwYUUil6Uxjc6A';
const BASE       = 'https://chiperchat-production.up.railway.app';

// ─── STATE ─────────────────────────────────────────────────────────────────────
let cursor = 0;
// Simpan history percakapan per group biar Gemini ingat konteks
const histories = {};

// ─── HELPERS ───────────────────────────────────────────────────────────────────
const botHeaders = {
  'Content-Type': 'application/json',
  'Authorization': 'Bot ' + BOT_TOKEN,
};

async function sendMessage(groupId, text, replyTo = null) {
  await fetch(`${BASE}/api/bot/groups/${groupId}/messages`, {
    method: 'POST',
    headers: botHeaders,
    body: JSON.stringify({ text, replyTo }),
  });
}

async function askGemini(groupId, userMessage, username) {
  // Inisialisasi history kalau belum ada
  if (!histories[groupId]) histories[groupId] = [];

  const history = histories[groupId];

  // Tambah pesan user ke history
  history.push({
    role: 'user',
    parts: [{ text: `${username}: ${userMessage}` }],
  });

  // Jaga history maksimal 20 pesan (biar nggak terlalu panjang)
  if (history.length > 20) history.splice(0, history.length - 20);

  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${GEMINI_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          system_instruction: {
            parts: [{
              text: `Kamu adalah Gemini, asisten AI yang ramah di dalam platform chat terenkripsi bernama CipherChat.
Jawab dengan singkat dan natural seperti orang chat biasa — bukan essay.
Kalau ditanya soal teknis atau coding, boleh lebih detail.
Bahasa: sesuaikan dengan bahasa yang dipakai user (Indonesia atau Inggris).`,
            }],
          },
          contents: history,
        }),
      }
    );

    const data = await res.json();

    if (!res.ok) {
      console.error('Gemini error:', data);
      return '⚠️ Gemini error: ' + (data.error?.message || 'unknown');
    }

    const reply = data.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!reply) return '⚠️ Gemini tidak memberikan respons.';

    // Tambah reply Gemini ke history
    history.push({
      role: 'model',
      parts: [{ text: reply }],
    });

    return reply;

  } catch (err) {
    console.error('Fetch error:', err);
    return '⚠️ Gagal menghubungi Gemini.';
  }
}

// ─── MAIN LOOP ─────────────────────────────────────────────────────────────────
async function poll() {
  try {
    const res  = await fetch(`${BASE}/api/bot/updates?after=${cursor}&limit=50`, { headers: botHeaders });
    const data = await res.json();

    if (!res.ok) {
      console.error('Poll error:', data);
      return;
    }

    cursor = data.cursor ?? cursor;

    for (const msg of data.messages || []) {
      // Skip pesan dari bot sendiri atau system messages
      if (msg.isBot || msg.kind !== 'text') continue;

      const text     = (msg.body || '').trim();
      const groupId  = msg.groupId;
      const username = msg.user?.username || 'User';
      const msgId    = msg.id;

      // Bot hanya merespons kalau di-mention dengan @Gemini atau @gemini
      // ATAU kalau pesan diawali dengan tanda tanya
      const mentioned = /^@[Gg]emini\b/i.test(text);
      const question  = text.startsWith('?');

      if (!mentioned && !question) continue;

      // Bersihkan mention dari pesan
      const cleanText = text.replace(/^@[Gg]emini\s*/i, '').replace(/^\?\s*/, '').trim();
      if (!cleanText) {
        await sendMessage(groupId, 'Halo! Tanya apa aja ke gw dengan @Gemini [pertanyaan] 😊', msgId);
        continue;
      }

      console.log(`[${new Date().toLocaleTimeString()}] ${username} (${groupId}): ${cleanText}`);

      // Kirim "typing" indicator
      await sendMessage(groupId, '⏳ Lagi mikir...', msgId);

      const reply = await askGemini(groupId, cleanText, username);
      await sendMessage(groupId, reply, msgId);

      console.log(`[${new Date().toLocaleTimeString()}] Gemini replied: ${reply.slice(0, 80)}...`);
    }

  } catch (err) {
    console.error('Poll exception:', err.message);
  }
}

// ─── START ─────────────────────────────────────────────────────────────────────
async function main() {
  // Cek koneksi bot dulu
  const me = await fetch(`${BASE}/api/bot/me`, { headers: botHeaders });
  const meData = await me.json();

  if (!me.ok) {
    console.error('❌ Bot token invalid:', meData);
    process.exit(1);
  }

  console.log(`✅ Bot connected: ${meData.bot?.username}`);
  console.log(`📦 Member of ${meData.groups?.length || 0} group(s)`);
  console.log('👂 Listening for messages... (ketik @Gemini [pertanyaan] di grup)\n');

  // Poll setiap 1.5 detik
  setInterval(poll, 1500);
}

main();
