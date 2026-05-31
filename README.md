# CipherChat v3

Anonymous, end-to-end encrypted random + direct chat. The server is a **blind
relay** — it pairs people and forwards ciphertext, but never holds a key or sees a
message. v3 adds a mascot, a new strategy game, and modern sign-in.

## What's new in v3

- **Specter, the mascot.** A hand-built animated SVG phantom — the new logo across
  the auth screen, header, and lobby (and the favicon). It floats and blinks on its
  own, waves when the sign-in screen opens, perks up and hops when you match, and
  goes alert when your partner is typing. All transform/opacity, and it freezes for
  `prefers-reduced-motion`.
- **Quoridor** joins the Game Arena. Race your pawn to the far side of a 9×9 board
  while spending ten walls to box your opponent in. Full rules: face-to-face jumps,
  diagonal jumps when the jump is blocked, no overlapping/crossing walls, and the
  classic constraint that **a wall may never completely cut a player off from their
  goal** (verified by a path-search on every placement). Joins Chess, Connect Four,
  and Tic-Tac-Toe — all turn-based over the same blind relay.
- **Real sign-in.** Google Sign-In (OAuth — bring a free Client ID) plus a
  persistent email identity and a "stay anonymous" device option. Previously used
  identities show up as a one-tap **"Continue as"** picker, like a modern platform.

## Stack

Vanilla HTML/CSS/JS in a single `index.html` + an Express/Socket.IO relay in
`server.js`. No build step. Refined-dark theme, single indigo accent, Geist +
Clash Display, Phosphor-style inline-SVG icons.

## Run it

```powershell
npm install        # node_modules is already vendored here
npm start          # -> http://localhost:3000
```

Then open two browser windows, sign in on each, and hit **Find a stranger**.

## Deploy

See **[DEPLOY.md](./DEPLOY.md)** — one-host deploy on Render or Railway (both free,
both keep the WebSocket alive), plus the 5-minute Google OAuth setup.

## Privacy model

- Messages between two matched users are encrypted in the browser (ECDH + AES-GCM);
  the server relays only ciphertext.
- No database, no message logs. Identities live in your browser's `localStorage`.
- Game moves are relayed as plain coordinates (not secret) over the same channel.
- Inbox/DM-style messages are explicitly marked as **not** end-to-end encrypted.
