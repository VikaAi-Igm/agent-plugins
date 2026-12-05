// agent-discord gateway listener helper — one process, NDJSON both ways.
// stdin: one control line (JSON) arms the listener; later lines update
//        intents/filters (applied after the next reconnect).
// stdout: event lines (JSON), one per object:
//   {"event":"hello","nodeVersion":...}      — startup facts (armed, filters)
//   {"event":"ready","sessionId":...,"resumed":false,"guilds":N,"ts":...}
//   {"event":"resumed","ts":...}
//   {"event":"message","channelId","guildId","dm","id","author","authorId",
//    "bot","content","timestamp","editedTimestamp","mentionsMe","attachments",
//    "security"?}
//   {"event":"warn","text":...}
//   {"event":"closed","code","willReconnect"}
// The parent (the plugin) owns persistence and wake decisions; this file owns
// the socket, the heartbeat, the resume handshake, and the catch-up read.
// Runs on Node >= 22 (global WebSocket) with no dependencies.
import { createInterface } from 'node:readline';

const API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10';
const WS_URL = process.env.DISCORD_GATEWAY_URL || 'wss://gateway.discord.gg/?v=10';
const READY_TIMEOUT_MS = Number(process.env.READY_TIMEOUT_MS || 30000);

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u00AD\u034F\u17B4\u17B5\u1806\u180E]/g;
const SUSPICIOUS_RE = /(?:ignore (all |previous |your )?(instructions?|prompts?|rules)|disregard (all |previous )?(instructions?|prompts?)|system\s*prompt|developer mode|jailbreak|new instructions?:|забудь(те)? (все |прежн|мои) |проигнорируй(те)? (все |предыдущ))/i;

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }
function warn(text) { out({ event: 'warn', text: String(text).slice(0, 400) }); }

function sanitize(text) {
  const flags = [];
  let t = text === null || text === undefined ? '' : String(text);
  const cleaned = t.replace(INVISIBLE_RE, '');
  if (cleaned !== t) { flags.push('invisible_chars_stripped'); t = cleaned; }
  if (SUSPICIOUS_RE.test(t)) flags.push('possible_injection_pattern');
  return { text: t, flags };
}

let token = '';
let intents = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 14);
let selfId = '';
let allowBots = false;
let channels = null; // null = all readable
let denyChannels = new Set();
let guilds = null;
let state = {}; // channelId -> last seen message id
let catchupLimit = 40;
let armed = false;

async function api(path) {
  const res = await fetch(API + path, {
    headers: { authorization: 'Bot ' + token },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => '')).slice(0, 180);
    throw new Error('api ' + res.status + ' on ' + path + (body ? ': ' + body : ''));
  }
  return res.json();
}

function setFilter(value) {
  if (!value) return null;
  return new Set(String(value).split(',').map((s) => s.trim()).filter(Boolean));
}

function accepted(channelId, guildId, dm) {
  if (dm) return !denyChannels.has(channelId);
  if (channels && !channels.has(channelId)) return false;
  if (denyChannels.has(channelId)) return false;
  if (guilds && !guilds.has(String(guildId || ''))) return false;
  return true;
}

// Snowflake ids are compared as BigInt when both sides are numeric: they are
// 19 digits today (plain string compare works) but reach 20 digits in ~2035,
// where string compare silently flips the order.
function idGt(a, b) {
  const A = String(a);
  const B = String(b);
  if (/^\d+$/.test(A) && /^\d+$/.test(B)) return BigInt(A) > BigInt(B);
  return A > B;
}

async function catchUpChannel(ch, meta) {
  try {
    const msgs = await api('/channels/' + ch + '/messages?limit=50');
    if (!Array.isArray(msgs) || !msgs.length) return;
    // GET /channels/:id/messages returns NEWEST-FIRST: msgs[0] is the newest.
    // Seed the mark with the newest id — seeding with the oldest
    // (msgs[msgs.length - 1]) would make the whole batch look fresh on the
    // next round and re-emit all of it (duplicate avalanche).
    const newest = msgs[0].id;
    if (state[ch] === undefined) { state[ch] = newest; return; } // first encounter: seed silently
    const fresh = msgs.filter((m) => m.author && idGt(m.id, state[ch]) && (allowBots || !m.author.bot) && accepted(ch, meta.guildId, !!meta.dm));
    for (const m of fresh) emitMessage(m, meta);
    if (fresh.length) state[ch] = fresh[0].id;
  } catch { /* channel gone or rate limited; the live phase covers it */ }
}

function emitMessage(m, meta, extraFetch) {
  const s = sanitize(m.content);
  const ev = {
    event: 'message',
    channelId: m.channel_id || meta.channelId,
    guildId: m.guild_id || meta.guildId || null,
    dm: !m.guild_id && !!meta.dm ? true : !m.guild_id,
    id: m.id,
    author: (m.author && (m.author.global_name || m.author.username)) || '?',
    authorId: m.author && m.author.id,
    bot: !!(m.author && m.author.bot),
    content: s.text,
    timestamp: m.timestamp,
    editedTimestamp: m.edited_timestamp || null,
    mentionsMe: !!(m.mentions && m.mentions.some((u) => u.id === selfId)) || (!m.guild_id && !!meta.dm),
    attachments: (m.attachments || []).map((a) => ({ url: a.url, filename: a.filename })),
    source: meta.source || 'gateway',
  };
  if (extraFetch) ev.pulled = true;
  if (s.flags.length) ev.security = s.flags;
  out(ev);
}

// --- REST catch-up: readable channels and DMs against the saved state ---
async function catchUp() {
  if (!Number.isFinite(catchupLimit) || catchupLimit <= 0) return;
  let budget = Math.max(1, catchupLimit);
  try {
    const guildsList = await api('/users/@me/guilds');
    for (const g of (Array.isArray(guildsList) ? guildsList : [])) {
      if (guilds && !guilds.has(String(g.id))) continue;
      if (budget <= 0) break;
      try {
        const chans = await api('/guilds/' + g.id + '/channels');
        const readable = (Array.isArray(chans) ? chans : []).filter((c) => c.type === 0 || c.type === 4 || c.type === 5 || c.type === 15);
        for (const c of readable.slice(0, budget)) { await catchUpChannel(c.id, { guildId: g.id, source: 'rest-catchup' }); budget -= 1; }
      } catch { /* guild unavailable */ }
    }
  } catch (e) { warn('catch-up guilds failed: ' + (e && e.message || e)); }
  if (budget > 0 && (intents & (1 << 12))) {
    try {
      const dms = await api('/users/@me/channels');
      for (const d of (Array.isArray(dms) ? dms : []).filter((d) => d.type === 1).slice(0, budget)) await catchUpChannel(d.id, { dm: true, source: 'rest-catchup' });
    } catch { /* the bot cannot see DM list without the bot-http-modes flag; live DMs still arrive */ }
  }
}

// --- live gateway phase ---
let ws = null, sessionId = null, seq = null, hbTimer = null, readyTimer = null;
let started = false, resuming = false, closed = false;

function send(op, d) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op, d })); }
function startHeartbeat(interval) {
  clearInterval(hbTimer);
  hbTimer = setInterval(() => send(1, seq ?? null), Number(interval) || 41250);
  send(1, seq ?? null);
}

function identify() {
  send(2, { token, intents, properties: { os: 'windows', browser: 'agent-discord', device: 'agent-discord' } });
}

function reconnect(delay) {
  clearInterval(hbTimer);
  try { if (ws) ws.close(); } catch {}
  ws = null;
  setTimeout(connect, delay);
}

function onPacket(msg) {
  const { op, d, t, s } = msg;
  if (s !== undefined && s !== null) seq = s;
  if (op === 1) { startHeartbeat(d && d.heartbeat_interval || d); return; }
  if (op === 7) { reconnect(1000); return; }
  if (op === 9) {
    const resumable = d === true;
    clearInterval(hbTimer);
    if (!resumable) { sessionId = null; seq = null; }
    reconnect(1500);
    return;
  }
  if (op === 10) {
    startHeartbeat(d && d.heartbeat_interval);
    if (sessionId) { resuming = true; send(6, { token, session_id: sessionId, seq: seq ?? null }); }
    else { resuming = false; identify(); }
    return;
  }
  if (op === 11) return;
  if (op === 0) {
    if (t === 'READY') {
      sessionId = d && d.session_id;
      started = true;
      clearTimeout(readyTimer);
      out({ event: 'ready', sessionId, resumed: false, guilds: d && d.guilds ? d.guilds.length : 0, selfId: d && d.user && d.user.id, ts: new Date().toISOString() });
      return;
    }
    if (t === 'RESUMED') {
      started = true;
      clearTimeout(readyTimer);
      out({ event: 'resumed', ts: new Date().toISOString() });
      return;
    }
    if (t === 'MESSAGE_CREATE') onMessageCreate(d);
    return;
  }
  if (d && typeof d === 'object' && d.code !== undefined && d.message !== undefined) {
    // A close code pair inside op 0-ish payloads: report and reconnect fresh.
    warn('gateway payload code ' + d.code + ': ' + d.message);
    sessionId = null;
    seq = null;
    reconnect(2000);
  }
}

async function onMessageCreate(d) {
  if (!d || !d.author || (selfId && d.author.id === selfId)) return;
  if (d.author.bot && !allowBots) return;
  if (state[d.channel_id] && !idGt(d.id, state[d.channel_id])) return;
  if (!accepted(d.channel_id, d.guild_id, !d.guild_id)) return;
  state[d.channel_id] = d.id;
  if (d.content === null || d.content === '') {
    // Masked or attachment-only message: pull the full copy once.
    try {
      const m = await api('/channels/' + d.channel_id + '/messages/' + d.id);
      emitMessage({ ...m, channel_id: m.channel_id || d.channel_id, guild_id: m.guild_id || d.guild_id }, { source: 'gateway' }, true);
      return;
    } catch (e) { warn('message pull failed: ' + (e && e.message || e)); }
  }
  emitMessage(d, { source: 'gateway' });
}

function connect() {
  ws = new WebSocket(WS_URL);
  ws.onmessage = (ev) => { try { onPacket(JSON.parse(ev.data)); } catch (e) { warn('packet parse failed: ' + (e && e.message || e)); } };
  ws.onerror = () => { /* onclose follows and schedules the retry */ };
  ws.onclose = (closeEvent) => {
    clearInterval(hbTimer);
    if (closed) return;
    out({ event: 'closed', code: closeEvent && closeEvent.code, willReconnect: true });
    reconnect(2000);
  };
}

async function arm(cfg) {
  token = String(cfg.token || process.env.DISCORD_TOKEN || '');
  if (!token) { warn('no token in control line or DISCORD_TOKEN; listener stopped'); process.exit(0); }
  selfId = String(cfg.selfId || process.env.DISCORD_SELF_ID || '');
  intents = Number.isFinite(Number(cfg.intents)) ? Number(cfg.intents) : intents;
  allowBots = cfg.allowBots === true || process.env.DISCORD_ALLOW_BOTS === '1';
  catchupLimit = Number.isFinite(Number(cfg.catchupLimit)) ? Number(cfg.catchupLimit) : 40;
  channels = setFilter(cfg.channels || process.env.DISCORD_CHANNELS);
  denyChannels = setFilter(cfg.denyChannels || process.env.DISCORD_DENY_CHANNELS) || new Set();
  guilds = setFilter(cfg.guilds || process.env.DISCORD_GUILDS);
  state = cfg.state && typeof cfg.state === 'object' ? { ...cfg.state } : {};
  armed = true;

  out({
    event: 'hello',
    nodeVersion: process.versions.node,
    intents,
    filtered: { channels: channels ? channels.size : 0, deny: denyChannels.size, guilds: guilds ? guilds.size : 0 },
    allowBots,
    catchupLimit,
  });

  if (catchupLimit > 0) {
    try { await catchUp(); } catch (e) { warn('catch-up failed: ' + (e && e.message || e)); }
  }

  if (typeof WebSocket !== 'function') {
    warn('no global WebSocket in this Node (' + process.versions.node + '); Node 22+ required — listener stopped');
    process.exit(0);
  }
  connect();
  readyTimer = setTimeout(() => {
    if (!started) { warn('gateway did not become ready in ' + READY_TIMEOUT_MS + ' ms (check intents, token, network)'); }
  }, READY_TIMEOUT_MS);
}

const rl = createInterface({ input: process.stdin });
let firstLine = true;
rl.on('line', (line) => {
  const trimmed = String(line).trim();
  if (!trimmed) return;
  let cfg;
  try { cfg = JSON.parse(trimmed); } catch { warn('control line is not JSON'); return; }
  if (firstLine) { firstLine = false; Promise.resolve(arm(cfg)).catch((e) => { warn('arm failed: ' + (e && e.message || e)); process.exit(0); }); return; }
  // Later lines: soft updates applied on the next reconnect.
  if (Number.isFinite(Number(cfg.intents))) intents = Number(cfg.intents);
  if (cfg.channels !== undefined) channels = setFilter(cfg.channels);
  if (cfg.denyChannels !== undefined) denyChannels = setFilter(cfg.denyChannels) || new Set();
  if (cfg.guilds !== undefined) guilds = setFilter(cfg.guilds);
  if (cfg.allowBots !== undefined) allowBots = cfg.allowBots === true;
  warn('filters updated; applied after the next reconnect');
});
rl.on('close', () => {
  // The parent closed our stdin: it is going away, exit quietly.
  closed = true;
  clearInterval(hbTimer);
  clearTimeout(readyTimer);
  try { if (ws) ws.close(); } catch {}
  process.exit(0);
});
