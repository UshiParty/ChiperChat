# Deploying CipherChat v3

CipherChat runs a **persistent Socket.IO server** (`server.js`). That rules out
Vercel/Netlify "serverless" hosting for the realtime part — those platforms only
run short-lived functions and will drop the WebSocket. The simplest correct setup
is a **single Node host** that serves both the static page and the sockets.

Recommended hosts (both free, both support WebSockets): **Render** or **Railway**.

> Why not Vercel? Vercel can host the static `index.html` fine, but the live chat,
> matchmaking, and game moves all flow over a long-lived Socket.IO connection that
> a serverless function can't keep open. Render/Railway keep one process running,
> so everything works with zero code changes. (You can always split later: static
> on Vercel + this server on Render, pointed at via `io('https://your-server')`.)

---

## What the server reads from the environment

| Variable           | Required | Purpose                                                        |
|--------------------|----------|----------------------------------------------------------------|
| `PORT`             | no       | Set automatically by Render/Railway. Local default is `3000`.  |
| `GOOGLE_CLIENT_ID` | no       | Enables real Google Sign-In. Without it, email + anonymous still work and the Google button shows a friendly "needs setup" hint. |

---

## Option A — Render (recommended)

1. Push this folder to a GitHub repo (or use Render's "Public Git" / manual deploy).
2. On <https://dashboard.render.com> → **New** → **Web Service** → connect the repo.
3. Settings:
   - **Root Directory:** the folder containing `server.js` (e.g. `omegle-clone-v3` if it's a subfolder).
  - **Runtime:** Node\**Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance Type:** Free
4. (Optional) **Environment** → add `GOOGLE_CLIENT_ID` = your client ID (see below).
   Do **not** set `PORT` — Render injects it.
5. **Create Web Service**. Your app goes live at `https://<name>.onrender.com`.

WebSockets are on by default for Render web services — nothing to toggle.

---

## Option B — Railway

**Dashboard:**
1. <https://railway.app> → **New Project** → **Deploy from GitHub repo**.
2. Railway auto-detects Node and runs `npm install` then `npm start`.
3. **Variables** → add `GOOGLE_CLIENT_ID` if you want Google sign-in. `PORT` is provided automatically.
4. **Settings** → **Networking** → **Generate Domain** to get a public URL.

**CLI (alternative):**
```bash
npm i -g @railway/cli
railway login
railway init
railway up
railway domain        # generate a public URL
```

---

## Enabling Google Sign-In (free, ~5 minutes)

Google sign-in is real OAuth and needs a Client ID you create:

1. Go to <https://console.cloud.google.com> and create (or pick) a project.
2. **APIs & Services → OAuth consent screen** → choose **External** → fill in the
   app name + your support email → Save. (Leaving it in "Testing" is fine; add your
   own Google account under **Test users** if it stays in testing.)
3. **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
   - **Application type:** Web application
   - **Authorized JavaScript origins** — add every origin the page is served from:
     - `https://<your-app>.onrender.com` (or your Railway domain)
     - `http://localhost:3000` (and `http://localhost:3100` if you use it)
   - No "Authorized redirect URI" is needed — the button uses the ID-token flow,
     which only checks JavaScript origins.
4. Copy the **Client ID** (looks like `1234567890-abc...apps.googleusercontent.com`).
5. Set it as `GOOGLE_CLIENT_ID` on your host (and locally — see below). Redeploy.

The page fetches it from `/api/config` at load, so no rebuild is required — just set
the env var and restart the service.

> Google Sign-In requires **HTTPS** in production. Render/Railway give you HTTPS
> automatically, so it just works once the origin is authorized.

---

## Running locally

```powershell
# from the omegle-clone-v3 folder
npm install                       # first time only (node_modules already present here)
$env:GOOGLE_CLIENT_ID = "your-id-here.apps.googleusercontent.com"   # optional
npm start                         # -> http://localhost:3000
```

(macOS/Linux: `GOOGLE_CLIENT_ID=... npm start`.)

Without `GOOGLE_CLIENT_ID`, open `http://localhost:3000`, and use **Continue with
email** or **Stay anonymous** — both work with no setup.

---

## Smoke test after deploy

1. Open the URL in **two** browser windows (use one normal + one private window so
   they get different sockets).
2. Sign in on both, click **Find a stranger** in both — they should match.
3. In the chat header click **Play** → **Quoridor** → accept on the other side.
   Move pawns and drop walls; both boards should stay in sync.
4. The **Specter** mascot should float and blink on the auth screen and in the header.
