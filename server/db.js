// db.js — tiny JSON-file "database". No native bindings, works on any OS
// without a build toolchain. Fine for a small self-hosted server.
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_PATH = path.join(DATA_DIR, 'data.json');

function load() {
  if (!fs.existsSync(DB_PATH)) {
    const initial = {
      users: [],       // { id, username, passHash, displayName?, avatar?, accent?, bio?, status?, statusText? }
      servers: [],      // { id, name, ownerId, memberIds: [] }
      channels: [],      // { id, serverId, name, type: 'text'|'voice' } or a DM: { id, serverId: null, type: 'dm', memberIds, lastTs }
      messages: [],     // { id, channelId, userId, username, content, attachments?, ts }
      uploads: {},      // file -> { userId, w, h, size, ts }
      reads: {}         // userId -> { channelId: last read message id }
    };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2));
    return initial;
  }
  const data = JSON.parse(fs.readFileSync(DB_PATH, 'utf-8'));
  // older data files predate these
  data.uploads = data.uploads || {};
  data.reads = data.reads || {};
  return data;
}

let state = load();
let saveTimer = null;

function save() {
  // debounce writes so bursts of messages don't hammer the disk
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    // write-then-rename, so a power cut mid-write can't leave a half-written file
    fs.writeFileSync(DB_PATH + '.tmp', JSON.stringify(state, null, 2));
    fs.renameSync(DB_PATH + '.tmp', DB_PATH);
    saveTimer = null;
  }, 200);
}

// reduce, not Math.max(...list): spreading a long message list overflows the stack
function nextId(list) {
  return list.reduce((max, x) => Math.max(max, x.id), 0) + 1;
}

module.exports = { state, save, nextId, DATA_DIR };
