// index.js — the whole backend.
// REST: register/login, profiles, create/join servers, create channels, DMs,
//       fetch history, image uploads, ICE config.
// WebSocket: live text messages, presence, typing + WebRTC signaling relay (SDP/ICE) for voice.
//
// Run: npm install && npm start
// Env: PORT, JWT_SECRET, SIGNUP_KEY (required to register when set),
//      TURN_SECRET + TURN_URLS (comma-separated) for the TURN relay fallback, DATA_DIR.
const express = require('express');
const cors = require('cors');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { state, save, nextId, DATA_DIR } = require('./db');

const PORT = process.env.PORT || 8787;
const SECRET = process.env.JWT_SECRET || 'change-this-secret-before-you-expose-this-to-the-internet';
const SIGNUP_KEY = process.env.SIGNUP_KEY || '';
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_URLS = (process.env.TURN_URLS || '').split(',').map(s => s.trim()).filter(Boolean);

// Images people send. Names are 128 random bits, so a link can't be guessed;
// the client already shrank the picture and stripped its EXIF/GPS before upload.
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const UPLOAD_NAME = /^[0-9a-f]{32}\.(png|jpg|webp|gif)$/;
const MAX_UPLOAD = 8 * 1024 * 1024;
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const STATUSES = ['online', 'away', 'dnd'];

const app = express();
app.set('trust proxy', true); // behind Tailscale Funnel / Caddy: real client IP is in X-Forwarded-For
app.use(cors());
app.use(express.json());

function authMiddleware(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'missing token' });
  try {
    req.user = jwt.verify(token, SECRET);
    next();
  } catch {
    return res.status(401).json({ error: 'invalid token' });
  }
}

// Small sliding-window limiter: true once `key` went past `max` hits in `windowMs`.
const attempts = new Map(); // key -> [timestamps]
function rateLimited(key, max = 10, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter(t => now - t < windowMs);
  list.push(now);
  attempts.set(key, list);
  return list.length > max;
}

// live socket registry: userId -> ws
const sockets = new Map();
// voice presence: channelId -> Set of userId
const voiceRooms = new Map();

function findUser(id) {
  return state.users.find(u => u.id === id);
}

// What other people get to see about a user (never the password hash).
function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName || u.username,
    avatar: u.avatar || null,
    accent: u.accent || null,
    bio: u.bio || '',
    statusText: u.statusText || '',
    status: sockets.has(u.id) ? (u.status || 'online') : 'offline'
  };
}

function isMember(serverId, userId) {
  const server = state.servers.find(s => s.id === serverId);
  return !!server && server.memberIds.includes(userId);
}
// Who may read/write a channel: the server's members, or the two people in a DM.
function channelAudience(channelId) {
  const channel = state.channels.find(c => c.id === channelId);
  if (!channel) return [];
  if (channel.type === 'dm') return channel.memberIds;
  const server = state.servers.find(s => s.id === channel.serverId);
  return server ? server.memberIds : [];
}
function canUseChannel(channelId, userId) {
  return channelAudience(channelId).includes(userId);
}
function shareServer(a, b) {
  return state.servers.some(s => s.memberIds.includes(a) && s.memberIds.includes(b));
}
// Everyone who can see this user somewhere: shared servers and DMs (includes the user).
function peersOf(userId) {
  const ids = new Set([userId]);
  for (const s of state.servers) if (s.memberIds.includes(userId)) s.memberIds.forEach(id => ids.add(id));
  for (const c of state.channels) if (c.type === 'dm' && c.memberIds.includes(userId)) c.memberIds.forEach(id => ids.add(id));
  return ids;
}
function ownsUpload(file, userId) {
  return typeof file === 'string' && UPLOAD_NAME.test(file) && state.uploads[file]?.userId === userId;
}

function dmView(channel, userId) {
  const otherId = channel.memberIds.find(id => id !== userId) ?? userId;
  const other = findUser(otherId);
  const lastRead = state.reads[userId]?.[channel.id] || 0;
  const unread = state.messages.filter(m => m.channelId === channel.id && m.userId !== userId && m.id > lastRead).length;
  return { id: channel.id, type: 'dm', memberIds: channel.memberIds, lastTs: channel.lastTs || 0, userId: otherId, user: other ? publicUser(other) : null, unread };
}

app.get('/api/health', (req, res) => res.json({ ok: true }));

// ---------- auth ----------
app.post('/api/register', (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'too many tries, wait a few minutes' });
  const { username, password, signupKey, inviteCode } = req.body || {};
  // A server's invite code is enough to sign up (and joins you to it), so friends need
  // one code, not two. The signup key still works for whoever runs the server.
  // On a fresh server (no invites yet) the signup key goes in the invite code box.
  const code = inviteCode ? String(inviteCode).trim() : '';
  const hasKey = !!SIGNUP_KEY && (signupKey === SIGNUP_KEY || code === SIGNUP_KEY);
  const invited = code && !hasKey ? state.servers.find(s => s.inviteCode === code) : null;
  if (code && !hasKey && !invited) return res.status(403).json({ error: 'invite code not found' });
  if (SIGNUP_KEY && !invited && !hasKey) {
    return res.status(403).json({ error: 'an invite code is needed to sign up (ask a friend for one)' });
  }
  if (!username || !password || username.length < 2 || password.length < 4) {
    return res.status(400).json({ error: 'username (2+) and password (4+) required' });
  }
  if (username.length > 32) return res.status(400).json({ error: 'username too long (32 max)' });
  if (state.users.find(u => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ error: 'username taken' });
  }
  const user = { id: nextId(state.users), username, passHash: bcrypt.hashSync(password, 10) };
  state.users.push(user);
  if (invited) {
    invited.memberIds.push(user.id);
    sendToUsers(invited.memberIds, { type: 'user', user: publicUser(user), joinedServerId: invited.id });
  }
  save();
  const token = jwt.sign({ id: user.id, username: user.username }, SECRET, { expiresIn: '30d' });
  res.json({ token, user: publicUser(user) });
});

app.post('/api/login', (req, res) => {
  if (rateLimited(req.ip)) return res.status(429).json({ error: 'too many tries, wait a few minutes' });
  const { username, password } = req.body || {};
  const user = state.users.find(u => u.username.toLowerCase() === (username || '').toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.passHash)) {
    return res.status(401).json({ error: 'bad credentials' });
  }
  const token = jwt.sign({ id: user.id, username: user.username }, SECRET, { expiresIn: '30d' });
  res.json({ token, user: publicUser(user) });
});

app.get('/api/me', authMiddleware, (req, res) => {
  const user = findUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'account no longer exists' });
  res.json(publicUser(user));
});

// ---------- profiles ----------
app.patch('/api/me', authMiddleware, (req, res) => {
  const user = findUser(req.user.id);
  if (!user) return res.status(401).json({ error: 'account no longer exists' });
  const b = req.body || {};
  if (b.avatar !== undefined && b.avatar !== null && !ownsUpload(b.avatar, user.id)) {
    return res.status(400).json({ error: 'unknown avatar image' });
  }
  if (b.accent !== undefined && b.accent !== null && !HEX_COLOR.test(b.accent)) {
    return res.status(400).json({ error: 'colour must look like #5865f2' });
  }
  // undefined drops the field from data.json, so "back to default" leaves nothing behind
  if (b.displayName !== undefined) user.displayName = String(b.displayName || '').trim().slice(0, 32) || undefined;
  if (b.bio !== undefined) user.bio = String(b.bio || '').slice(0, 190) || undefined;
  if (b.statusText !== undefined) user.statusText = String(b.statusText || '').trim().slice(0, 60) || undefined;
  if (STATUSES.includes(b.status)) user.status = b.status === 'online' ? undefined : b.status;
  if (b.accent !== undefined) user.accent = b.accent || undefined;
  if (b.avatar !== undefined) user.avatar = b.avatar || undefined;
  save();
  const pub = publicUser(user);
  sendToUsers(peersOf(user.id), { type: 'user', user: pub });
  res.json(pub);
});

app.get('/api/users/:id', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const user = findUser(id);
  if (!user || !peersOf(req.user.id).has(id)) return res.status(404).json({ error: 'no such user' });
  res.json(publicUser(user));
});

// ---------- image uploads ----------
// The body is the raw image. The type comes from the file's own bytes, never from the client.
function sniffImage(buf) {
  if (buf.length < 12) return null;
  if (buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  return null;
}
const clampDim = v => Math.max(0, Math.min(20000, Math.round(Number(v) || 0)));

app.post('/api/uploads', authMiddleware, express.raw({ type: () => true, limit: MAX_UPLOAD }), (req, res) => {
  if (rateLimited(`upload:${req.user.id}`, 40)) return res.status(429).json({ error: 'too many uploads, wait a few minutes' });
  const ext = Buffer.isBuffer(req.body) ? sniffImage(req.body) : null;
  if (!ext) return res.status(415).json({ error: 'only png, jpg, webp or gif images' });
  const file = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, file), req.body);
  const meta = { userId: req.user.id, w: clampDim(req.query.w), h: clampDim(req.query.h), size: req.body.length, ts: Date.now() };
  state.uploads[file] = meta;
  save();
  res.json({ file, w: meta.w, h: meta.h });
});

app.use('/uploads', express.static(UPLOAD_DIR, {
  index: false,
  dotfiles: 'deny',
  immutable: true,
  maxAge: '365d',
  setHeaders: res => res.set('X-Content-Type-Options', 'nosniff')
}));

// ---------- ICE servers for voice ----------
// STUN finds a direct path between two PCs. TURN is the relay used when no direct
// path exists (strict NAT, some mobile networks). Credentials are short-lived
// HMAC ones (coturn's use-auth-secret), so nothing permanent sits in the client.
app.get('/api/ice', authMiddleware, (req, res) => {
  const iceServers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];
  if (TURN_SECRET && TURN_URLS.length) {
    const username = `${Math.floor(Date.now() / 1000) + 12 * 3600}:${req.user.id}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: TURN_URLS, username, credential });
  }
  res.json({ iceServers });
});

// ---------- servers (a "server" here = a Discord-style guild) ----------
app.get('/api/servers', authMiddleware, (req, res) => {
  const mine = state.servers.filter(s => s.memberIds.includes(req.user.id));
  res.json(mine);
});

app.post('/api/servers', authMiddleware, (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  const server = { id: nextId(state.servers), name, ownerId: req.user.id, memberIds: [req.user.id], inviteCode: crypto.randomBytes(4).toString('hex') };
  state.servers.push(server);
  const general = { id: nextId(state.channels), serverId: server.id, name: 'general', type: 'text' };
  const voice = { id: nextId(state.channels) + 1, serverId: server.id, name: 'general-voice', type: 'voice' };
  state.channels.push(general, voice);
  save();
  res.json(server);
});

app.post('/api/servers/join', authMiddleware, (req, res) => {
  const { inviteCode } = req.body || {};
  const server = state.servers.find(s => s.inviteCode === inviteCode);
  if (!server) return res.status(404).json({ error: 'invalid invite code' });
  if (!server.memberIds.includes(req.user.id)) {
    server.memberIds.push(req.user.id);
    const user = findUser(req.user.id);
    if (user) sendToUsers(server.memberIds, { type: 'user', user: publicUser(user), joinedServerId: server.id });
  }
  save();
  res.json(server);
});

app.get('/api/servers/:id/channels', authMiddleware, (req, res) => {
  const serverId = Number(req.params.id);
  if (!isMember(serverId, req.user.id)) return res.status(403).json({ error: 'not a member' });
  res.json(state.channels.filter(c => c.serverId === serverId));
});

app.get('/api/servers/:id/members', authMiddleware, (req, res) => {
  const serverId = Number(req.params.id);
  if (!isMember(serverId, req.user.id)) return res.status(403).json({ error: 'not a member' });
  const server = state.servers.find(s => s.id === serverId);
  res.json(server.memberIds.map(findUser).filter(Boolean).map(publicUser));
});

app.post('/api/servers/:id/channels', authMiddleware, (req, res) => {
  const serverId = Number(req.params.id);
  if (!isMember(serverId, req.user.id)) return res.status(403).json({ error: 'not a member' });
  const { name, type } = req.body || {};
  if (!name || !['text', 'voice'].includes(type)) return res.status(400).json({ error: 'name + type (text|voice) required' });
  const channel = { id: nextId(state.channels), serverId, name, type };
  state.channels.push(channel);
  save();
  res.json(channel);
});

app.get('/api/channels/:id/messages', authMiddleware, (req, res) => {
  const channelId = Number(req.params.id);
  if (!canUseChannel(channelId, req.user.id)) return res.status(403).json({ error: 'not a member' });
  const msgs = state.messages.filter(m => m.channelId === channelId).slice(-100);
  res.json(msgs);
});

// ---------- direct messages ----------
// A DM is a channel with exactly two members and no server. It carries text,
// images and calls (voice-join works on it like on a voice channel).
app.get('/api/dms', authMiddleware, (req, res) => {
  const mine = state.channels.filter(c => c.type === 'dm' && c.memberIds.includes(req.user.id));
  res.json(mine.map(c => dmView(c, req.user.id)).sort((a, b) => b.lastTs - a.lastTs));
});

app.post('/api/dms', authMiddleware, (req, res) => {
  const me = req.user.id;
  const other = Number((req.body || {}).userId);
  if (!findUser(other) || other === me) return res.status(404).json({ error: 'no such user' });
  let channel = state.channels.find(c => c.type === 'dm' && c.memberIds.includes(me) && c.memberIds.includes(other));
  if (!channel) {
    // only people who share a server can start a DM, so strangers can't spam you
    if (!shareServer(me, other)) return res.status(403).json({ error: 'you can only message people you share a server with' });
    channel = { id: nextId(state.channels), serverId: null, name: '', type: 'dm', memberIds: [me, other], lastTs: Date.now() };
    state.channels.push(channel);
    save();
    send(sockets.get(other), { type: 'dm', dm: dmView(channel, other) });
  }
  res.json(dmView(channel, me));
});

// JSON errors instead of Express's HTML page (e.g. an image over the size limit).
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'file too big (8 MB max)' });
  console.error(err);
  res.status(err.status || 500).json({ error: 'server error' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function sendToUsers(userIds, obj) {
  for (const uid of userIds) send(sockets.get(uid), obj);
}

function sendToChannel(channelId, obj) {
  sendToUsers(channelAudience(channelId), obj);
}

function presenceMsg(channelId) {
  const ids = [...(voiceRooms.get(channelId) || [])];
  const users = ids.map(id => ({ id, username: findUser(id)?.username || '?' }));
  return { type: 'voice-presence', channelId, userIds: ids, users };
}

// Everyone on the server sees who's in a voice channel, not only the people in it.
function broadcastVoicePresence(channelId) {
  sendToChannel(channelId, presenceMsg(channelId));
}

function leaveAllVoice(userId) {
  for (const [channelId, set] of voiceRooms) {
    if (set.delete(userId)) broadcastVoicePresence(channelId);
  }
}

// Online/offline changes go to everyone who can see this user.
function broadcastUser(userId) {
  const user = findUser(userId);
  if (user) sendToUsers(peersOf(userId), { type: 'user', user: publicUser(user) });
}

wss.on('connection', (ws, req) => {
  let user = null;
  try {
    const url = new URL(req.url, 'http://x');
    const token = url.searchParams.get('token');
    user = jwt.verify(token, SECRET);
  } catch {
    ws.close(4001, 'bad token');
    return;
  }
  // A reconnect replaces the old socket; the old one's close must not remove the new one.
  const old = sockets.get(user.id);
  sockets.set(user.id, ws);
  if (old && old !== ws) old.close(4000, 'replaced');
  else broadcastUser(user.id);

  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  // Tell the newcomer who is already sitting in voice on their servers and DMs.
  for (const [channelId, set] of voiceRooms) {
    if (set.size && canUseChannel(channelId, user.id)) send(ws, presenceMsg(channelId));
  }

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'chat') {
      if (!canUseChannel(msg.channelId, user.id)) return;
      const content = String(msg.content || '').slice(0, 4000);
      const attachments = (Array.isArray(msg.attachments) ? msg.attachments : [])
        .slice(0, 10)
        .map(a => a && a.file)
        .filter(file => ownsUpload(file, user.id))
        .map(file => ({ file, w: state.uploads[file].w, h: state.uploads[file].h }));
      if (!content.trim() && !attachments.length) return;
      const entry = { id: nextId(state.messages), channelId: msg.channelId, userId: user.id, username: user.username, content, ts: Date.now() };
      if (attachments.length) entry.attachments = attachments;
      state.messages.push(entry);
      const channel = state.channels.find(c => c.id === msg.channelId);
      if (channel.type === 'dm') channel.lastTs = entry.ts;
      // sending something means you've read everything before it
      (state.reads[user.id] = state.reads[user.id] || {})[msg.channelId] = entry.id;
      save();
      // only the channel's audience gets it (client filters by current channel)
      sendToChannel(msg.channelId, { type: 'chat', message: entry, serverId: channel.serverId });
    }

    if (msg.type === 'typing') {
      if (!canUseChannel(msg.channelId, user.id)) return;
      sendToUsers(channelAudience(msg.channelId).filter(id => id !== user.id), { type: 'typing', channelId: msg.channelId, userId: user.id });
    }

    // Remembered on the server so unread DMs survive a restart of the app.
    if (msg.type === 'read') {
      if (!canUseChannel(msg.channelId, user.id)) return;
      const reads = state.reads[user.id] = state.reads[user.id] || {};
      const id = Number(msg.messageId) || 0;
      if (id > (reads[msg.channelId] || 0)) { reads[msg.channelId] = id; save(); }
    }

    if (msg.type === 'voice-join') {
      if (!canUseChannel(msg.channelId, user.id)) return;
      if (state.channels.find(c => c.id === msg.channelId).type === 'text') return;
      leaveAllVoice(user.id); // one voice channel at a time
      if (!voiceRooms.has(msg.channelId)) voiceRooms.set(msg.channelId, new Set());
      voiceRooms.get(msg.channelId).add(user.id);
      broadcastVoicePresence(msg.channelId);
    }

    if (msg.type === 'voice-leave') {
      voiceRooms.get(msg.channelId)?.delete(user.id);
      broadcastVoicePresence(msg.channelId);
    }

    // WebRTC signaling relay: forward SDP offers/answers/ICE candidates
    // straight to the target peer. The server never looks inside these.
    if (msg.type === 'signal') {
      send(sockets.get(msg.targetUserId), { type: 'signal', fromUserId: user.id, data: msg.data });
    }
  });

  ws.on('close', () => {
    if (sockets.get(user.id) !== ws) return; // already replaced by a newer connection
    sockets.delete(user.id);
    leaveAllVoice(user.id);
    broadcastUser(user.id);
  });
});

// Keepalive: proxies (Funnel, Caddy) drop idle sockets, and dead clients should
// leave voice instead of hanging around as ghosts.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

server.listen(PORT, () => {
  console.log(`talkapp server listening on :${PORT}`);
  if (!process.env.JWT_SECRET) console.log('WARNING: JWT_SECRET not set, using the built-in default');
  if (!SIGNUP_KEY) console.log('WARNING: SIGNUP_KEY not set, anyone who can reach this server can register');
  console.log(TURN_SECRET && TURN_URLS.length ? `TURN relay: ${TURN_URLS.join(', ')}` : 'TURN relay: off (STUN only)');
});
