// Voice selftest for @local/agent-discord: pure packet builders, the
// WAV -> 48 kHz mono PCM -> Opus pipeline against the real Astra sidecar, and
// the VoiceConnection state machine driven by fake WebSocket/UDP/clock.
// No live Discord channel is needed — the transport is emulated.
// Run: node voice-selftest.mjs   (18 checks, exit 1 on any failure)
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';
import { spawn } from 'node:child_process';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = 'mock-token-123';
const SELF = '111222333444';
// 32-byte session key used across the encryption round-trip tests.
const KEY = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex');

const {
  VoiceConnection, toSecretKey, pickMode, hchacha20,
  makeDiscoveryPacket, parseDiscoveryResponse, makeKeepalivePacket,
  buildRtpHeader, encryptAudioPacket, parseWav, toMono48k, splitFrames, normalizePcm, loadOpusDefault,
} = await import('./voice-helper.mjs');

const results = [];
async function T(label, fn) {
  try {
    const v = await fn();
    const ok = v === true;
    results.push([label, ok, ok ? '' : '→ ' + JSON.stringify(v)]);
  } catch (e) {
    results.push([label, false, '→ threw: ' + String((e && e.message) || e)]);
  }
}

async function until(fn, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
  return fn();
}

// ------------------------------------------------------------- fake transport
function makeFakeWsFactory() {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      instances.push(this);
      this.url = url;
      this.readyState = 1; // OPEN
      this.sent = [];
      this.closed = false;
      this.onmessage = null; this.onclose = null; this.onerror = null;
      this._open = [];
    }
    send(data) { this.sent.push(typeof data === 'string' ? JSON.parse(data) : data); }
    addEventListener(ev, fn) { if (ev === 'open') this._open.push(fn); }
    open() { for (const fn of this._open) fn(); }
    feed(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
    feedBinary(buf) { if (this.onmessage) this.onmessage({ data: buf }); }
    close(code) { this.closed = true; this.readyState = 3; if (this.onclose) this.onclose({ code: code === undefined ? 1000 : code }); }
  }
  return { FakeWebSocket, instances };
}

function makeFakeUdp() {
  const handlers = {};
  const sent = [];
  return {
    sent,
    closed: false,
    on(ev, fn) { (handlers[ev] ||= []).push(fn); return this; },
    send(buf, port, address) { sent.push({ buf, port, address }); },
    close() { this.closed = true; },
    fireMessage(buf) { for (const fn of handlers.message || []) fn(buf); },
    fireError(e) { for (const fn of handlers.error || []) fn(e); },
  };
}

// Manual clock: schedule() records a callback instead of running it; drainUntil
// consumes pending handles (heartbeats/keep-alive re-arm themselves, so the
// queue never empties — handles are consumed until pred() or the cap).
function makeClock() {
  const pending = [];
  let seq = 0;
  return {
    pending,
    schedule(fn) {
      const h = { id: ++seq, fn, cleared: false };
      h.clear = () => { h.cleared = true; };
      pending.push(h);
      return h;
    },
    async drainUntil(pred, max = 300, onRun) {
      let runs = 0;
      while (runs < max && !pred()) {
        const h = pending.find((x) => !x.cleared);
        if (!h) return false;
        h.cleared = true;
        h.fn();
        if (onRun) onRun();
        runs += 1;
        await Promise.resolve();
        await Promise.resolve(); // let async continuations schedule the next step
      }
      return pred();
    },
  };
}

function makeVoiceConn(overrides = {}) {
  const ws = makeFakeWsFactory();
  const udps = [];
  const clock = makeClock();
  const events = [];
  const conn = new VoiceConnection({
    token: TOKEN,
    selfId: SELF,
    apiBase: 'http://127.0.0.1:1',
    gatewayUrl: 'wss://fake.gateway/?v=10',
    onEvent: (e) => events.push(e),
    WebSocket: ws.FakeWebSocket,
    createSocket: () => { const u = makeFakeUdp(); udps.push(u); return u; },
    loadOpus: () => { const OpusScript = require('opusscript'); return new OpusScript(48000, 1, OpusScript.Application.VOIP); },
    now: () => 0,
    schedule: clock.schedule,
    ...overrides,
  });
  return { conn, ws, udps, clock, events };
}

// A 44-byte RIFF/WAVE header + PCM body, for the WAV pipeline tests.
function makeTestWav({ sampleRate = 48000, channels = 1, bits = 16, samples = 4800 } = {}) {
  const bytes = bits / 8;
  const data = Buffer.alloc(samples * channels * bytes);
  for (let i = 0; i < samples * channels; i++) {
    const v = Math.round(12000 * Math.sin(i / 7));
    if (bits === 8) data.writeUInt8(Math.max(0, Math.min(255, Math.round(v / 256) + 128)), i);
    else if (bits === 24) data.writeIntLE(v, i * 3, 3);
    else if (bits === 32) data.writeInt32LE(v * 65536, i * 4);
    else data.writeInt16LE(v, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + data.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bytes, 28); header.writeUInt16LE(channels * bits, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36); header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// A discovery reply: type=2, ssrc, NUL-terminated ip, port BE.
function makeDiscoveryResponse(ip = '192.168.1.50', port = 50004, ssrc = 987654) {
  const ipBuf = Buffer.from(ip, 'utf8');
  const buf = Buffer.alloc(8 + ipBuf.length + 1 + 2);
  buf.writeUInt16BE(2, 0);
  buf.writeUInt32BE(ssrc >>> 0, 2);
  ipBuf.copy(buf, 8);
  buf.writeUInt16BE(port, 8 + ipBuf.length + 1);
  return buf;
}

// Decrypt one encrypted RTP packet back to its Opus frame (the inverse of
// encryptAudioPacket, per mode).
function decryptPacket(mode, key, packet) {
  const nacl = require('tweetnacl');
  const { createDecipheriv } = require('node:crypto');
  const header = packet.subarray(0, 12);
  switch (mode) {
    case 'xsalsa20_poly1305': {
      const nonce = Buffer.alloc(24);
      header.copy(nonce, 0, 0, 12);
      return Buffer.from(nacl.secretbox.open(packet.subarray(12), nonce, key));
    }
    case 'xsalsa20_poly1305_suffix': {
      const nonce = packet.subarray(packet.length - 24);
      return Buffer.from(nacl.secretbox.open(packet.subarray(12, packet.length - 24), nonce, key));
    }
    case 'xsalsa20_poly1305_lite': {
      const counter = packet.subarray(packet.length - 4);
      const nonce = Buffer.alloc(24);
      counter.copy(nonce, 0, 0, 4);
      return Buffer.from(nacl.secretbox.open(packet.subarray(12, packet.length - 4), nonce, key));
    }
    case 'aead_xchacha20_poly1305_rtpsize':
    case 'aead_aes256_gcm_rtpsize': {
      const suffix = packet.subarray(packet.length - 4);
      const body = packet.subarray(12, packet.length - 4);
      let decipher;
      if (mode === 'aead_xchacha20_poly1305_rtpsize') {
        // Mirror encryptAudioPacket: 24-byte nonce (counter + zeros) split by
        // HChaCha20 into a subkey + 12-byte RFC 8439 subnonce.
        const nonce = Buffer.alloc(24);
        suffix.copy(nonce, 0, 0, 4);
        const subkey = hchacha20(key, nonce.subarray(0, 16));
        const subnonce = Buffer.concat([Buffer.alloc(4), nonce.subarray(16, 24)]);
        decipher = createDecipheriv('chacha20-poly1305', subkey, subnonce);
      } else {
        const nonce = Buffer.alloc(12);
        suffix.copy(nonce, 0, 0, 4);
        decipher = createDecipheriv('aes-256-gcm', key, nonce);
      }
      decipher.setAAD(header);
      decipher.setAuthTag(body.subarray(body.length - 16));
      return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
    }
    default: throw new Error('unknown mode ' + mode);
  }
}

// Drive the main+voice gateway handshake up to a given stop point with fakes.
async function handshake(conn, ws, udps, { channelId = 'vc1', guildId = 'g1', modes = ['aead_xchacha20_poly1305_rtpsize'] } = {}) {
  await conn.join({ channelId, guildId });
  const main = ws.instances[0];
  main.feed({ op: 10, d: { heartbeat_interval: 45000 } });
  main.feed({ op: 0, t: 'READY', s: 1, d: {} });
  main.feed({ op: 0, t: 'VOICE_STATE_UPDATE', s: 2, d: { user_id: SELF, channel_id: channelId, session_id: 'sess1' } });
  main.feed({ op: 0, t: 'VOICE_SERVER_UPDATE', s: 3, d: { token: 'vtok', endpoint: channelId + '.voice.discord.media' } });
  const voice = ws.instances[1];
  voice.open();
  voice.feed({ op: 8, d: { heartbeat_interval: 40000 } });
  voice.feed({ op: 2, d: { ip: '162.128.1.1', port: 50004, ssrc: 987654, modes } });
  udps[0].fireMessage(makeDiscoveryResponse('192.168.1.50', 50004));
  voice.feed({ op: 4, d: { mode: modes[0], secret_key: Array.from(KEY) } });
  return { main, voice };
}

// -------------------------------------------------------------------- checks
await T('чистые билдеры: discovery, keep-alive, RTP-заголовок, выбор режима', () => {
  const disc = makeDiscoveryPacket(123456);
  const ka = makeKeepalivePacket(7);
  const hdr = buildRtpHeader({ sequence: 4660, timestamp: 123456789, ssrc: 987654 });
  return (
    disc.length === 74 && disc.readUInt16BE(0) === 1 && disc.readUInt16BE(2) === 70 && disc.readUInt32BE(4) === 123456 &&
    ka.length === 8 && ka.readUInt32LE(0) === 7 &&
    hdr.length === 12 && hdr[0] === 0x80 && hdr[1] === 121 &&
    hdr.readUInt16BE(2) === 4660 && hdr.readUInt32BE(4) === 123456789 && hdr.readUInt32BE(8) === 987654 &&
    pickMode(['xsalsa20_poly1305', 'aead_xchacha20_poly1305_rtpsize']) === 'aead_xchacha20_poly1305_rtpsize' &&
    pickMode(['xsalsa20_poly1305_lite', 'weird']) === 'xsalsa20_poly1305_lite' &&
    pickMode(['weird']) === 'weird' &&
    pickMode([]) === 'xsalsa20_poly1305'
  ) || 'builders';
});

await T('parseDiscoveryResponse читает ip/port и отвергает мусор', () => {
  const good = parseDiscoveryResponse(makeDiscoveryResponse('192.168.1.50', 50004));
  return (
    good && good.ip === '192.168.1.50' && good.port === 50004 &&
    parseDiscoveryResponse(makeDiscoveryResponse('10.0.0.8', 1, 1)).port === 1 &&
    parseDiscoveryResponse(Buffer.from('garbage-packet')) === null &&
    parseDiscoveryResponse(Buffer.alloc(4)) === null &&
    parseDiscoveryResponse(makeDiscoveryResponse('not-an-ip', 1)) === null
  ) || 'discovery-response';
});

await T('toSecretKey принимает массив чисел, base64-строку и Buffer', () => {
  const arr = Array.from(KEY);
  const b64 = KEY.toString('base64');
  let threw = false;
  try { toSecretKey(42); } catch { threw = true; }
  return (
    toSecretKey(arr).equals(KEY) && toSecretKey(b64).equals(KEY) && toSecretKey(KEY).equals(KEY) && threw
  ) || 'secret-key';
});

await T('encryptAudioPacket: все пять режимов шифруются и расшифровываются в круг', () => {
  const header = buildRtpHeader({ sequence: 1, timestamp: 960, ssrc: 987654 });
  const payload = Buffer.from('opus-ish payload for the round trip test, yeah!!');
  const modes = ['xsalsa20_poly1305', 'xsalsa20_poly1305_suffix', 'xsalsa20_poly1305_lite', 'aead_xchacha20_poly1305_rtpsize', 'aead_aes256_gcm_rtpsize'];
  for (const mode of modes) {
    const packet = encryptAudioPacket({ mode, key: KEY, header, payload, counter: 5, random: (n) => Buffer.alloc(n, 9) });
    if (packet.subarray(0, 12).compare(header) !== 0) return 'header mismatch: ' + mode;
    const back = decryptPacket(mode, KEY, packet);
    if (!back || !back.equals(payload)) return 'payload mismatch: ' + mode;
  }
  // Known-answer checks pin the XChaCha20 composition to draft-irtf-cfrg-xchacha-03
  // (§2.2.1 HChaCha20, §A.3.1 AEAD_XCHACHA20_POLY1305) — a round trip alone
  // cannot catch a consistently wrong subkey derivation.
  const hck = hchacha20(
    Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex'),
    Buffer.from('000000090000004a0000000031415927', 'hex'),
  );
  if (hck.toString('hex') !== '82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc') return 'hchacha20 KAT: ' + hck.toString('hex');
  const { createCipheriv } = require('node:crypto');
  const aeadKey = Buffer.from('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f', 'hex');
  const aeadNonce = Buffer.from('404142434445464748494a4b4c4d4e4f5051525354555657', 'hex');
  const aeadCipher = createCipheriv(
    'chacha20-poly1305',
    hchacha20(aeadKey, aeadNonce.subarray(0, 16)),
    Buffer.concat([Buffer.alloc(4), aeadNonce.subarray(16, 24)]),
  );
  aeadCipher.setAAD(Buffer.from('50515253c0c1c2c3c4c5c6c7', 'hex'));
  const aeadCt = Buffer.concat([
    aeadCipher.update(Buffer.from("Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.", 'utf8')),
    aeadCipher.final(),
  ]);
  const expectCt = [
    'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb',
    '731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452',
    '2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9',
    '21f9664c97637da9768812f615c68b13b52e',
  ].join('');
  if (aeadCt.toString('hex') !== expectCt) return 'xchacha AEAD KAT ct: ' + aeadCt.toString('hex');
  if (aeadCipher.getAuthTag().toString('hex') !== 'c0875924c1c7987947deafd8780acf49') return 'xchacha AEAD KAT tag: ' + aeadCipher.getAuthTag().toString('hex');
  return true;
});

await T('parseWav/toMono48k/splitFrames: 44.1k стерео → 48k моно → кадры 20 мс', () => {
  const parsed = parseWav(makeTestWav({ sampleRate: 44100, channels: 2, samples: 4500 }));
  if (parsed.sampleRate !== 44100 || parsed.channels !== 2 || parsed.bits !== 16 || parsed.pcm.length !== 4500 * 2) return 'parse: ' + JSON.stringify({ sr: parsed.sampleRate, ch: parsed.channels, bits: parsed.bits, n: parsed.pcm.length });
  const mono = toMono48k(parsed);
  // 4500 samples @44.1k -> at 48k: floor(4500 / (44100/48000)) = 4898 samples
  const expect = Math.floor(4500 / (44100 / 48000));
  if (mono.length !== expect) return 'resample: ' + mono.length + ' != ' + expect;
  const frames = splitFrames(mono);
  const expectFrames = Math.ceil(expect / 960);
  if (frames.length !== expectFrames) return 'frames: ' + frames.length + ' != ' + expectFrames;
  for (const f of frames) if (f.length !== 1920) return 'frame size ' + f.length;
  // The last frame is zero-padded: 4898 = 5*960 + 98 -> bytes past 98 samples are zero.
  const tail = frames[frames.length - 1].subarray(98 * 2);
  if (!tail.every((b) => b === 0)) return 'tail padding';
  return true;
});

await T('normalizePcm: убирает DC-смещение, нормализует пик, тишина как есть', () => {
  // 1) Сигнал с DC-смещением: база 8000, амплитуда 2000 → пик 2000 после снятия DC.
  const input = new Int16Array([10000, 6000, 10000, 6000]);
  const out = normalizePcm(input);
  let peak = 0, sum = 0;
  for (const v of out) { peak = Math.max(peak, Math.abs(v)); sum += v; }
  if (peak !== 28000) return 'peak ' + peak + ' != 28000';                // нормализован к targetPeak
  if (Math.abs(sum / out.length) > 1) return 'mean ' + (sum / out.length); // DC снято
  if (input[0] !== 10000 || input[3] !== 6000) return 'input mutated';     // возвращает новый массив
  // 2) Тишина проходит без изменений.
  const silent = new Int16Array([0, 0, 0]);
  const sOut = normalizePcm(silent);
  if (sOut.length !== 3 || sOut[0] !== 0 || sOut[2] !== 0) return 'silence not passthrough';
  // 3) Клиппинг: targetPeak выше диапазона int16 обрезается до [-32768, 32767].
  const loud = new Int16Array([30000, -30000]);
  const lOut = normalizePcm(loud, 40000);
  if (lOut[0] !== 32767 || lOut[1] !== -32768) return 'clamp ' + lOut[0] + '/' + lOut[1];
  return true;
});

await T('parseWav отвергает не-WAV и битые заголовки', () => {
  const errs = [];
  try { parseWav(Buffer.from('not a wav file at all!!')); } catch (e) { errs.push(String(e.message)); }
  const junk = Buffer.alloc(52);
  junk.write('RIFF', 0); junk.writeUInt32LE(44, 4); junk.write('WAVE', 8);
  junk.write('JUNK', 12); junk.writeUInt32LE(32, 16);
  try { parseWav(junk); } catch (e) { errs.push(String(e.message)); }
  return (errs.length === 2 && /not a RIFF\/WAVE/.test(errs[0]) && /no fmt chunk/.test(errs[1])) || errs;
});

await T('конвейер синтеза: настоящий сайдкар Astra → WAV → 48k моно → Opus-кадры', async () => {
  const shimMod = await import(pathToFileURL(resolvePath(HERE, '..', '..', 'astra-ref', 'voice', 'astra-tts.mjs')).href);
  const shim = await shimMod.startShim(0);
  let launched = null;
  try {
    launched = await shimMod.launchSidecar(shim.port);
    const wav = await shimMod.synthesize('Voice self-test. One two three.', { port: launched.capabilityPort, deadlineMs: 60000 });
    const parsed = parseWav(wav);
    const pcm = normalizePcm(toMono48k(parsed));
    const frames = splitFrames(pcm);
    const opus = loadOpusDefault();
    let encoded = 0;
    try {
      for (const f of frames) {
        const enc = opus.encode(f, 960);
        if (enc && enc.length > 0) encoded += 1;
      }
    } finally { if (typeof opus.delete === 'function') opus.delete(); }
    return (
      wav.length > 1000 && parsed.sampleRate > 0 && parsed.pcm.length > 0 &&
      pcm.length > 0 && frames.length >= 2 && encoded === frames.length
    ) || { bytes: wav.length, sampleRate: parsed.sampleRate, channels: parsed.channels, pcm: pcm.length, frames: frames.length, encoded };
  } finally {
    try { if (launched) launched.proc.kill(); } catch {}
    try { await shim.close(); } catch {}
  }
});

await T('VoiceConnection: полный handshake join → ready (фейковые WS/UDP/часы)', async () => {
  const { conn, ws, udps, events } = makeVoiceConn();
  await conn.join({ channelId: 'vc1', guildId: 'g1' });
  if (conn.state !== 'main' || ws.instances.length !== 1) return 'connect: ' + conn.state + '/' + ws.instances.length;
  const main = ws.instances[0];
  if (main.url !== 'wss://fake.gateway/?v=10') return 'main url ' + main.url;
  main.feed({ op: 10, d: { heartbeat_interval: 45000 } });
  const ident = main.sent.find((m) => m.op === 2);
  if (!ident || ident.d.token !== TOKEN || ident.d.intents !== 129) return 'identify: ' + JSON.stringify(ident);
  main.feed({ op: 0, t: 'READY', s: 1, d: {} });
  const stateUpd = main.sent.find((m) => m.op === 4);
  if (!stateUpd || stateUpd.d.guild_id !== 'g1' || stateUpd.d.channel_id !== 'vc1') return 'state update: ' + JSON.stringify(stateUpd);
  main.feed({ op: 0, t: 'VOICE_STATE_UPDATE', s: 2, d: { user_id: SELF, channel_id: 'vc1', session_id: 'sess1' } });
  main.feed({ op: 0, t: 'VOICE_SERVER_UPDATE', s: 3, d: { token: 'vtok', endpoint: 'vc1.voice.discord.media' } });
  if (ws.instances.length !== 2) return 'voice ws not created';
  const voice = ws.instances[1];
  if (voice.url !== 'wss://vc1.voice.discord.media?v=8') return 'voice url ' + voice.url;
  voice.open();
  const vIdent = voice.sent.find((m) => m.op === 0);
  if (!vIdent || vIdent.d.server_id !== 'g1' || vIdent.d.user_id !== SELF || vIdent.d.session_id !== 'sess1' || vIdent.d.token !== 'vtok') return 'voice identify: ' + JSON.stringify(vIdent);
  voice.feed({ op: 8, d: { heartbeat_interval: 40000 } });
  voice.feed({ op: 2, d: { ip: '162.128.1.1', port: 50004, ssrc: 987654, modes: ['aead_xchacha20_poly1305_rtpsize', 'xsalsa20_poly1305'] } });
  if (udps.length !== 1) return 'udp not created';
  const disc = udps[0].sent.find((s) => s.buf.length === 74);
  if (!disc || disc.buf.readUInt32BE(4) !== 987654 || disc.port !== 50004 || disc.address !== '162.128.1.1') return 'discovery send: ' + JSON.stringify(disc && { len: disc.buf.length, port: disc.port, addr: disc.address });
  udps[0].fireMessage(makeDiscoveryResponse('192.168.1.50', 50004));
  const sel = voice.sent.find((m) => m.op === 1);
  if (!sel || sel.d.protocol !== 'udp' || sel.d.data.address !== '192.168.1.50' || sel.d.data.port !== 50004 || sel.d.data.mode !== 'aead_xchacha20_poly1305_rtpsize') return 'select protocol: ' + JSON.stringify(sel);
  voice.feed({ op: 4, d: { mode: 'aead_xchacha20_poly1305_rtpsize', secret_key: Array.from(KEY) } });
  const ready = events.find((e) => e.event === 'voice_ready');
  if (conn.state !== 'ready' || !ready || ready.ssrc !== 987654 || ready.mode !== 'aead_xchacha20_poly1305_rtpsize' || ready.channelId !== 'vc1' || ready.guildId !== 'g1' || ready.localIp !== '192.168.1.50' || ready.localPort !== 50004) return 'ready: ' + conn.state + ' ' + JSON.stringify(ready);
  return true;
});

await T('VoiceConnection: speak проигрывает RTP-кадры и даёт speech_started/done', async () => {
  const { conn, ws, udps, clock, events } = makeVoiceConn();
  await handshake(conn, ws, udps);
  // 4800 samples @48k mono = 100 ms = 5 frames of 20 ms.
  conn.speak({ id: 'spk1', wavBase64: makeTestWav({ samples: 4800 }).toString('base64') });
  const started = events.find((e) => e.event === 'speech_started');
  if (!started || started.id !== 'spk1') return 'started: ' + JSON.stringify(started);
  const drained = await clock.drainUntil(
    () => events.some((e) => e.event === 'speech_done'),
    300,
    () => {
      // ACK every heartbeat beat the drain triggers, so zombie detection
      // (no ack -> reconnect) does not tear the connection down mid-playback.
      const main = ws.instances[0];
      const voice = ws.instances[1];
      if (main && !main.closed) main.feed({ op: 11 });
      if (voice && !voice.closed) voice.feed({ op: 6 });
    },
  );
  const fin = events.find((e) => e.event === 'speech_done');
  if (!drained || !fin || fin.id !== 'spk1' || fin.frames !== 5 || fin.durationMs !== 100) return 'done: ' + JSON.stringify(fin) + ' drained=' + drained;
  const speakings = ws.instances[1].sent.filter((m) => m.op === 5).map((m) => m.d.speaking);
  if (speakings.length !== 2 || speakings[0] !== 1 || speakings[1] !== 0) return 'speaking flags: ' + JSON.stringify(speakings);
  // RTP stream: 1 join keepalive silence + 5 audio frames + 3 silent tail frames.
  const rtp = udps[0].sent.filter((s) => s.buf[0] === 0x80 && s.buf[1] === 121);
  if (rtp.length !== 9) return 'rtp count ' + rtp.length;
  const seq0 = rtp[0].buf.readUInt16BE(2);
  const ts0 = rtp[0].buf.readUInt32BE(4);
  const opus = loadOpusDefault();
  try {
    for (let i = 0; i < rtp.length; i++) {
      const h = rtp[i].buf;
      if (h.readUInt16BE(2) !== ((seq0 + i) & 0xffff)) return 'seq at ' + i;
      if (h.readUInt32BE(4) !== ((ts0 + i * 960) >>> 0)) return 'ts at ' + i;
      if (h.readUInt32BE(8) !== 987654) return 'ssrc at ' + i;
      const payload = decryptPacket('aead_xchacha20_poly1305_rtpsize', KEY, h);
      const pcm = opus.decode(payload, 960);
      if (!pcm || pcm.length !== 1920) return 'decode at ' + i + ': ' + (pcm ? pcm.length : 'null');
    }
  } finally { opus.delete(); }
  return true;
});

await T('VoiceConnection: guard-ошибки (нет токена, канала, WAV, speak до join)', async () => {
  const bare = new VoiceConnection({ onEvent: () => {} });
  let e1 = '', e2 = '', e3 = '', e4 = '';
  try { await bare.arm({}); } catch (e) { e1 = String(e.message); }
  const { conn } = makeVoiceConn();
  try { await conn.join({}); } catch (e) { e2 = String(e.message); }
  try { conn.speak({ id: 'x' }); } catch (e) { e3 = String(e.message); }
  try { conn.speak({ wavBase64: makeTestWav().toString('base64') }); } catch (e) { e4 = String(e.message); }
  return (
    /no token/.test(e1) &&
    /join needs a channelId/.test(e2) &&
    /speak needs wavBase64/.test(e3) &&
    /not in a voice channel yet/.test(e4)
  ) || { e1, e2, e3, e4 };
});

await T('VoiceConnection: фатальный close главного гейтвея → voice_lost + сброс', async () => {
  const { conn, ws, events } = makeVoiceConn();
  await conn.join({ channelId: 'vc2', guildId: 'g2' });
  const main = ws.instances[0];
  main.feed({ op: 10, d: { heartbeat_interval: 45000 } });
  main.close(4004);
  const lost = events.find((e) => e.event === 'voice_lost');
  return (
    lost && /fatal main gateway close code 4004/.test(lost.reason) &&
    conn.state === 'idle' && main.closed && conn.mainWs === null
  ) || { lost, state: conn.state };
});

await T('VoiceConnection: resumable close голосового гейтвея → voice_lost resumable', async () => {
  const { conn, ws, events } = makeVoiceConn();
  await conn.join({ channelId: 'vc3', guildId: 'g3' });
  const main = ws.instances[0];
  main.feed({ op: 10, d: { heartbeat_interval: 45000 } });
  main.feed({ op: 0, t: 'READY', s: 1, d: {} });
  main.feed({ op: 0, t: 'VOICE_STATE_UPDATE', s: 2, d: { user_id: SELF, channel_id: 'vc3', session_id: 'sess3' } });
  main.feed({ op: 0, t: 'VOICE_SERVER_UPDATE', s: 3, d: { token: 'vtok', endpoint: 'vc3.voice.discord.media' } });
  const voice = ws.instances[1];
  voice.close(4015);
  const lost = events.find((e) => e.event === 'voice_lost');
  return (
    lost && lost.resumable === true && /4015/.test(lost.reason) &&
    conn.state === 'idle' && voice.closed && conn.voiceWs === null
  ) || { lost, state: conn.state };
});

await T('VoiceConnection: таймаут IP discovery → voice_lost', async () => {
  const { conn, ws, udps, clock, events } = makeVoiceConn();
  await conn.join({ channelId: 'vc4', guildId: 'g4' });
  const main = ws.instances[0];
  main.feed({ op: 10, d: { heartbeat_interval: 45000 } });
  main.feed({ op: 0, t: 'READY', s: 1, d: {} });
  main.feed({ op: 0, t: 'VOICE_STATE_UPDATE', s: 2, d: { user_id: SELF, channel_id: 'vc4', session_id: 'sess4' } });
  main.feed({ op: 0, t: 'VOICE_SERVER_UPDATE', s: 3, d: { token: 'vtok', endpoint: 'vc4.voice.discord.media' } });
  const voice = ws.instances[1];
  voice.open();
  voice.feed({ op: 8, d: { heartbeat_interval: 40000 } });
  voice.feed({ op: 2, d: { ip: '162.128.1.1', port: 50004, ssrc: 555, modes: ['xsalsa20_poly1305'] } });
  // No discovery reply — let the 10 s timeout fire.
  const ok = await clock.drainUntil(() => events.some((e) => e.event === 'voice_lost' && /discovery timed out/.test(e.reason)));
  const lost = events.find((e) => e.event === 'voice_lost');
  return (ok && lost && conn.state === 'idle' && udps[0].closed) || { ok, lost, state: conn.state };
});

await T('дочерний процесс voice-helper: hello, leave, warn на мусор, exit 0', async () => {
  const child = spawn(process.execPath, [resolvePath(HERE, 'voice-helper.mjs')], {
    env: { ...process.env, DISCORD_TOKEN: TOKEN },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = [];
  child.stdout.on('data', (c) => {
    for (const l of String(c).split('\n')) {
      const t = l.trim();
      if (!t) continue;
      try { lines.push(JSON.parse(t)); } catch {}
    }
  });
  const exited = new Promise((res) => child.on('exit', (code) => res(code)));
  child.stdin.write(JSON.stringify({ cmd: 'leave' }) + '\n');
  const gotLeft = await until(() => lines.some((l) => l.event === 'voice_left'));
  child.stdin.write('not json at all\n');
  const gotWarn = await until(() => lines.some((l) => l.event === 'warn'));
  child.stdin.end();
  const code = await exited;
  return (
    gotLeft && gotWarn &&
    lines.some((l) => l.event === 'hello') &&
    lines.some((l) => l.event === 'warn' && /not JSON/.test(l.text)) &&
    code === 0
  ) || { lines, code };
});

// ---------------------------------------------------------------- DAVE (E2EE)
await T('DAVE: Identify (max_dave+channel_id) + DAVESession + проактивный key-package op26', async () => {
  const { conn, ws, udps } = makeVoiceConn();
  await handshake(conn, ws, udps, { channelId: '1543695951041011887', guildId: '1543695949862277150' });
  const voice = ws.instances[1];
  const identify = voice.sent.find((m) => m && m.op === 0);
  if (!identify) return 'no identify sent';
  if (!(identify.d && identify.d.max_dave_protocol_version >= 1)) return 'missing max_dave_protocol_version: ' + JSON.stringify(identify.d);
  if (identify.d.channel_id !== '1543695951041011887') return 'missing channel_id in identify: ' + JSON.stringify(identify.d);
  const s = conn.daveSession;
  if (!s) return 'daveSession not created';
  if (typeof s.encryptOpus !== 'function' || typeof s.getSerializedKeyPackage !== 'function') return 'daveSession methods missing';
  if (!(s.protocolVersion >= 1)) return 'protocolVersion ' + s.protocolVersion;
  // The client must initiate the MLS join itself: the key package (op 26) goes out
  // right after the session description, without waiting for an op25 from the gateway.
  const keyPkg = voice.sent.find((m) => Buffer.isBuffer(m) && m.length > 1 && m.readUInt8(0) === 26);
  if (!keyPkg) return 'no proactive key-package (op26) after session description';
  if (!conn.daveInitiated) return 'daveInitiated flag not set';
  return true;
});

await T('DAVE: бинарный диспетчер op25/27/29/30 → методы davey + ответы op26/28/23', async () => {
  const { conn, ws, udps } = makeVoiceConn();
  await handshake(conn, ws, udps);
  const voice = ws.instances[1];
  const calls = { ext: 0, kp: 0, proposals: 0, commit: 0, welcome: 0 };
  conn.daveSession = {
    protocolVersion: 1,
    canEncrypt: false,
    setExternalSender: () => { calls.ext += 1; },
    getSerializedKeyPackage: () => { calls.kp += 1; return Buffer.from('kp-bytes'); },
    processProposals: () => { calls.proposals += 1; return { commit: Buffer.from('c'), welcome: Buffer.from('w') }; },
    processCommit: () => { calls.commit += 1; return true; },
    processWelcome: () => { calls.welcome += 1; },
    prepareTransition: () => {},
    executeTransition: () => {},
  };
  conn.daveVersion = 1;
  const frame = (opcode, payload) => {
    const b = Buffer.alloc(3 + payload.length);
    b.writeUInt16BE(7, 0); b.writeUInt8(opcode, 2); payload.copy(b, 3);
    return b;
  };
  const tid = Buffer.alloc(2); tid.writeUInt16BE(3, 0);
  voice.feedBinary(frame(25, Buffer.from('ext')));
  voice.feedBinary(frame(27, Buffer.concat([Buffer.from([0]), Buffer.from('props')])));
  voice.feedBinary(frame(29, Buffer.concat([tid, Buffer.from('commit-msg')])));
  voice.feedBinary(frame(30, Buffer.concat([tid, Buffer.from('welcome-msg')])));
  const binary = voice.sent.filter((m) => Buffer.isBuffer(m));
  const op26 = binary.find((b) => b.readUInt8(0) === 26);
  const op28 = binary.find((b) => b.readUInt8(0) === 28);
  const op23 = voice.sent.find((m) => m && m.op === 23);
  return (
    calls.ext === 1 && calls.kp === 1 && calls.proposals === 1 && calls.commit === 1 && calls.welcome === 1 &&
    !!op26 && !!op28 && !!op23
  ) || { calls, binary: binary.length, op23: !!op23 };
});

await T('DAVE: sendRtpFrame оборачивает Opus-кадр в encryptOpus при canEncrypt', async () => {
  const { conn, ws, udps } = makeVoiceConn();
  await handshake(conn, ws, udps);
  let encryptCalls = 0;
  conn.daveSession = {
    canEncrypt: true,
    encryptOpus: (f) => { encryptCalls += 1; return Buffer.concat([Buffer.from('E2EE'), f]); },
  };
  conn.daveVersion = 1; // DAVE active — same pattern as the dispatcher test above
  udps[0].sent.length = 0;
  conn.sendRtpFrame(Buffer.from('opus-frame-bytes'));
  if (encryptCalls !== 1) return 'encryptOpus calls ' + encryptCalls;
  const pkt = udps[0].sent[0];
  if (!pkt) return 'no udp packet sent';
  const payload = decryptPacket(conn.mode, conn.secretKey, pkt.buf);
  if (!payload.subarray(0, 4).equals(Buffer.from('E2EE'))) return 'payload not E2EE-wrapped';
  return true;
});

// ---------------------------------------------------------------------- итог
let failed = 0;
for (const [label, ok, detail] of results) {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (detail ? '  ' + detail : ''));
  if (!ok) failed += 1;
}
console.log('итог голосовой самопроверки: ' + (results.length - failed) + '/' + results.length + ' — ' + (failed === 0 ? 'чисто' : 'есть провалы'));
process.exit(failed === 0 ? 0 : 1);