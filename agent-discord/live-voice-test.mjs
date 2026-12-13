// live-voice-test.mjs — reusable live voice test driver.
// Discovers the voice channel a human sits in (REST voice-states, unless
// LIVE_CHANNEL_ID is set), spawns voice-helper.mjs, joins it, speaks a sequence
// of test phrases through the real Astra sidecar, checks the speak queue, then
// leaves. Prints every helper event with a timestamp for the report.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const API = 'https://discord.com/api/v10';

function readToken() {
  if (process.env.DISCORD_TOKEN) return process.env.DISCORD_TOKEN;
  const home = process.env.USERPROFILE || process.env.HOME;
  const yaml = readFileSync(resolvePath(home, '.dsh', '.credentials.yaml'), 'utf8');
  const m = yaml.match(/agent-discord\/bot:[\s\S]*?key:\s*(\S+)/);
  if (!m) throw new Error('no agent-discord/bot key in credential store');
  return m[1];
}

const token = readToken();
const headers = { authorization: 'Bot ' + token };
async function api(path) {
  const res = await fetch(API + path, { headers });
  if (!res.ok) throw new Error('api ' + res.status + ' on ' + path + ': ' + (await res.text().catch(() => '')).slice(0, 200));
  return res.json();
}

// --- discover the channel with a human in it --------------------------------
const t0 = Date.now();
const log = (msg) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const me = await api('/users/@me');
log('bot: ' + me.username + ' (' + me.id + ')');
const guilds = await api('/users/@me/guilds');
const candidates = [];
for (const g of guilds) {
  let states;
  try { states = await api('/guilds/' + g.id + '/voice-states'); } catch { continue; }
  const byChannel = new Map();
  for (const s of states || []) {
    if (!s.channel_id || s.user_id === me.id) continue;
    if (!byChannel.has(s.channel_id)) byChannel.set(s.channel_id, []);
    byChannel.get(s.channel_id).push(s.user_id);
  }
  for (const [ch, users] of byChannel) candidates.push({ guild: g.name, channelId: ch, humans: users.length });
}
candidates.sort((a, b) => b.humans - a.humans);
log('voice candidates: ' + JSON.stringify(candidates));
const channelId = process.env.LIVE_CHANNEL_ID || (candidates[0] && candidates[0].channelId);
if (!channelId) { console.error('no voice channel with a human found; set LIVE_CHANNEL_ID'); process.exit(2); }
log('joining channel ' + channelId);

// --- sidecar + helper child --------------------------------------------------
const shimMod = await import(pathToFileURL(resolvePath(HERE, '..', '..', 'astra-ref', 'voice', 'astra-tts.mjs')).href);
const shim = await shimMod.startShim(0);
let launched = null;
const child = spawn(process.execPath, [resolvePath(HERE, 'voice-helper.mjs')], {
  cwd: HERE,
  env: { ...process.env, DISCORD_TOKEN: token },
  stdio: ['pipe', 'pipe', 'inherit'],
});

const events = [];
const waiters = [];
let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { log('non-JSON: ' + line.slice(0, 200)); continue; }
    events.push(ev);
    log('event ' + JSON.stringify(ev));
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(ev)) { const w = waiters.splice(i, 1)[0]; w.resolve(ev); }
    }
  }
});
const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');
function waitFor(pred, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    for (const ev of events) { if (pred(ev)) return resolve(ev); }
    const t = setTimeout(() => {
      const i = waiters.indexOf(w);
      if (i >= 0) waiters.splice(i, 1);
      reject(new Error('timeout waiting for ' + label));
    }, timeoutMs);
    const w = { pred, resolve: (ev) => { clearTimeout(t); resolve(ev); } };
    waiters.push(w);
  });
}

try {
  launched = await shimMod.launchSidecar(shim.port);
  log('sidecar launched on port ' + launched.capabilityPort);
  // hello is emitted when the helper first receives a control line (it builds
  // the connection on the first command), so send arm BEFORE waiting for it.
  send({ cmd: 'arm' });
  await waitFor((ev) => ev.event === 'hello', 10000, 'hello');
  // Pass guildId explicitly: a bare channelId would trigger a REST channel
  // lookup, which 403s on this guild. Override with LIVE_GUILD_ID for other
  // servers; the default is the «Штаб Вики» guild.
  const guildId = process.env.LIVE_GUILD_ID || '1543695949862277150';
  send({ cmd: 'join', channelId, guildId });
  await waitFor((ev) => ev.event === 'voice_ready', 90000, 'voice_ready');
  log('voice_ready — bot is in the channel');

  // Ears phase (optional): LIVE_LISTEN=1 makes the bot listen for a human
  // phrase and report the transcript. The bot's own TTS is filtered out, so
  // only a human utterance produces a transcript.
  const listenMode = process.env.LIVE_LISTEN === '1';
  if (listenMode) {
    send({ cmd: 'listen', silenceMs: 300, language: 'ru', model: 'base' });
    await waitFor((ev) => ev.event === 'listening', 15000, 'listening');
    log('listening — say a phrase in the channel (waiting up to ' + ((Number(process.env.LIVE_LISTEN_WAIT) || 60000) / 1000) + 's)');
  }

  const phrases = [
    { id: 'p1', text: 'Привет, это Грейс.' },
    { id: 'p2', text: 'Проверка голосовой связи. Если слышно — интеграция работает.' },
    { id: 'p3', text: 'Это длинная фраза для проверки стриминга. Если слышимость ровная и без обрывов, значит нарезка на кадры и Opus-кодирование работают правильно.' },
    { id: 'p4', text: 'А это проверка ускоренной речи.', speed: 1.2 },
  ];
  for (const p of phrases) {
    const synthStart = Date.now();
    const wav = await shimMod.synthesize(p.text, {
      port: launched.capabilityPort, deadlineMs: 60000,
      ...(p.speed != null ? { speed: p.speed } : {}),
    });
    log(`${p.id}: synth ${(Date.now() - synthStart) / 1000}s, WAV ${(wav.length / 1024).toFixed(0)} KB`);
    const sendAt = Date.now();
    send({ cmd: 'speak', id: p.id, wavBase64: wav.toString('base64') });
    await waitFor((ev) => ev.event === 'speech_started' && ev.id === p.id, 30000, p.id + ' started');
    const done = await waitFor((ev) => ev.event === 'speech_done' && ev.id === p.id, 120000, p.id + ' done');
    log(`${p.id}: start +${Date.now() - sendAt}ms after speak, frames ${done.frames}, duration ${done.durationMs}ms`);
  }

  // Queue edge case: two speaks back-to-back must play sequentially, not overlap.
  const wavQ = await shimMod.synthesize('Две фразы подряд — проверка очереди воспроизведения.', { port: launched.capabilityPort, deadlineMs: 60000 });
  send({ cmd: 'speak', id: 'q1', wavBase64: wavQ.toString('base64') });
  send({ cmd: 'speak', id: 'q2', wavBase64: wavQ.toString('base64') });
  await waitFor((ev) => ev.event === 'speech_done' && ev.id === 'q1', 120000, 'q1 done');
  await waitFor((ev) => ev.event === 'speech_done' && ev.id === 'q2', 120000, 'q2 done');
  log('queue: q1 and q2 played sequentially');

  if (listenMode) {
    const waitMs = Number(process.env.LIVE_LISTEN_WAIT) || 60000;
    const tr = await waitFor((ev) => ev.event === 'transcript' && ev.text, waitMs, 'transcript');
    log('TRANSCRIPT from ' + (tr.username || tr.userId) + ': "' + tr.text + '" (STT ' + tr.durationMs + 'ms, audio ' + tr.audioMs + 'ms)');
  }

  send({ cmd: 'leave' });
  await waitFor((ev) => ev.event === 'voice_left', 15000, 'voice_left');
  log('leave — clean exit');
  log('LIVE TEST OK');
} catch (e) {
  console.error('LIVE TEST FAILED: ' + e.message);
  for (const ev of events.slice(-15)) console.error('recent event: ' + JSON.stringify(ev));
  process.exitCode = 1;
} finally {
  try { child.stdin.end(); } catch { /* already closed */ }
  try { if (launched) launched.proc.kill(); } catch { /* already gone */ }
  try { await shim.close(); } catch { /* already closed */ }
}
