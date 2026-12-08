// renderer.js — everything the client does, in one file for clarity.
// Talks to the server over plain REST (auth/data/uploads) + one WebSocket
// (live chat, presence, typing + WebRTC signaling relay).

// Pre-filled on the login screen so friends don't have to type it.
const DEFAULT_SERVER = 'https://talk.tail873771.ts.net';

// Used until the server's /api/ice answers (that one adds the TURN relay).
let iceServers = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

let apiBase = '';
let token = null;
let me = null;
let servers = [];
let currentServerId = null;
let inDms = false;           // the DM list is open instead of a server
let channels = [];
let currentChannelId = null;
let ws = null;

const users = new Map();     // userId -> public profile (displayName, avatar, accent, status, ...)
let dms = [];                // [{ id, userId, lastTs, unread, user }]
let members = [];            // userIds of the open server
let currentMessages = [];
const unread = new Map();    // channelId -> unread count
const unreadServers = new Set();
const typing = new Map();    // userId -> timeout, for the open channel
let lastTypingSent = 0;
let pending = [];            // images waiting to be sent: { blob, url, w, h }
let sending = false;

let voiceChannelId = null;
let localStream = null;
let muted = false;
const peers = new Map(); // userId -> RTCPeerConnection
const audioEls = new Map(); // userId -> <audio>
const pendingCandidates = new Map(); // userId -> ICE candidates that arrived before the SDP
const voiceUsers = new Map(); // channelId -> [{ id, username }]

const MAX_UPLOAD = 8 * 1024 * 1024;
const PALETTE = ['#5865f2', '#3ba55d', '#faa61a', '#ed4245', '#eb459e', '#1abc9c', '#e67e22', '#9b59b6'];

// The open channel keeps at most this many messages in the page; older ones are
// dropped from the DOM so a long session doesn't slowly eat RAM on old PCs.
const MAX_RENDERED = 300;

const $ = sel => document.querySelector(sel);

// ---------------- desktop shell (Tauri), with plain-browser fallbacks ----------------
const tauri = window.__TAURI__;
const native = {
  flash() { tauri?.window.getCurrentWindow().requestUserAttention(2).catch(() => {}); }, // 2 = blink the taskbar
  async focus() {
    if (!tauri) return window.focus();
    const w = tauri.window.getCurrentWindow();
    await w.unminimize().catch(() => {});
    await w.show().catch(() => {});
    await w.setFocus().catch(() => {});
  },
  // Windows toasts. Clicking one only brings the app forward on Tauri (toasts can't call back).
  async notify(title, body, onClick) {
    if (tauri) {
      const n = tauri.notification;
      if (!(await n.isPermissionGranted()) && (await n.requestPermission()) !== 'granted') return;
      n.sendNotification({ title, body });
    } else if ('Notification' in window) {
      const note = new Notification(title, { body });
      note.onclick = onClick;
    }
  },
  openUrl(url) { tauri ? tauri.opener.openUrl(url) : window.open(url, '_blank'); }
};

// Links in chat and bios open in the real browser, never inside the app window.
document.addEventListener('click', e => {
  const a = e.target.closest('a[href]');
  if (!a) return;
  e.preventDefault();
  if (/^https?:\/\//i.test(a.href)) native.openUrl(a.href);
});

// ---------------- persistence of last-used connection ----------------
function saveSession() {
  localStorage.setItem('talkapp_session', JSON.stringify({ apiBase, token, me }));
}
function loadSession() {
  try {
    const s = JSON.parse(localStorage.getItem('talkapp_session') || 'null');
    if (s) { apiBase = s.apiBase; token = s.token; me = s.me || null; }
  } catch {}
}

// ---------------- app settings (this PC only) ----------------
const settings = { accent: '#5865f2', density: 'cozy', font: 14, notify: 'mentions' };
try { Object.assign(settings, JSON.parse(localStorage.getItem('talkapp_settings') || '{}')); } catch {}

function applySettings() {
  document.documentElement.style.setProperty('--accent', settings.accent);
  document.documentElement.style.setProperty('--font', settings.font + 'px');
  document.body.classList.toggle('compact', settings.density === 'compact');
}
function saveSettings() {
  localStorage.setItem('talkapp_settings', JSON.stringify(settings));
  applySettings();
}
applySettings();

// ---------------- REST helper ----------------
async function api(path, opts = {}) {
  const res = await fetch(apiBase + path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(opts.headers || {})
    }
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed (${res.status})`);
  return data;
}

async function uploadBlob(blob, w, h) {
  const res = await fetch(`${apiBase}/api/uploads?w=${w}&h=${h}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': blob.type || 'application/octet-stream' },
    body: blob
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `upload failed (${res.status})`);
  return data;
}

// ---------------- users, avatars ----------------
function rememberUser(u) { if (u && u.id != null) users.set(u.id, u); }
function userOf(id, fallbackName) {
  return users.get(id) || { id, username: fallbackName || '?', displayName: fallbackName || '?', status: 'offline' };
}
function nameOf(u) { return u.displayName || u.username; }
function colorOf(u) { return u.accent || PALETTE[Math.abs(Number(u.id) || 0) % PALETTE.length]; }
function uploadUrl(file) { return `${apiBase}/uploads/${encodeURIComponent(file)}`; }
function statusLabel(s) { return { online: 'Online', away: 'Away', dnd: 'Do not disturb' }[s] || 'Offline'; }

function avatarHtml(u, size = 32, withStatus = false) {
  const inner = u.avatar
    ? `<img src="${escapeHtml(uploadUrl(u.avatar))}" alt="" />`
    : `<span style="background:${escapeHtml(colorOf(u))};font-size:${Math.round(size * 0.45)}px">${escapeHtml(nameOf(u).slice(0, 1).toUpperCase())}</span>`;
  const st = withStatus ? `<i class="status ${escapeHtml(u.status || 'offline')}" title="${statusLabel(u.status)}"></i>` : '';
  return `<div class="avatar" style="width:${size}px;height:${size}px">${inner}${st}</div>`;
}

// ---------------- auth screen ----------------
// One form, two modes. Signing up takes a friend's server invite code, which also joins that server.
let registering = false;

function setAuthMode(reg) {
  registering = reg;
  $('#invite').classList.toggle('hidden', !reg);
  $('#login-sub').textContent = reg ? 'Pick a name and password' : 'Welcome back';
  $('#btn-auth').textContent = reg ? 'Create account' : 'Log in';
  $('#switch-text').textContent = reg ? 'Have an account?' : 'New here?';
  $('#btn-switch').textContent = reg ? 'Log in' : 'Create an account';
  $('#password').autocomplete = reg ? 'new-password' : 'current-password';
  $('#login-error').textContent = '';
}
$('#btn-switch').onclick = () => setAuthMode(!registering);
$('#btn-change-server').onclick = () => {
  $('#server-url').classList.toggle('hidden');
  $('#server-url').focus();
};
$('#server-url').oninput = e => { $('#server-label').textContent = e.target.value.replace(/^https?:\/\//, ''); };
$('#btn-auth').onclick = doAuth;
['#username', '#password', '#invite'].forEach(sel =>
  $(sel).addEventListener('keydown', e => { if (e.key === 'Enter') doAuth(); }));

async function doAuth() {
  const url = $('#server-url').value.trim().replace(/\/$/, '');
  const username = $('#username').value.trim();
  const password = $('#password').value;
  // people paste the whole "invite code: d24f0082 (click to copy)" line; codes are 8 hex characters
  const rawInvite = $('#invite').value.trim();
  const inviteCode = (rawInvite.match(/\b[0-9a-f]{8}\b/i) || [rawInvite])[0];
  $('#login-error').textContent = '';
  if (!url || !username || !password) {
    $('#login-error').textContent = 'enter a username and password';
    return;
  }
  if (registering && !inviteCode) {
    $('#login-error').textContent = 'enter the invite code a friend gave you';
    return;
  }
  apiBase = url;
  try {
    const path = registering ? '/api/register' : '/api/login';
    const data = await api(path, { method: 'POST', body: JSON.stringify({ username, password, inviteCode }) });
    token = data.token;
    me = data.user;
    saveSession();
    enterApp();
  } catch (e) {
    $('#login-error').textContent = e.message === 'Failed to fetch' ? "can't reach the server" : e.message;
  }
}

$('#btn-logout').onclick = () => {
  leaveVoice();
  token = null;
  saveSession();
  if (ws) ws.close();
  location.reload();
};

// ---------------- entering the app ----------------
async function enterApp() {
  $('#login-screen').classList.add('hidden');
  $('#app-screen').classList.remove('hidden');
  rememberUser(me);
  renderMe();
  api('/api/ice').then(d => { iceServers = d.iceServers; }).catch(() => {});
  connectSocket();
  // A failing DM list (e.g. an older server without DMs) must not keep the servers from opening.
  await Promise.allSettled([refreshServers(), refreshDms()]);
  if (servers.length) selectServer(servers[0].id);
  else openDms();
}

function connectSocket() {
  const wsUrl = apiBase.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(token);
  ws = new WebSocket(wsUrl);
  ws.onopen = () => {
    setComposerError('');
    // The server forgets our voice seat when the socket drops; take it back.
    if (voiceChannelId) ws.send(JSON.stringify({ type: 'voice-join', channelId: voiceChannelId }));
  };
  ws.onmessage = ev => handleSocketMessage(JSON.parse(ev.data));
  ws.onclose = ev => {
    if (ev.code === 4000) return; // replaced by a newer connection of ours
    setTimeout(() => { if (token) connectSocket(); }, 2000);
  };
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function handleSocketMessage(msg) {
  if (msg.type === 'chat') onChat(msg.message, msg.serverId);
  if (msg.type === 'voice-presence') {
    const dm = dms.find(d => d.id === msg.channelId);
    const othersBefore = (voiceUsers.get(msg.channelId) || []).some(u => u.id !== me.id);
    voiceUsers.set(msg.channelId, msg.users || msg.userIds.map(id => ({ id, username: '?' })));
    renderVoiceMembers(msg.channelId);
    if (msg.channelId === voiceChannelId) reconcilePeers(msg.userIds);
    if (dm) {
      const caller = msg.userIds.find(id => id !== me.id);
      if (!othersBefore && caller != null && voiceChannelId !== dm.id) ringNotify(dm, caller);
      renderDmList();
      if (dm.id === currentChannelId) renderHeader();
    }
  }
  if (msg.type === 'signal') {
    handleSignal(msg.fromUserId, msg.data);
  }
  if (msg.type === 'user') onUser(msg.user, msg.joinedServerId);
  if (msg.type === 'dm') { upsertDm(msg.dm); renderDmList(); }
  if (msg.type === 'typing') onTyping(msg.channelId, msg.userId);
}

function onUser(u, joinedServerId) {
  const old = users.get(u.id);
  rememberUser(u);
  if (me && u.id === me.id) { me = { ...me, ...u }; saveSession(); renderMe(); }
  if (joinedServerId === currentServerId && !inDms && !members.includes(u.id)) members.push(u.id);
  renderMembers();
  renderDmList();
  renderHeader();
  // Names and avatars in the open chat only need redrawing when they changed.
  const looks = x => x && [x.displayName, x.avatar, x.accent].join('|');
  if (looks(old) !== looks(u) && currentMessages.some(m => m.userId === u.id)) renderAllMessages(true);
}

// ---------------- servers ----------------
async function refreshServers() {
  servers = await api('/api/servers');
  renderRail();
}

function renderRail() {
  $('#dm-home').classList.toggle('active', inDms);
  const dmUnread = dms.reduce((n, d) => n + (unread.get(d.id) || 0), 0);
  $('#dm-home').innerHTML = '@' + (dmUnread ? `<span class="badge">${dmUnread > 99 ? '99+' : dmUnread}</span>` : '');
  const list = $('#server-list');
  list.innerHTML = '';
  servers.forEach(s => {
    const el = document.createElement('div');
    const active = !inDms && s.id === currentServerId;
    el.className = 'server-icon' + (active ? ' active' : '') + (!active && unreadServers.has(s.id) ? ' unread' : '');
    el.textContent = s.name.slice(0, 2).toUpperCase();
    el.title = s.name;
    el.onclick = () => selectServer(s.id);
    list.appendChild(el);
  });
}

async function selectServer(id) {
  inDms = false;
  currentServerId = id;
  unreadServers.delete(id);
  const server = servers.find(s => s.id === id);
  $('#server-name').textContent = server ? server.name : '—';
  $('#invite-hint').textContent = server ? `invite code: ${server.inviteCode} (click to copy)` : '';
  $('#invite-hint').onclick = () => {
    if (!server) return;
    navigator.clipboard.writeText(server.inviteCode).then(() => {
      $('#invite-hint').textContent = `invite code: ${server.inviteCode} (copied)`;
    }).catch(() => {});
  };
  $('#member-col').classList.remove('hidden');
  renderRail();
  const [chs, mems] = await Promise.all([api(`/api/servers/${id}/channels`), api(`/api/servers/${id}/members`).catch(() => [])]);
  if (currentServerId !== id || inDms) return; // clicked elsewhere meanwhile
  channels = chs;
  mems.forEach(rememberUser);
  members = mems.map(u => u.id);
  renderChannels();
  renderMembers();
  const firstText = channels.find(c => c.type === 'text');
  if (firstText) openChannel(firstText.id);
}

function renderChannels() {
  if (inDms) return;
  const list = $('#channel-list');
  list.innerHTML = '';
  channels.forEach(c => {
    const el = document.createElement('div');
    el.className = 'channel-item' + (c.id === currentChannelId || c.id === voiceChannelId ? ' active' : '') + (unread.get(c.id) ? ' unread' : '');
    el.innerHTML = (c.type === 'text' ? '# ' : '🔊 ') + escapeHtml(c.name);
    el.onclick = () => c.type === 'text' ? openChannel(c.id) : toggleVoiceChannel(c.id);
    list.appendChild(el);
    if (c.type === 'voice') {
      const box = document.createElement('div');
      box.className = 'voice-members';
      box.id = `voice-members-${c.id}`;
      list.appendChild(box);
      renderVoiceMembers(c.id);
    }
  });
}

// Names under the voice channel; for the channel we're in, a dot shows whether
// audio to that person is connecting, direct, or going through the relay.
function renderVoiceMembers(channelId) {
  if (dms.some(d => d.id === channelId)) {
    if (channelId === currentChannelId) renderHeader();
    return;
  }
  const el = $(`#voice-members-${channelId}`);
  if (!el) return;
  el.innerHTML = '';
  (voiceUsers.get(channelId) || []).forEach(v => {
    const u = userOf(v.id, v.username);
    const row = document.createElement('div');
    row.className = 'voice-user';
    let dot = '';
    if (channelId === voiceChannelId && me && u.id !== me.id) {
      const st = peerStatus(u.id);
      dot = `<span class="dot ${st.cls}" title="${st.label}"></span>`;
    }
    row.innerHTML = avatarHtml(u, 18) + escapeHtml(nameOf(u)) + dot;
    row.onclick = () => showProfile(u.id);
    el.appendChild(row);
  });
}

function peerStatus(uid) {
  const pc = peers.get(uid);
  if (!pc) return { cls: 'wait', label: 'connecting' };
  const s = pc.connectionState;
  if (s === 'connected') return pc._relayed ? { cls: 'relay', label: 'connected via relay' } : { cls: 'ok', label: 'connected direct' };
  if (s === 'failed' || s === 'disconnected') return { cls: 'bad', label: s };
  return { cls: 'wait', label: 'connecting' };
}

// Right-hand list of the open server's members, online first.
function renderMembers() {
  const col = $('#member-col');
  if (inDms) return;
  const list = members.map(id => userOf(id)).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const online = list.filter(u => u.status !== 'offline');
  const offline = list.filter(u => u.status === 'offline');
  col.innerHTML = '';
  for (const [title, group] of [[`Online — ${online.length}`, online], [`Offline — ${offline.length}`, offline]]) {
    if (!group.length) continue;
    const h = document.createElement('div');
    h.className = 'member-head';
    h.textContent = title;
    col.appendChild(h);
    group.forEach(u => {
      const row = document.createElement('div');
      row.className = 'member' + (u.status === 'offline' ? ' offline' : '');
      row.innerHTML = avatarHtml(u, 30, true) +
        `<div class="member-text"><div class="member-name" style="${u.accent ? `color:${escapeHtml(u.accent)}` : ''}">${escapeHtml(nameOf(u))}</div>` +
        (u.statusText ? `<div class="member-status">${escapeHtml(u.statusText)}</div>` : '') + '</div>';
      row.onclick = () => showProfile(u.id);
      col.appendChild(row);
    });
  }
}

// ---------------- direct messages ----------------
async function refreshDms() {
  try { dms = await api('/api/dms'); } catch { return; }
  dms.forEach(d => {
    rememberUser(d.user);
    if (d.unread && d.id !== currentChannelId) unread.set(d.id, d.unread);
  });
  renderDmList();
  renderRail();
}

function upsertDm(d) {
  rememberUser(d.user);
  const i = dms.findIndex(x => x.id === d.id);
  if (i >= 0) dms[i] = { ...dms[i], ...d }; else dms.push(d);
  if (d.unread && d.id !== currentChannelId) unread.set(d.id, d.unread);
}

function showDmSidebar() {
  inDms = true;
  currentServerId = null;
  $('#server-name').textContent = 'Direct messages';
  $('#invite-hint').textContent = 'click a name anywhere to message them';
  $('#invite-hint').onclick = null;
  $('#member-col').classList.add('hidden');
  renderRail();
  renderDmList();
}

function openDms() {
  showDmSidebar();
  if (dms.length) openDm(dms[0].id);
  else showEmptyMain('No conversations yet. Click someone in a server\'s member list to message them.');
}

function openDm(id) {
  if (!inDms) showDmSidebar();
  return openChannel(id);
}

async function startDm(userId) {
  const d = await api('/api/dms', { method: 'POST', body: JSON.stringify({ userId }) });
  upsertDm(d);
  closeModal();
  openDm(d.id);
}

function renderDmList() {
  if (!inDms) return;
  const list = $('#channel-list');
  list.innerHTML = '';
  if (!dms.length) list.innerHTML = '<div class="empty-hint">No DMs yet</div>';
  dms.sort((a, b) => b.lastTs - a.lastTs).forEach(d => {
    const u = userOf(d.userId);
    const n = unread.get(d.id) || 0;
    const inCall = (voiceUsers.get(d.id) || []).length > 0;
    const el = document.createElement('div');
    el.className = 'channel-item dm-item' + (d.id === currentChannelId ? ' active' : '') + (n ? ' unread' : '');
    el.innerHTML = avatarHtml(u, 28, true) +
      `<span class="dm-name">${escapeHtml(nameOf(u))}</span>` +
      (inCall ? '<span class="in-call" title="Call in progress">🔊</span>' : '') +
      (n ? `<span class="badge">${n > 99 ? '99+' : n}</span>` : '');
    el.onclick = () => openDm(d.id);
    list.appendChild(el);
  });
}

// ---------------- text channel / DM view ----------------
async function openChannel(id) {
  currentChannelId = id;
  unread.delete(id);
  typing.forEach(t => clearTimeout(t));
  typing.clear();
  renderTyping();
  renderHeader();
  inDms ? renderDmList() : renderChannels();
  renderRail();
  $('#composer-box').classList.remove('disabled');
  const msgs = await api(`/api/channels/${id}/messages`);
  if (currentChannelId !== id) return; // switched again meanwhile
  currentMessages = msgs;
  renderAllMessages();
  markRead();
  $('#composer').focus();
}

function showEmptyMain(text) {
  currentChannelId = null;
  currentMessages = [];
  $('#channel-title').textContent = '';
  $('#btn-call').classList.add('hidden');
  $('#messages').innerHTML = `<div class="empty-hint">${escapeHtml(text)}</div>`;
  $('#composer-box').classList.add('disabled');
}

function renderHeader() {
  if (!currentChannelId) return;
  const title = $('#channel-title');
  const call = $('#btn-call');
  const dm = dms.find(d => d.id === currentChannelId);
  if (dm) {
    const u = userOf(dm.userId);
    let dot = '';
    if (voiceChannelId === dm.id && (voiceUsers.get(dm.id) || []).some(v => v.id === u.id)) {
      const st = peerStatus(u.id);
      dot = `<span class="dot ${st.cls}" title="${st.label}"></span>`;
    }
    title.innerHTML = avatarHtml(u, 24, true) + `<span class="clickable">${escapeHtml(nameOf(u))}</span>` + dot +
      (u.statusText ? `<span class="header-status">${escapeHtml(u.statusText)}</span>` : '');
    title.querySelector('.clickable').onclick = () => showProfile(u.id);
    const othersInCall = (voiceUsers.get(dm.id) || []).some(v => v.id !== me.id);
    call.classList.remove('hidden');
    call.textContent = voiceChannelId === dm.id ? 'Leave call' : othersInCall ? 'Join call' : 'Call';
    call.classList.toggle('ringing', voiceChannelId !== dm.id && othersInCall);
    call.classList.toggle('danger', voiceChannelId === dm.id);
    $('#composer').placeholder = `Message @${nameOf(u)}`;
  } else {
    const c = channels.find(x => x.id === currentChannelId);
    title.textContent = '# ' + (c ? c.name : '');
    call.classList.add('hidden');
    $('#composer').placeholder = `Message #${c ? c.name : ''}`;
  }
}
$('#btn-call').onclick = () => { if (currentChannelId) toggleVoiceChannel(currentChannelId); };

function onChat(m, serverId) {
  const author = userOf(m.userId, m.username);
  if (typing.delete(m.userId)) renderTyping();
  const isDm = serverId === null; // older servers send no serverId at all: those are never DMs
  const dm = dms.find(d => d.id === m.channelId);
  if (dm) dm.lastTs = m.ts;
  else if (isDm) refreshDms(); // first message of a DM we haven't seen yet

  if (m.channelId === currentChannelId) {
    currentMessages.push(m);
    appendMessage(m);
    if (document.hasFocus()) markRead();
  } else if (m.userId !== me.id) {
    unread.set(m.channelId, (unread.get(m.channelId) || 0) + 1);
    if (!isDm) unreadServers.add(serverId);
  }
  if (m.userId !== me.id && (m.channelId !== currentChannelId || !document.hasFocus())) notify(m, author, isDm, serverId);

  renderRail();
  if (inDms) renderDmList();
  else if (serverId === currentServerId) renderChannels();
}

// Tell the server how far we've read, so DM unread counts survive restarts.
function markRead() {
  const last = currentMessages[currentMessages.length - 1];
  if (last) wsSend({ type: 'read', channelId: currentChannelId, messageId: last.id });
}
window.addEventListener('focus', () => {
  if (!currentChannelId) return;
  unread.delete(currentChannelId);
  markRead();
  renderRail();
  inDms ? renderDmList() : renderChannels();
});

function mentionsMe(m) {
  if (!me || !m.content) return false;
  const name = me.username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`@${name}(?![\\w-])`, 'i').test(m.content);
}

function renderAllMessages(keepScroll = false) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const top = box.scrollTop;
  box.innerHTML = '';
  if (!currentMessages.length) box.innerHTML = '<div class="empty-hint">No messages yet. Say hi.</div>';
  currentMessages.forEach((m, i) => box.appendChild(messageEl(m, currentMessages[i - 1])));
  box.scrollTop = keepScroll && !nearBottom ? top : box.scrollHeight;
}

function appendMessage(m) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  box.querySelector('.empty-hint')?.remove();
  box.appendChild(messageEl(m, currentMessages[currentMessages.length - 2]));
  while (currentMessages.length > MAX_RENDERED) {
    currentMessages.shift();
    box.firstElementChild?.remove();
  }
  if (nearBottom || m.userId === me.id) box.scrollTop = box.scrollHeight;
}

function messageEl(m, prev) {
  const u = userOf(m.userId, m.username);
  const grouped = prev && prev.userId === m.userId && m.ts - prev.ts < 5 * 60 * 1000;
  const time = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const div = document.createElement('div');
  div.className = 'msg' + (grouped ? ' grouped' : '') + (m.userId !== me.id && mentionsMe(m) ? ' mention' : '');
  div.title = new Date(m.ts).toLocaleString();
  const nameStyle = u.accent ? ` style="color:${escapeHtml(u.accent)}"` : '';
  div.innerHTML =
    `<div class="msg-gutter">${grouped ? `<span class="hover-time">${time}</span>` : avatarHtml(u, 36)}</div>` +
    `<div class="msg-body">` +
      `<div class="msg-head"><span class="author"${nameStyle}>${escapeHtml(nameOf(u))}</span><span class="time">${time}</span></div>` +
      (m.content ? `<div class="content">${linkify(m.content)}</div>` : '') +
      attachmentsHtml(m) +
    `</div>`;
  div.querySelectorAll('.author, .msg-gutter .avatar').forEach(el => { el.onclick = () => showProfile(m.userId); });
  div.querySelectorAll('img.attach').forEach(img => { img.onclick = () => openLightbox(img.src); });
  return div;
}

// Width/height come from the upload, so the layout is reserved before the image loads
// and the chat doesn't jump around.
function attachmentsHtml(m) {
  if (!m.attachments?.length) return '';
  return '<div class="attachments">' + m.attachments.map(a => {
    const s = a.w && a.h ? Math.min(1, 400 / a.w, 300 / a.h) : 0;
    const size = s ? ` width="${Math.round(a.w * s)}" height="${Math.round(a.h * s)}"` : '';
    return `<img class="attach" src="${escapeHtml(uploadUrl(a.file))}"${size} loading="lazy" decoding="async" alt="" />`;
  }).join('') + '</div>';
}

function linkify(text) {
  return text.split(/(https?:\/\/[^\s]+)/g)
    .map((part, i) => i % 2 ? `<a href="${escapeHtml(part)}" target="_blank">${escapeHtml(part)}</a>` : escapeHtml(part))
    .join('');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------------- composer: text, images, typing ----------------
const composer = $('#composer');

function autoGrow() {
  composer.style.height = 'auto';
  composer.style.height = Math.min(composer.scrollHeight, 160) + 'px';
}

composer.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});
composer.addEventListener('input', () => {
  autoGrow();
  if (composer.value.trim() && currentChannelId && Date.now() - lastTypingSent > 3000) {
    lastTypingSent = Date.now();
    wsSend({ type: 'typing', channelId: currentChannelId });
  }
});
composer.addEventListener('paste', e => {
  const files = [...e.clipboardData.files].filter(f => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); addFiles(files); }
});

$('#btn-attach').onclick = () => $('#file-input').click();
$('#file-input').onchange = e => { addFiles([...e.target.files]); e.target.value = ''; };

// Drop images anywhere on the chat. Everywhere else a drop is swallowed, so a
// stray image can't replace the app with itself.
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());
const mainCol = $('#main-col');
mainCol.addEventListener('dragover', e => {
  if (currentChannelId && [...e.dataTransfer.types].includes('Files')) $('#drop-hint').classList.remove('hidden');
});
mainCol.addEventListener('dragleave', e => { if (!mainCol.contains(e.relatedTarget)) $('#drop-hint').classList.add('hidden'); });
mainCol.addEventListener('drop', e => {
  $('#drop-hint').classList.add('hidden');
  if (currentChannelId) addFiles([...e.dataTransfer.files]);
});

function setComposerError(text) { $('#composer-error').textContent = text; }

// Shrink big photos to 2048 px and re-encode as WebP. Re-encoding also drops EXIF,
// so phone photos don't leak their GPS position. GIFs are kept as-is (animation).
async function prepareImage(file, maxSide = 2048) {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) throw new Error(`${file.name}: only png, jpg, webp or gif`);
  if (file.size > 50 * 1024 * 1024) throw new Error(`${file.name}: too big`);
  const bmp = await createImageBitmap(file);
  const { width, height } = bmp;
  if (file.type === 'image/gif') {
    bmp.close();
    if (file.size > MAX_UPLOAD) throw new Error(`${file.name}: GIFs can be 8 MB at most`);
    return { blob: file, w: width, h: height };
  }
  const scale = Math.min(1, maxSide / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = new OffscreenCanvas(w, h);
  canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close();
  return { blob: await canvas.convertToBlob({ type: 'image/webp', quality: 0.85 }), w, h };
}

async function addFiles(files) {
  setComposerError('');
  for (const f of files) {
    if (pending.length >= 10) { setComposerError('10 images per message at most'); break; }
    try {
      const p = await prepareImage(f);
      p.url = URL.createObjectURL(p.blob);
      pending.push(p);
    } catch (e) {
      setComposerError(e.message);
    }
  }
  renderPending();
  composer.focus();
}

function renderPending() {
  const tray = $('#pending');
  tray.classList.toggle('hidden', !pending.length);
  tray.innerHTML = '';
  pending.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'pending-item';
    el.innerHTML = `<img src="${p.url}" alt="" /><button title="Remove">×</button>`;
    el.querySelector('button').onclick = () => {
      URL.revokeObjectURL(p.url);
      pending.splice(i, 1);
      renderPending();
    };
    tray.appendChild(el);
  });
}

async function sendMessage() {
  const content = composer.value.trim();
  if (sending || !currentChannelId || (!content && !pending.length)) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) { setComposerError('not connected, reconnecting…'); return; }
  sending = true;
  setComposerError(pending.length ? 'uploading…' : '');
  try {
    const attachments = [];
    for (const p of pending) attachments.push({ file: (await uploadBlob(p.blob, p.w, p.h)).file });
    wsSend({ type: 'chat', channelId: currentChannelId, content, attachments });
    composer.value = '';
    autoGrow();
    pending.forEach(p => URL.revokeObjectURL(p.url));
    pending = [];
    renderPending();
    setComposerError('');
  } catch (e) {
    setComposerError(e.message === 'Failed to fetch' ? "upload failed: can't reach the server" : e.message);
  } finally {
    sending = false;
  }
}

function onTyping(channelId, userId) {
  if (channelId !== currentChannelId || userId === me.id) return;
  clearTimeout(typing.get(userId));
  typing.set(userId, setTimeout(() => { typing.delete(userId); renderTyping(); }, 5000));
  renderTyping();
}

function renderTyping() {
  const names = [...typing.keys()].map(id => nameOf(userOf(id)));
  $('#typing').textContent =
    names.length === 0 ? '' :
    names.length === 1 ? `${names[0]} is typing…` :
    names.length <= 3 ? `${names.join(', ')} are typing…` : 'Several people are typing…';
}

// ---------------- notifications ----------------
function canNotify() {
  return settings.notify !== 'off' && users.get(me.id)?.status !== 'dnd';
}

function notify(m, author, isDm, serverId) {
  if (!canNotify()) return;
  if (settings.notify === 'mentions' && !isDm && !mentionsMe(m)) return;
  const server = servers.find(s => s.id === serverId);
  native.notify(
    isDm ? nameOf(author) : `${nameOf(author)} (${server ? server.name : 'server'})`,
    (m.content || (m.attachments?.length ? '📷 Image' : '')).slice(0, 200),
    async () => {
      native.focus();
      if (isDm) openDm(m.channelId);
      else { await selectServer(serverId); openChannel(m.channelId); }
    });
  native.flash();
}

function ringNotify(dm, callerId) {
  if (!canNotify()) return;
  const u = userOf(callerId);
  native.notify(`${nameOf(u)} is calling`, 'Open the DM and press Join call', () => { native.focus(); openDm(dm.id); });
  native.flash();
}

// ---------------- voice (WebRTC mesh) ----------------
async function toggleVoiceChannel(channelId) {
  if (voiceChannelId === channelId) return leaveVoice();
  if (voiceChannelId) leaveVoice();
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false
    });
  } catch {
    $('#voice-status').classList.remove('hidden');
    $('#voice-status-text').textContent = 'No microphone access (Windows Settings > Privacy > Microphone)';
    return;
  }
  if (muted) localStream.getAudioTracks().forEach(t => t.enabled = false);
  voiceChannelId = channelId;
  const dm = dms.find(d => d.id === channelId);
  $('#voice-status').classList.remove('hidden');
  $('#voice-status-text').textContent = dm ? `Call: ${nameOf(userOf(dm.userId))}` : 'Voice connected';
  wsSend({ type: 'voice-join', channelId });
  renderChannels();
  renderHeader();
}

function closePeer(uid) {
  peers.get(uid)?.close();
  peers.delete(uid);
  pendingCandidates.delete(uid);
  audioEls.get(uid)?.remove();
  audioEls.delete(uid);
}

function leaveVoice() {
  if (!voiceChannelId) return;
  wsSend({ type: 'voice-leave', channelId: voiceChannelId });
  for (const uid of [...peers.keys()]) closePeer(uid);
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  localStream = null;
  voiceChannelId = null;
  $('#voice-status').classList.add('hidden');
  renderChannels();
  renderHeader();
}

$('#btn-leave-voice').onclick = leaveVoice;
$('#btn-mute').onclick = () => {
  muted = !muted;
  if (localStream) localStream.getAudioTracks().forEach(t => t.enabled = !muted);
  $('#btn-mute').textContent = muted ? 'Unmute' : 'Mute';
};

// Keep our mesh in sync with who's actually in the voice channel.
function reconcilePeers(userIds) {
  const others = userIds.filter(id => id !== me.id);
  // remove peers who left
  for (const uid of [...peers.keys()]) {
    if (!others.includes(uid)) closePeer(uid);
  }
  // add peers who joined — the lower userId initiates, to avoid glare
  for (const uid of others) {
    if (!peers.has(uid)) createPeer(uid, me.id < uid);
  }
}

function createPeer(uid, initiator) {
  const pc = new RTCPeerConnection({ iceServers });
  peers.set(uid, pc);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  pc.onicecandidate = e => {
    if (e.candidate) wsSend({ type: 'signal', targetUserId: uid, data: { candidate: e.candidate } });
  };
  pc.ontrack = e => {
    let el = audioEls.get(uid);
    if (!el) {
      el = document.createElement('audio');
      el.autoplay = true;
      document.body.appendChild(el);
      audioEls.set(uid, el);
    }
    el.srcObject = e.streams[0];
  };
  pc.onconnectionstatechange = async () => {
    if (pc.connectionState === 'connected') pc._relayed = await usesRelay(pc);
    // The network changed or the path died: the initiator renegotiates with fresh candidates.
    if (pc.connectionState === 'failed' && initiator && peers.get(uid) === pc) pc.restartIce();
    renderVoiceMembers(voiceChannelId);
  };

  if (initiator) {
    pc.onnegotiationneeded = async () => {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      wsSend({ type: 'signal', targetUserId: uid, data: { sdp: pc.localDescription } });
    };
  }
  renderVoiceMembers(voiceChannelId);
  return pc;
}

async function usesRelay(pc) {
  try {
    const stats = await pc.getStats();
    for (const s of stats.values()) {
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
        const local = stats.get(s.localCandidateId);
        return local?.candidateType === 'relay';
      }
    }
  } catch {}
  return false;
}

async function handleSignal(fromUserId, data) {
  if (!voiceChannelId || !localStream) return; // not in voice, nothing to answer with
  // an offer can arrive before our presence update creates our side (join race)
  const pc = peers.get(fromUserId) || createPeer(fromUserId, me.id < fromUserId);

  if (data.sdp) {
    await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
    // ICE candidates that raced ahead of the SDP can only be added now.
    for (const c of pendingCandidates.get(fromUserId) || []) {
      try { await pc.addIceCandidate(c); } catch {}
    }
    pendingCandidates.delete(fromUserId);
    if (data.sdp.type === 'offer') {
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      wsSend({ type: 'signal', targetUserId: fromUserId, data: { sdp: pc.localDescription } });
    }
  }
  if (data.candidate) {
    if (!pc.remoteDescription) {
      if (!pendingCandidates.has(fromUserId)) pendingCandidates.set(fromUserId, []);
      pendingCandidates.get(fromUserId).push(data.candidate);
    } else {
      try { await pc.addIceCandidate(new RTCIceCandidate(data.candidate)); } catch {}
    }
  }
}

// ---------------- modals ----------------
function openModal(id) {
  $('#modal-backdrop').classList.remove('hidden');
  document.querySelectorAll('.modal').forEach(m => m.classList.toggle('hidden', m.id !== id));
}
function closeModal() { $('#modal-backdrop').classList.add('hidden'); }
$('#modal-backdrop').addEventListener('mousedown', e => { if (e.target.id === 'modal-backdrop') closeModal(); });
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  closeModal();
  $('#lightbox').classList.add('hidden');
});

function openLightbox(src) {
  $('#lightbox img').src = src;
  $('#lightbox').classList.remove('hidden');
}
$('#lightbox').onclick = () => $('#lightbox').classList.add('hidden');

// ---------------- create/join server modal ----------------
$('#btn-add-server').onclick = () => openModal('modal-add-server');
$('#btn-close-modal').onclick = closeModal;
$('#btn-create-server').onclick = async () => {
  const name = $('#new-server-name').value.trim();
  if (!name) return;
  const server = await api('/api/servers', { method: 'POST', body: JSON.stringify({ name }) });
  $('#new-server-name').value = '';
  closeModal();
  await refreshServers();
  selectServer(server.id);
};
$('#btn-join-server').onclick = async () => {
  const inviteCode = $('#invite-code').value.trim();
  if (!inviteCode) return;
  try {
    const server = await api('/api/servers/join', { method: 'POST', body: JSON.stringify({ inviteCode }) });
    $('#invite-code').value = '';
    closeModal();
    await refreshServers();
    selectServer(server.id);
  } catch (e) {
    $('#invite-code').value = '';
    $('#invite-code').placeholder = e.message;
  }
};

// ---------------- profile card ----------------
async function showProfile(id) {
  let u = users.get(id);
  try { u = await api(`/api/users/${id}`); rememberUser(u); } catch {}
  if (!u) return;
  const card = $('#modal-profile');
  card.innerHTML =
    `<div class="banner" style="background:${escapeHtml(colorOf(u))}"></div>` +
    `<div class="card-avatar">${avatarHtml(u, 76, true)}</div>` +
    `<div class="card-body">` +
      `<div class="card-name">${escapeHtml(nameOf(u))}</div>` +
      `<div class="card-user">@${escapeHtml(u.username)} · ${statusLabel(u.status)}</div>` +
      (u.statusText ? `<div class="card-status">${escapeHtml(u.statusText)}</div>` : '') +
      (u.bio ? `<div class="card-section">About me</div><div class="card-bio">${linkify(u.bio)}</div>` : '') +
      `<p class="error" id="card-error"></p>` +
      `<div class="modal-actions">${u.id === me.id ? '<button id="card-edit">Edit profile</button>' : '<button id="card-dm">Message</button>'}</div>` +
    `</div>`;
  card.querySelector('#card-edit')?.addEventListener('click', openSettings);
  card.querySelector('#card-dm')?.addEventListener('click', () =>
    startDm(u.id).catch(e => { card.querySelector('#card-error').textContent = e.message; }));
  openModal('modal-profile');
}

// ---------------- me bar + settings ----------------
function renderMe() {
  const u = users.get(me.id) || me;
  $('#me-card').innerHTML = avatarHtml(u, 32, true) +
    `<div class="me-text"><div class="me-name">${escapeHtml(nameOf(u))}</div>` +
    `<div class="me-sub">${escapeHtml(u.statusText || '@' + u.username)}</div></div>`;
}
$('#me-card').onclick = openSettings;
$('#btn-settings').onclick = openSettings;

let editAvatar = null;  // upload file name, or null for none
let editAccent = null;  // '#rrggbb', or null for the default colour

function openSettings() {
  const u = users.get(me.id) || me;
  $('#set-display').value = u.displayName && u.displayName !== u.username ? u.displayName : '';
  $('#set-display').placeholder = u.username;
  $('#set-status').value = ['away', 'dnd'].includes(u.status) ? u.status : 'online';
  $('#set-status-text').value = u.statusText || '';
  $('#set-bio').value = u.bio || '';
  editAvatar = u.avatar || null;
  editAccent = u.accent || null;
  renderAvatarEdit();
  $('#app-accent').value = settings.accent;
  $('#app-density').value = settings.density;
  $('#app-font').value = settings.font;
  $('#app-font-val').textContent = settings.font + 'px';
  $('#app-notify').value = settings.notify;
  $('#settings-error').textContent = '';
  openModal('modal-settings');
}

// The avatar preview doubles as the "profile colour" preview.
function renderAvatarEdit() {
  const u = { ...(users.get(me.id) || me), avatar: editAvatar, accent: editAccent, displayName: $('#set-display').value.trim() || me.username };
  $('#avatar-edit').innerHTML = avatarHtml(u, 80);
  $('#set-accent').value = editAccent || colorOf({ id: me.id });
  $('#btn-accent-clear').classList.toggle('hidden', !editAccent);
}

document.querySelectorAll('.tab').forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.tab-page').forEach(p => p.classList.toggle('hidden', p.id !== `tab-${tab.dataset.tab}`));
    $('#btn-settings-save').classList.toggle('hidden', tab.dataset.tab !== 'profile');
  };
});

$('#avatar-edit').onclick = () => $('#avatar-input').click();
$('#btn-avatar-change').onclick = () => $('#avatar-input').click();
$('#btn-avatar-remove').onclick = () => { editAvatar = null; renderAvatarEdit(); };
$('#avatar-input').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  $('#settings-error').textContent = 'uploading…';
  try {
    const p = await squareAvatar(file);
    editAvatar = (await uploadBlob(p.blob, p.w, p.h)).file;
    $('#settings-error').textContent = '';
    renderAvatarEdit();
  } catch (err) {
    $('#settings-error').textContent = err.message;
  }
};

// Centre-crop to a 256 px square.
async function squareAvatar(file) {
  if (!file.type.startsWith('image/')) throw new Error('pick an image');
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = new OffscreenCanvas(256, 256);
  canvas.getContext('2d').drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, 256, 256);
  bmp.close();
  return { blob: await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 }), w: 256, h: 256 };
}

$('#set-accent').oninput = e => { editAccent = e.target.value; renderAvatarEdit(); };
$('#btn-accent-clear').onclick = () => { editAccent = null; renderAvatarEdit(); };
$('#set-display').oninput = renderAvatarEdit;

$('#btn-settings-close').onclick = closeModal;
$('#btn-settings-save').onclick = async () => {
  try {
    const u = await api('/api/me', {
      method: 'PATCH',
      body: JSON.stringify({
        displayName: $('#set-display').value.trim(),
        status: $('#set-status').value,
        statusText: $('#set-status-text').value.trim(),
        bio: $('#set-bio').value,
        accent: editAccent,
        avatar: editAvatar
      })
    });
    onUser(u);
    closeModal();
  } catch (e) {
    $('#settings-error').textContent = e.message;
  }
};

$('#app-accent').oninput = e => { settings.accent = e.target.value; saveSettings(); };
$('#app-density').onchange = e => { settings.density = e.target.value; saveSettings(); };
$('#app-font').oninput = e => { settings.font = Number(e.target.value); $('#app-font-val').textContent = settings.font + 'px'; saveSettings(); };
$('#app-notify').onchange = e => { settings.notify = e.target.value; saveSettings(); };

// Hardware acceleration is a WebView2 launch flag, so the desktop shell stores it and it needs a restart.
if (tauri) {
  $('#hwaccel-row').classList.remove('hidden');
  tauri.core.invoke('get_hardware_acceleration').then(on => {
    const box = $('#app-hwaccel');
    box.checked = on;
    box.onchange = async () => {
      await tauri.core.invoke('set_hardware_acceleration', { on: box.checked });
      $('#btn-restart').classList.toggle('hidden', box.checked === on);
    };
  });
  $('#btn-restart').onclick = () => tauri.core.invoke('restart_app');
}

// ---------------- boot ----------------
$('#dm-home').onclick = openDms;
loadSession();
// A remembered address only wins while its login is still saved (old installs pointed elsewhere).
$('#server-url').value = (token && apiBase) || DEFAULT_SERVER;
$('#server-label').textContent = $('#server-url').value.replace(/^https?:\/\//, '');
if (token && apiBase) {
  api('/api/me').then(u => { me = u; enterApp(); }).catch(() => { token = null; });
}
