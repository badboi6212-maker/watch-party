# 🍿 Watch Party

> **created by sickxon3**

A self-hosted watch party app — watch videos together, perfectly in sync.

Built with **pure Python standard library** (no `pip install` needed) and a
vanilla JS frontend. Works on your local Wi-Fi network and can be deployed to
the internet.

## Features

- 🎬 **Any video source** — YouTube links, direct video URLs (mp4/webm/...), or upload a file
- ⏯️ **Synced playback** — play, pause and seek stay in sync for everyone
- 💬 **Live chat** — real-time messages with timestamps
- 👥 **People / presence** — see who's in the room, who is the host
- 👑 **Host controls** — optionally lock playback controls to the host only
- 😍 **Reactions** — emoji reactions float up for everyone
- 🌐 **Works on LAN and internet** — single small server, no database
- 🔁 **Proxy-friendly** — live SSE updates with automatic polling fallback,
  so it works through tunnels like Cloudflare even when SSE is buffered
- 🔗 **Invite link** — one click copies a link that pre-fills the room code
- 📦 **Zero dependencies** — just Python 3.9+

## Quick start

### Windows

Double-click `start.bat`, or run:

```bat
python server.py
```

### macOS / Linux

```bash
python3 server.py
```

The server prints two addresses:

```
Local:   http://localhost:8000
Network: http://192.168.x.x:8000
```

Open the **Local** address to create a room. Friends on the same Wi-Fi open the
**Network** address, and join using the 6-character room code.

> Windows may show a firewall prompt the first time. Click **Allow** so people
> on your network can connect.

### Custom port

```bash
PORT=9000 python3 server.py          # macOS / Linux
set PORT=9000 && python server.py    # Windows cmd
```

## How to use

1. Enter your name and click **Create New Room**.
2. Share the room code (click it to copy) or the network link with friends.
3. Paste a YouTube link / video URL, or upload a video file.
4. Press play — everyone follows automatically.
5. Chat and send emoji reactions from the sidebar.
6. In the **People** tab, the host can enable **Host-only controls**.

## Friends in another city / country (tunnel)

If your friend is not on your Wi-Fi, expose the app with a free tunnel — no
router configuration, no public IP, no server to rent.

1. Make sure `cloudflared` is installed (it ships in
   `%LOCALAPPDATA%\cloudflared\cloudflared.exe` if you used this project's
   setup; otherwise download it from
   <https://github.com/cloudflare/cloudflared/releases>).
2. Double-click **`share.bat`** (Windows) or run:

   ```bash
   cloudflared tunnel --url http://localhost:8000 --no-autoupdate
   ```

3. A link like `https://something-random.trycloudflare.com` appears in the
   window. Keep the window open.
4. On the app, click **🔗 Invite** in the room header to copy
   `https://something-random.trycloudflare.com/?room=CODE`, and send it to
   your friend on WhatsApp/etc.
5. Your friend opens the link on her phone, enters her name, taps
   **Join Room** — done. The room code is already filled from the link.

Notes:

- The `trycloudflare.com` link is **temporary**: it changes every time you
  restart the tunnel. It works while both `server.py` and the tunnel window
  stay open and your PC is awake.
- The app detects when a proxy buffers SSE and automatically switches to
  polling (~0.3–0.6 s latency), so sync/chat still work.
- On iPhone Safari, if the guest's video does not start by itself, ask her to
  tap the video once; after that it follows the host.
- For a **permanent** URL that works even when your PC is off, deploy the
  app to a server instead (next section).

## Deploy to the internet (free, permanent URL)

### Option A — Render (recommended, free, works when your PC is off)

1. Put this project in a GitHub repository (public or private).
2. Sign up / log in at <https://dashboard.render.com> (signing in with GitHub is
   the easiest).
3. Click **New → Blueprint**, pick the repository, and click **Apply**.
   Render reads `render.yaml` and creates a free Docker web service in Singapore.
4. After a few minutes the app is live at
   `https://watch-party-<something>.onrender.com` (also shown in the Render
   dashboard). Share that link — no tunnel, no PC required.

Good to know about Render's Free plan:

- The service **sleeps after ~15 minutes without traffic**; the next visitor
  wakes it in about a minute. (A free uptime pinger such as
  <https://cron-job.org> hitting `/api/info` every 10 minutes keeps it awake —
  the free plan includes 750 instance hours/month, enough for one always-on
  service.)
- **Rooms, chat and presence are in memory**, so they reset if the service
  sleeps, restarts or redeploys. Everyone just rejoins the room code.
- **Uploaded videos are lost** on sleep/restart (ephemeral disk). YouTube
  links, direct video URLs and chat/sync are unaffected.
- The app automatically uses SSE directly and polling through proxies, so it
  also works behind Cloudflare tunnels if you prefer that route.

### Option B — Docker (any server)

```bash
docker build -t watch-party .
docker run -p 8000:8000 -v watch-party-uploads:/app/uploads watch-party
```

The container listens on `$PORT` (default `8000`), so it also fits other
PaaS providers that inject `PORT` (Railway, Fly.io, a VPS, etc.).

### Option C — Quick tunnel (no server needed)

Run the app locally, then expose it with a tunnel such as Cloudflare Tunnel
or ngrok:

```bash
# example with cloudflared
cloudflared tunnel --url http://localhost:8000
```

Share the generated `https://...` URL. The free quick-tunnel URL is temporary
and only works while your PC and the tunnel stay open.

### Option D — Any VPS

Copy the project to the server and run `python3 server.py` behind a reverse
proxy (nginx / Caddy) with HTTPS. Set `PORT` if your platform requires it.

## Notes & tips

- **Uploads** are saved to the `uploads/` folder on the server.
- **Rooms and chat** live in memory — they reset when the server restarts.
  (Uploaded files stay on disk.)
- **Upload size** is limited to 4 GB per file.
- **Privacy**: there is no login. Anyone with the room code can join a room.
  Use it with people you trust, and don't expose a public instance without
  adding auth in front.
- **HTTPS** is recommended for public deployments (Render, tunnels and reverse
  proxies provide it automatically).

## Files

```
server.py        the whole backend (HTTP + SSE/polling + uploads)
public/
  index.html     page markup
  style.css      dark theme styling
  app.js         client logic (sync, chat, reactions, players)
start.bat        Windows launcher (local / Wi-Fi)
share.bat        Windows launcher + public Cloudflare tunnel
Dockerfile       container image for deployment
render.yaml      Render Blueprint (one-click free deploy)
uploads/         uploaded videos (created automatically)
```
