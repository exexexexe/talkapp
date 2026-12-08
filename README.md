# TalkApp — lightweight self-hosted Discord alternative

Voice and text chat for a group of friends, on a server you run yourself, in an app
that stays out of the way on old PCs.

**Download:** the Windows installer is on the [Releases](../../releases/latest) page
(about 1.2 MB). Signing up needs an invite code from someone already on your server.

Two pieces:
- **`server/`** — Node.js backend. Accounts, servers/channels, text history,
  and WebRTC signaling relay. This is the one thing that has to run
  somewhere everyone in the group can reach.
- **`client/`** — desktop app: `web/` is the whole UI (plain HTML/JS/CSS),
  `src-tauri/` a ~100-line Rust shell around Windows' built-in WebView2.
  Voice is WebRTC audio, mesh — fine for small groups.

## Built for old PCs

The point is that TalkApp is never a bother on a potato PC:

- **Tauri, not Electron**: no bundled Chromium. Installer 1.2 MB (Electron build: 78 MB).
- **GPU drawing off by default**: WebView2's GPU process alone was ~100 MB; without it the
  whole app sits at ~106 MB private memory idle (Electron build: ~203 MB), and scrolling
  still takes ~3 ms a frame. Settings > App > Hardware acceleration turns it back on.
- **Minimised = low memory**: WebView2 is told to trim itself while the window is minimised,
  so sitting in a call during a game costs less (measured: 353 → 264 MB working set).
  Chat and voice keep running.
- Plain JS, no framework; at most 300 messages kept in the page; images lazy-loaded and
  decoded off the main thread; the only animation is compositor-only (no repaints).
- Server: five dependencies, ~50 MB RAM on a Raspberry Pi. Voice goes PC to PC when it can.

Measured 2026-12-08 on a Windows 10 PC (logged in, one server, 10 messages, idle).

## Features

- **Servers** with text and voice channels, invite codes, a member list with online status
- **DMs** between people who share a server: text, images and 1-on-1 calls,
  unread counts that survive restarts, a ringing Join call button
- **Images**: attach, paste or drag in (up to 10 per message). The client shrinks
  photos to 2048 px WebP and strips EXIF (so no GPS leaks); GIFs stay animated (8 MB max).
  Click to enlarge.
- **Profiles**: avatar, display name, profile colour, status (online/away/do not
  disturb), custom status, about me; click any name for the profile card
- **App settings** (per PC): app colour, cozy/compact layout, text size, notifications
  (all / DMs + calls + @mentions / off), desktop notifications + taskbar flash
- Typing indicators, clickable links (open in your browser), @mention highlight

Uploaded images live in `DATA_DIR/uploads/` and are served at `/uploads/<random>`
without login: the 128-bit random name is the only protection, like most chat apps' CDNs.

## 1. Hosting the server (the reference setup: a Raspberry Pi)

Public address: **https://talk.tail873771.ts.net** (pre-filled in the app).

It runs on the home Pi (`~/homelab/apps/talkapp`) and is published with
**Tailscale Funnel**: a stable public HTTPS address with a real certificate,
no domain, no router port forward, no VPS. Friends need nothing but the app.

- `ts` - its own Tailscale node "talk" (Funnel only, separate from the homelab VPN)
- `app` - this Node server
- `turn` - coturn relay for voice when two PCs can't reach each other directly
  (strict NAT / mobile). Reached as `turns:talk.tail873771.ts.net:10000`
  (Funnel terminates TLS and passes plain TCP to coturn). Locked down to relay
  only between its own allocations.

Deploy changes from this PC: `bash deploy.sh` (copies code + compose, never
touches `.env`, `data/` or `ts-state/` on the Pi). Secrets live in the Pi's
`.env`: `JWT_SECRET`, `SIGNUP_KEY`, `TURN_SECRET`, `TURN_URLS`.
Signing up takes a server invite code (shown under the server name, click to copy),
which also joins that server. `SIGNUP_KEY` still works in place of a code for the admin.
Get the signup key: `ssh pi grep SIGNUP_KEY homelab/apps/talkapp/.env`.

Local dev: `cd server && npm install && SIGNUP_KEY=x npm start`, then use
`http://localhost:8787` as the server address.

## 2. Run the client (dev mode, to test)

Needs Rust (`rustup`) and Node. WebView2 ships with Windows 10/11.

```bash
cd client
npm install
npm start          # tauri dev
```

On the login screen, click "change" to point it at your server (e.g.
`https://talk.yourdomain.com`, or `http://localhost:8787` while testing
locally). The first account on a fresh server types the server's `SIGNUP_KEY`
into the invite code box, then creates a server with the + button; from then on
everyone else signs up with that server's invite code.

## 3. Build the Windows installer

```bash
cd client
npm run dist       # tauri build
```

This drops a ~1.2 MB NSIS installer in `client/src-tauri/target/release/bundle/nsis/`.
That's the file you hand to people. If a PC somehow lacks WebView2, the installer
fetches it. `npm run icon` regenerates the icons from `client/icon.svg`.

Debugging the UI: start the exe with
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333` and open
`http://localhost:9333` in Chrome/Edge.

## Voice between two homes: how it connects

Voice is WebRTC peer-to-peer; the server only passes connection info. Each
client first tries a direct path (STUN). If that fails, both go through the
TURN relay on the Pi. The voice list shows a dot per person: green = direct,
orange = through the relay, grey = connecting, red = failed.

Tested 2026-12-07 with two real clients over the public address: direct and
relay-only both connected with audio flowing (relay RTT ~160 ms).

## What's genuinely missing vs. Discord

- No video calls, screen share, non-image files
- No roles/permissions, no moderation tools
- No message editing/deleting/reactions/replies, no search, history shows the last 100
- Voice is mesh (fine for small groups; a real SFU is needed to scale past
  ~6-8 people per voice channel)
- Data storage is a flat JSON file (`server/data.json`) — fine for personal
  use, would want a real database for anything bigger

All straightforward to add on top of this — it's a working skeleton, not a
toy. Pull requests welcome.

## License

MIT, see [LICENSE](LICENSE).
