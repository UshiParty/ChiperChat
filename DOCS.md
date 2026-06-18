# CipherChat — Architecture, Admin & Operations Guide

> Dokumen lengkap untuk **CipherChat v3** (`cipherchat-v3`): cara kerja sistem dari lapisan ke lapisan, panduan admin untuk mengakses semua fitur, cara integrasi API dari luar, dan cara redeploy ke Railway via GitHub.
>
> Repo: `github.com/UshiParty/ChiperChat` · Stack: Node + Express 5 + Socket.IO + `node:sqlite` · Frontend: satu file `index.html`.

---

## Daftar Isi
1. [Ringkasan Produk](#1-ringkasan-produk)
2. [Core Interaction Layer](#2-core-interaction-layer)
3. [Infrastructure Layer](#3-infrastructure-layer)
4. [Service Layer](#4-service-layer)
5. [Ecosystem & Incentive Layer](#5-ecosystem--incentive-layer)
6. [Governance & Trust Layer](#6-governance--trust-layer)
7. [Admin Guide — mengakses semua fitur](#7-admin-guide--mengakses-semua-fitur)
8. [Integrasi API dari Luar](#8-integrasi-api-dari-luar)
9. [Redeploy ke Railway (GitHub)](#9-redeploy-ke-railway-github)
10. [Referensi: REST, Socket, DB, Env](#10-referensi-lengkap)

---

## 1. Ringkasan Produk

CipherChat sebenarnya **dua produk yang menyatu** dalam satu halaman:

| Mode | Sifat | Penyimpanan |
|------|-------|-------------|
| **1:1 stranger / DM** | End-to-end encrypted (ECDH P-256 + AES-GCM) | **Tidak disimpan** — server cuma relay buta |
| **Group chat** | Server-relayed, persisten | Disimpan di SQLite (sengaja, biar histori + bot jalan) |

Plus: **Game Arena** (Quoridor, Chess, Connect Four, Tic-Tac-Toe) di dalam chat 1:1, dan **Bot API** terprogram (token + webhook + long-poll) yang menjadikannya sebuah *platform*.

Identitas: **anonim (device id)**, **email + password**, atau **Google**. Sesi bertahan 60 hari (buka-tutup Chrome tetap balik ke identitas yang sama).

---

## 2. Core Interaction Layer

Lapisan ini = semua interaksi nyata antara user ↔ user dan user ↔ sistem.

### 2.1 Matchmaking & 1:1 (E2EE)
- **Find a stranger** → masuk antrian (`waitingQueue`, in-memory). Dua orang dipasangkan → `matched`.
- **Direct chat** dari sidebar online → `dm_request`.
- Setelah match: kedua sisi tukar kunci publik (`pubkey` → `partner_pubkey`), turunkan **shared AES-GCM key** lewat ECDH. Server tidak pernah lihat plaintext maupun kunci.
- Tiap pesan dikirim sebagai **amplop JSON terenkripsi**:
  ```jsonc
  { "id": "...", "kind": "text|image|voice", "text": "...",
    "media": { "dataB64": "...", "mime": "image/jpeg" }, "dur": 0,
    "reply": { "id": "...", "name": "...", "snip": "..." } }
  ```
  Amplop di-`AES-GCM` → dikirim via socket `message {roomId, ciphertext, iv}`. Karena media ikut di dalam amplop terenkripsi, server tetap buta (batas `maxHttpBufferSize` 12 MB untuk menampung double-base64).
- **Reaksi emoji** 1:1 pakai relay buta `reaction {roomId, msgId, emoji}` dengan model *toggle* yang konsisten antar-peer (tanpa server simpan apa pun).
- **Reply, gambar, voice note, markdown** semuanya berjalan di dalam amplop terenkripsi.

### 2.2 Group chat
- **Create / Join (kode 6 huruf) / List**. Tiap pesan disimpan & disebar via room `g:<groupId>`.
- Interaksi: kirim teks/gambar/voice, **reply**, **reaksi**, **edit**, **delete**, **pin**, **search**, **load older** (scroll ke atas), **typing "X is typing"**, **mention via markdown link** (opsional).
- Realtime: `group_send`, `group_react`, `group_edit`, `group_delete`, `group_pin`, `group_typing` → server broadcast `group_message`, `group_message_update`, `group_reaction`, `group_pins`, dst.

### 2.3 Game Arena
- Di dalam chat 1:1: `game_invite` → `game_accept`/`game_decline` → `game_start` (server acak pemain pertama) → `game_move`/`game_event` relay. State game tidak disimpan.

### 2.4 Notifikasi & kehadiran
- **Online list** real-time (sidebar). **Web Notification** saat tab tidak aktif (opsional, per setting). **Toast** in-app. **Sound cues**.

### 2.5 Teman & Direct Message (DM persisten)
- **Tambah teman**: dari online list klik ikon **orang+** di samping nama, atau buka panel **Friends** (ikon orang di header) lalu tempel **user ID**. Request butuh akun — anon/device pun punya ID.
- **Alur**: `POST /api/friends/request` → penerima dapat event `friend_request` (toast + **badge** di ikon Friends) → **Accept / Decline**. Saat diterima, server **mencetak satu "grup" bertipe `dm`** beranggota 2 orang sebagai wadah percakapan, lalu meng-*hot-join* kedua socket ke room `g:<dmId>` (tak perlu reconnect).
- **DM persisten** memakai ulang seluruh mesin grup (teks/gambar/voice, reply, reaksi, typing, histori, load-older) — jadi **tersimpan di SQLite**. Bedakan dari chat stranger 1:1 yang E2EE & tak disimpan: DM teman **bukan E2EE** (server-relayed, seperti grup). Pasangan DM **disembunyikan** dari daftar grup biasa dan dibuka lewat panel Friends; header-nya menampilkan "Direct message" tanpa tombol setting grup.
- **Hapus teman** menghancurkan percakapan DM-nya (cascade pesan/anggota/reaksi) dan menyiarkan `group_deleted` ke room.

---

## 3. Infrastructure Layer

```
┌─────────────────────────────────────────────────────────────┐
│ Browser (1 file index.html, ~5000 baris, IIFE, no framework) │
│   · WebCrypto (ECDH/AES-GCM)  · Socket.IO client  · fetch    │
└───────────────┬───────────────────────────┬─────────────────┘
                │ HTTPS (REST)               │ WSS (Socket.IO)
┌───────────────▼───────────────────────────▼─────────────────┐
│ Node.js ≥22.5  (Railway)                                     │
│   server.js  — Express 5 (REST) + Socket.IO (realtime)       │
│   auth.js    — accounts, sessions, scrypt, Google JWKS       │
│   db.js      — node:sqlite (sinkron, zero native build)      │
│   mailer.js  — nodemailer (SMTP) / dev transport             │
└───────────────┬──────────────────────────────────────────────┘
                │
        ┌───────▼────────┐
        │ ./data/cipherchat.db (SQLite, WAL)  ← WAJIB di Volume │
        └────────────────────────────────────┘
```

- **Runtime:** Node **≥22.5** wajib (`node:sqlite` belum ada di bawah itu). Lokal pakai 24; Railway harus ≥22.5 — sudah dipin via `engines` + `.nvmrc`.
- **Process:** satu proses, `npm start` → `node server.js`. Port dari `process.env.PORT` (Railway menyuntik otomatis), default 3000.
- **Persistence:** satu file SQLite (`./data/cipherchat.db`) mode WAL. **Di Railway, filesystem itu ephemeral** — tanpa Volume, DB hilang tiap redeploy. (Lihat §9.)
- **Static:** hanya `index.html` + `/api/media/*` yang publik; `*.js`/DB tidak di-serve.
- **Housekeeping:** tiap jam — hapus sesi kedaluwarsa + **reap media orphan** (anti disk penuh).
- **CORS:** `origin: '*'` (API bisa dipanggil dari luar; lihat §8).

**Dependencies:** `express`, `socket.io`, `nodemailer`. SQLite & crypto pakai built-in Node (tidak ada native build → deploy gampang).

---

## 4. Service Layer

Empat modul backend, tanggung jawab terpisah:

### `server.js` — HTTP + Realtime gateway
- Serve `index.html`, `/api/config`.
- Mount `/api/auth` (router dari auth.js).
- **Media**: upload (`POST /api/media`, rate-limited, validasi base64/mime) + serve (`GET /api/media/:id`).
- **Groups REST**: create/join/list/messages(+pagination)/search/pins/members/leave/rename/delete/add-bot.
- **Bot management REST** (owner) + **Bot API** (auth token bot).
- **Socket.IO**: matchmaking 1:1, relay E2EE, semua event group, game relay.
- **SSRF guard** untuk webhook bot, **error middleware** (no stack leak).

### `auth.js` — identitas & sesi
- `restore / anon / signup / login / google / logout / forgot / reset / me`.
- **scrypt** async + params tersimpan di hash (`scrypt$N$r$p$salt$hash`).
- **Google ID token** diverifikasi via **JWKS RS256** (cek iss/aud/exp/email_verified). Tanpa `GOOGLE_CLIENT_ID` → endpoint nolak.
- **Rate limiter** in-memory per IP+bucket (dipakai ulang server.js untuk media).
- `requireUser` middleware (Bearer token), `adoptDevice` (biar email account balik via device).

### `db.js` — persistence (node:sqlite)
- Tabel: `users`, `sessions`, `password_resets`, `groups`, `group_members`, `group_messages`, `message_reactions`, `media`, `bots`.
- API objek: `Users`, `Sessions`, `Resets`, `Media`, `Groups`, `GroupMessages`, `Reactions`, `Bots`.
- `GroupMessages` mendukung `recent / older(pagination) / search / pinnedFor / edit / softDelete / setPinned`. Migrasi kolom otomatis (`edited_at`, `deleted_at`, `pinned`).

### `mailer.js` — email transaksional
- SMTP kalau env terisi; kalau tidak, dev transport yang nge-log link reset. Dipakai oleh `/forgot`.

---

## 5. Ecosystem & Incentive Layer

CipherChat dirancang sebagai **platform**, bukan aplikasi tertutup. Lapisan ekosistemnya:

### 5.1 Bot platform (titik ekspansi utama)
Pihak ketiga bisa membangun di atas CipherChat **tanpa izin khusus**:
- Buat bot di UI → dapat **token**.
- Dua model integrasi: **polling** (`GET /api/bot/updates`) atau **webhook** (server push tiap pesan grup).
- Bot bisa join grup, kirim pesan, reply. Lihat `bot-example.js` (echo/`/ping`/`/roll`).
- **Insentif developer:** API terbuka, anonim, gratis, tanpa review, dua model transport, contoh siap pakai. Nilai mengalir: developer bikin bot berguna → grup makin hidup → user retensi naik.

### 5.2 Group ownership
- Pembuat grup = **owner** dengan kendali penuh (rename, delete grup, pin, hapus pesan siapa pun, tambah bot). Ini insentif "memiliki ruang" — owner termotivasi mengelola komunitasnya.
- **Join code** = distribusi viral tanpa friksi (bagikan 6 huruf).

### 5.3 User
- **Insentif privasi**: 1:1 E2EE + tak tersimpan + tak bisa di-search by design = nilai jual yang Discord/Slack tak punya.
- **Zero-install, web-first, anonim** = friksi masuk ~0.
- **Games arena** = retensi & alasan kembali.

### 5.4 Di mana incentive layer bisa diperluas (belum diimplementasi)
Saat ini **tidak ada token/ekonomi**. Kalau mau menambah lapisan insentif terukur, titik kait paling natural:
- **Reputasi/peran** di tabel `group_members.role` (sudah ada owner/member/bot → bisa tambah moderator, verified, kontributor).
- **Kuota/kredit** di tabel `users` (kolom statistik sudah ada: `chats/messages/keys`) — bisa jadi basis gamifikasi.
- **Bot marketplace**: daftar bot publik + rating, dibangun di atas `bots` + endpoint baru.
> Catatan jujur: hal-hal di atas adalah *arah pengembangan*, bukan fitur yang sudah jalan.

---

## 6. Governance & Trust Layer

### 6.1 Batas kepercayaan (apa yang server bisa & tidak bisa lihat)
| Data | Server bisa baca? |
|------|-------------------|
| Pesan 1:1 (teks/gambar/voice) | ❌ Tidak — E2EE, server cuma relay ciphertext |
| Reaksi/ reply 1:1 | ❌ (di dalam amplop terenkripsi; `msgId` reaksi cuma id acak) |
| Pesan grup | ✅ Ya — disimpan di SQLite (by design, bukan E2EE) |
| Password | ❌ Hanya hash scrypt (irreversible) |
| Email/Google identity | ✅ (untuk akun) |

**Implikasi governance:** moderasi & histori **hanya mungkin di grup**. 1:1 sengaja tak bisa dimoderasi/di-search — itu fitur privasi, bukan bug.

### 6.2 Mekanisme keamanan (sudah aktif)
- **Password**: scrypt async, params di-encode (bisa dinaikkan tanpa rusak hash lama), `timingSafeEqual`.
- **Google**: verifikasi tanda tangan **JWKS RS256** + cek `iss/aud/exp/email_verified`. (Sebelumnya rentan account-takeover — sudah ditutup.)
- **SSRF**: webhook bot menolak IP privat/loopback/link-local (anti akses metadata cloud & service internal), re-resolve saat kirim (anti DNS-rebinding).
- **Rate limiting** per IP: anon/signup/login/google/forgot/reset/restore/media.
- **Sesi**: token 64-hex (256-bit), TTL 60 hari, self-destruct saat kedaluwarsa, purge tiap jam, `logout` menghapus token.
- **Media**: ID 128-bit acak (capability URL, tak bisa ditebak), kind diturunkan dari mime (tak dipercaya dari client), validasi base64, ukuran ≤4 MB, **GC orphan** tiap jam.
- **XSS**: semua konten user dirender via `textContent`/`createTextNode`; markdown punya renderer aman (tak ada `innerHTML` dengan data user). Link `rel="noopener noreferrer nofollow"`.
- **Error middleware**: tidak membocorkan stack trace.

### 6.3 Peran & moderasi (in-app governance)
- **Owner** grup: rename, delete grup, **pin/unpin**, **hapus pesan siapa pun**, tambah bot. Owner tidak bisa "leave" (harus delete) agar grup tak jadi yatim.
- **Member**: kirim/reply/react/edit-hapus **pesan sendiri**, leave.
- **Bot**: anggota terprogram; pesannya bisa di-pin/hapus owner.

### 6.4 Retensi data
- 1:1: nol (ephemeral by nature).
- Grup: persisten sampai pesan dihapus (soft-delete → body/media dikosongkan) atau grup dihapus (cascade ke pesan, reaksi, membership).
- Media: dihapus otomatis bila tak direferensikan pesan mana pun (>1 jam).

---

## 7. Admin Guide — mengakses semua fitur

> CipherChat tidak punya "super-admin panel" terpisah. Yang ada **dua level admin**: **(A) Operator** (kamu yang pegang server/Railway/DB) dan **(B) Owner grup** (kekuasaan moderasi in-app). Berikut cara akses semuanya.

### A. Operator (server/host)
**Jalankan lokal:**
```bash
node server.js            # buka http://localhost:3000
```
Setelah edit file `.js` → **restart** `node`. Setelah edit `index.html` → **hard-refresh** (Ctrl+Shift+R).

**Inspeksi / kelola database** (saat server mati, atau hati-hati saat WAL):
```bash
# lihat semua user
node -e "for(const r of require('./db').db.prepare('SELECT auth_type,username,email FROM users').all()) console.log(r)"
# lihat semua grup
node -e "for(const r of require('./db').db.prepare('SELECT name,join_code FROM groups').all()) console.log(r)"
# RESET total (hapus DB; dibuat ulang saat start)
#   PowerShell:  Remove-Item -Force data\cipherchat.db*
```
**Lihat log:** output `node server.js` (atau log Railway → tab Deployments → Logs).

### B. Owner grup (moderasi in-app)
1. Header → ikon **👥 Groups**.
2. **Create a group** → kamu jadi **owner**, dapat **join code** (bagikan).
3. Buka grup → ikon **⚙️ (Group settings)**:
   - **Rename**, **copy join code**, **Add a bot**, **Delete group** (owner), **Leave** (member).
4. Hover pesan apa pun → toolbar: **react · reply · edit (punyamu) · pin (owner) · copy · delete (punyamu / owner bisa semua)**.
5. **Pin** → muncul bar pinned di atas (klik untuk loncat ke pesannya).
6. **🔍 Search** (ikon di header grup) → cari pesan dalam grup.

### Akses tiap fitur dari UI
| Fitur | Cara |
|------|------|
| Anonim / Email / Google sign-in | Layar awal (auth overlay) |
| Forgot password | "Forgot password?" di form email → link reset (lokal: muncul di toast) |
| Random chat | Lobby → **Find a stranger** |
| Direct message (instan, sekali jalan) | Klik user di sidebar online |
| Tambah teman / terima request | Ikon **orang+** di online list, atau **👤 Friends** di header (badge = jumlah request masuk) → Accept/Decline |
| DM teman (tersimpan) | **👤 Friends** → klik teman → percakapan persisten terbuka |
| Reaksi / reply / gambar / voice (1:1 & grup) | Hover bubble (reaksi/reply), tombol 📷 / 🎙️ di composer, atau **paste / drag-drop** gambar |
| Group create/join | 👥 → ➕ / # |
| Edit / delete / pin / search / load-older | Hover pesan grup / ikon header / scroll ke atas |
| Bots | 👥 → 🤖 (create, copy token, set webhook, hapus) |
| Light/Dark mode | ⚙️ Settings → Appearance → **Light mode** |
| Privacy (tampil online / terima DM), notifikasi, suara | ⚙️ Settings |
| Games | Dalam chat 1:1 → tombol **Play** |

---

## 8. Integrasi API dari Luar

Server CORS `*` → bisa dipanggil dari mana saja. Dua jenis auth: **Bearer token** (user) dan **Bot token** (`Authorization: Bot <token>`).

### 8.1 Sebagai user (akun)
```bash
BASE=https://<app-railway>.up.railway.app

# Anonim (device): dapat token
curl -X POST $BASE/api/auth/anon -H 'Content-Type: application/json' \
  -d '{"deviceId":"my-stable-id","username":"Me"}'
# → { "user": {...}, "token": "<bearer>" }

# Pakai token untuk semua endpoint user:
curl $BASE/api/groups -H "Authorization: Bearer <bearer>"
```

### 8.2 Sebagai bot (cara umum integrasi luar)
1. Di UI: **Groups → 🤖 → Create bot** → **copy token** (`bot_...`).
2. Tambahkan bot ke grup (Group settings → Add a bot) **atau** bot join via kode.
3. Drive bot dari server/skrip-mu:

**Polling (paling sederhana):**
```js
const BASE = 'https://<app>.up.railway.app', TOKEN = 'bot_xxx';
let cursor = 0;
setInterval(async () => {
  const r = await fetch(`${BASE}/api/bot/updates?after=${cursor}&token=${TOKEN}`).then(r => r.json());
  cursor = r.cursor;
  for (const m of r.messages) {
    if (m.user && m.body)                       // abaikan pesan sistem / sendiri
      fetch(`${BASE}/api/bot/groups/${m.groupId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bot ${TOKEN}` },
        body: JSON.stringify({ text: `echo: ${m.body}`, replyTo: m.id }),
      });
  }
}, 1500);
```
> Contoh siap pakai: **`bot-example.js`** → `BOT_TOKEN=bot_xxx BASE=https://... node bot-example.js`.

**Webhook (server push):**
- Set di UI (Bots → field webhook) atau:
  ```bash
  curl -X POST $BASE/api/bots/<botId>/webhook -H "Authorization: Bearer <ownerToken>" \
    -H 'Content-Type: application/json' -d '{"url":"https://my-service.com/hook"}'
  ```
- Tiap pesan grup → server `POST` ke URL kamu: `{ "type":"group_message", "message": { ... } }`.
- ⚠️ URL harus publik (IP privat/loopback ditolak oleh SSRF guard).

Kontrak lengkap endpoint bot ada di [§10](#10-referensi-lengkap).

---

## 9. Redeploy ke Railway (GitHub)

> **Konteks penting:** file backend (`db.js`, `auth.js`, `mailer.js`) + fitur baru **belum ter-commit** ke GitHub — jadi versi yang sekarang ke-deploy di Railway adalah versi LAMA tanpa fitur ini. Redeploy = commit semua, push, lalu pastikan Node & Volume benar.

### Langkah 1 — Commit & push (memicu auto-deploy Railway)
Railway yang terhubung ke repo GitHub akan **auto-build & deploy tiap push** ke branch yang dipantau (biasanya `main`).
```bash
git add -A
git commit -m "feat: DB-backed accounts, groups, media, bots, security hardening"
git push origin main
```
(`.gitignore` sudah dibuat agar `data/`, log, `node_modules`, `.docx` tidak ikut ter-commit.)

### Langkah 2 — Node version (KRITIS)
`node:sqlite` butuh **Node ≥22.5**. Sudah dipin via:
- `package.json` → `"engines": { "node": ">=22.5.0" }`
- `.nvmrc` → `24`

Pastikan di Railway service → **Settings**, tidak ada override Node versi lama. Kalau Railway pakai Nixpacks, dia akan ikut `engines`/`.nvmrc`. Kalau masih ke-detect Node 18 → set variabel `NIXPACKS_NODE_VERSION=24` di Railway.

### Langkah 3 — Persistent Volume (KRITIS — biar data tak hilang)
Filesystem Railway **ephemeral**. Tanpa volume, `./data/cipherchat.db` (semua akun, grup, pesan) **terhapus tiap redeploy/restart**.
1. Railway → service → **Volumes** → **New Volume**.
2. **Mount path:** `/app/data` (Railway build di `/app`, dan kode menulis ke `./data`).
3. Deploy ulang. DB sekarang persisten.

### Langkah 4 — Environment Variables (Railway → Variables)
| Var | Wajib? | Guna |
|-----|--------|------|
| `NODE_ENV` | disarankan | set `production` |
| `GOOGLE_CLIENT_ID` | opsional | aktifkan Google sign-in (tanpa ini, email & anonim tetap jalan) |
| `SMTP_HOST` `SMTP_PORT` `SMTP_USER` `SMTP_PASS` | opsional | kirim email reset password sungguhan |
| `MAIL_FROM` | opsional | header From email |
| `APP_URL` | opsional | base URL untuk link reset, mis. `https://<app>.up.railway.app` |
| `PORT` | — | **jangan di-set**, Railway menyuntik otomatis |

### Langkah 5 — Verifikasi pasca-deploy
```bash
curl -s -o /dev/null -w "%{http_code}\n" https://<app>.up.railway.app/          # → 200
curl -s https://<app>.up.railway.app/api/config                                  # → {"googleClientId":"..."}
curl -s -X POST https://<app>.up.railway.app/api/auth/anon \
  -H 'Content-Type: application/json' -d '{"deviceId":"deploycheck"}'            # → {user, token}
```
Cek **Deployments → Logs** harus ada `🔒 CipherChat → ...` tanpa error `ERR_SQLITE` / `no such column`.

### Rollback
Railway → **Deployments** → pilih deploy lama → **Redeploy**. Atau `git revert <sha> && git push`.

### Catatan domain & socket
Socket.IO jalan di domain yang sama (`io()` tanpa URL) → otomatis pakai WSS Railway. Tidak perlu config CORS tambahan untuk web app sendiri.

---

## 10. Referensi Lengkap

### 10.1 REST Endpoints
**Umum:** `GET /` (page) · `GET /api/config`

**Auth `/api/auth`** (semua balas `{user, token}` kecuali disebut):
`POST /restore` · `/anon` · `/signup` · `/login` · `/google` (butuh `GOOGLE_CLIENT_ID`) · `/logout {ok}` · `/forgot {ok,devLink?}` · `/reset {ok}` · `GET /me` · `PATCH /me`

**Media:** `POST /api/media` (auth, `{dataB64,mime}`→`{id,url}`) · `GET /api/media/:id` (publik, capability URL)

**Groups** (auth):
`POST /api/groups {name}` · `POST /api/groups/join {code}` · `GET /api/groups` · `GET /api/groups/:id/messages?before=&limit=` · `GET /api/groups/:id/search?q=` · `GET /api/groups/:id/pins` · `GET /api/groups/:id/members` · `POST /api/groups/:id/leave` · `PATCH /api/groups/:id {name}` · `DELETE /api/groups/:id` · `POST /api/groups/:id/bots {botId}`

**Friends** (auth): `GET /api/friends` (→`{friends,incoming,outgoing}`) · `POST /api/friends/request {userId}` (→`{status:'pending'|'accepted', friend?}`) · `POST /api/friends/accept {userId}` (→`{friend}`) · `POST /api/friends/decline {userId}` (→`{ok}`) · `DELETE /api/friends/:userId` (→`{ok}`, hapus teman + hancurkan DM). DM-nya dibaca via endpoint Groups biasa (`GET /api/groups/:dmId/messages`).

**Bots (owner, auth):** `POST /api/bots {username}` · `GET /api/bots` · `DELETE /api/bots/:id` · `POST /api/bots/:id/webhook {url}`

**Bot API (`Authorization: Bot <token>`):** `GET /api/bot/me` · `GET /api/bot/updates?after=&limit=` · `POST /api/bot/join {code}` · `POST /api/bot/groups/:id/messages {text,replyTo?}`

### 10.2 Socket.IO Events
Handshake: `io({ auth: { token } })` (opsional untuk 1:1, wajib untuk grup).

**Client → Server:** `register` · `update_settings` · `find` · `cancel` · `inbox_msg` · `dm_request` · `pubkey` · `message` · `reaction` · `typing` · `group_subscribe` · `group_send` · `group_react` · `group_typing` · `group_edit` · `group_delete` · `group_pin` · `game_invite/accept/decline/move/event` · `leave_room`

**Server → Client:** `online_users` · `queued` · `cancelled` · `matched` · `partner_pubkey` · `message` · `reaction` · `typing` · `partner_left` · `inbox_msg` · `inbox_sent` · `dm_error` · `group_message` · `group_message_update` · `group_reaction` · `group_pins` · `group_members` · `group_renamed` · `group_deleted` · `group_typing` · `friend_request` · `friends_changed` · `game_*`

> Catatan: `online_users` kini menyertakan `id` (user id DB) tiap entri agar online list bisa memetakan orang ke tombol "tambah teman". Aksi teman lewat REST; server cukup *push* `friend_request`/`friends_changed`.

### 10.3 Tabel Database
`users`, `sessions`, `password_resets`, `groups` (kolom `type`: `'group'` | `'dm'`), `group_members`, `group_messages` (+`edited_at`,`deleted_at`,`pinned`), `message_reactions`, `media`, `bots`, `friendships`.

`friendships` — satu baris per relasi, disimpan sebagai pasangan terurut (`a_id < b_id`) plus `requester`, `status` (`pending`/`accepted`), `dm_id` (grup `dm` yang menampung percakapan), `created_at`.

### 10.4 Environment Variables
`PORT` (auto) · `NODE_ENV` · `GOOGLE_CLIENT_ID` · `SMTP_HOST` · `SMTP_PORT` · `SMTP_USER` · `SMTP_PASS` · `MAIL_FROM` · `APP_URL`

---

*Dokumen ini menjelaskan keadaan kode saat ini. Untuk daftar fitur yang sengaja ditunda (presence dot member, @mention, link preview, dll.), lihat catatan internal.*
