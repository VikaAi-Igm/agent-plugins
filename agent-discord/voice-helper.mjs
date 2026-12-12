// agent-discord voice helper — one process, NDJSON both ways (same shape as
// gateway-helper.mjs). This child owns everything below the plugin's REST
// layer for voice: its own main gateway connection (voice state handshake),
// the voice gateway, IP discovery, WAV -> 48 kHz mono PCM -> Opus 20 ms
// frames, and the encrypted RTP stream over UDP.
//
// stdin: one control line (JSON) per command:
//   {"cmd":"arm","token"?,"selfId"?}        — arm the helper (token falls back
//                                             to DISCORD_TOKEN env)
//   {"cmd":"join","channelId","guildId"?}   — join a voice channel (guildId is
//                                             resolved via REST when missing)
//   {"cmd":"speak","id","wavBase64"}        — play a 16-bit PCM WAV as speech
//   {"cmd":"leave"}                         — leave the channel and reset
// stdin close => clean shutdown, exit 0.
//
// stdout: event lines (JSON), one per object:
//   {"event":"hello","nodeVersion":...}
//   {"event":"voice_state","stage":...}     — handshake progress
//   {"event":"voice_ready","channelId","guildId","ssrc","mode","endpoint",
//    "localIp","localPort"}
//   {"event":"speech_started","id"}
//   {"event":"speech_done","id","frames","durationMs"}
//   {"event":"speech_failed","id","error"}
//   {"event":"voice_left"}
//   {"event":"voice_lost","reason"}
//   {"event":"warn","text":...}
//
// Wire formats below were verified against @discordjs/voice 0.19.x and the
// discord-api-types voice v4 payload definitions:
//   voice WS opcodes: Identify=0, SelectProtocol=1, Ready=2, Heartbeat=3,
//     SessionDescription=4, Speaking=5, HeartbeatAck=6, Resume=7, Hello=8
//   RTP header: [0]=0x80, [1]=121 (Opus payload type), sequence uint16 BE @2,
//     timestamp uint32 BE @4 (+960 per 20 ms frame), ssrc uint32 BE @8
//   IP discovery: 74-byte request (type=1, length=70, ssrc); response type=2,
//     ip = bytes 8..NUL, port = last 2 bytes BE
//   keep-alive: 8-byte packet, counter uint32 LE, every 5000 ms
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import dgram from 'node:dgram';

const require = createRequire(import.meta.url);

// DAVE (Discord Audio Video End-to-End encryption) — MLS-based E2EE that Discord
// requires for voice channels since March 2026. The native module is loaded lazily
// so a missing/broken build surfaces as a clear warning instead of a crash.
let _daveyModule;
function loadDavey() {
  if (!_daveyModule) _daveyModule = require('@snazzah/davey');
  return _daveyModule;
}

const API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10';
const GATEWAY_URL = process.env.DISCORD_GATEWAY_URL || 'wss://gateway.discord.gg/?v=10';
// GUILDS (1<<0) | GUILD_VOICE_STATES (1<<7): the minimum set for the voice
// handshake (state update in, VOICE_SERVER_UPDATE out).
const VOICE_INTENTS = (1 << 0) | (1 << 7);
// Hard cap on one speak line (base64 WAV). 24 MiB of base64 is ~18 MiB of WAV
// (~3 minutes at 48 kHz mono 16-bit) — far above any realistic TTS utterance.
const MAX_SPEAK_LINE = 24 * 1024 * 1024;
const MAX_CONTROL_LINE = 1024 * 1024;
// Encryption modes in preference order; the first one the voice gateway's
// Ready payload offers wins. The legacy xsalsa20 trio predates the DAVE-era
// rtpsize modes but is still offered on some sessions, so all five are known.
const MODE_PREFERENCE = [
  'aead_xchacha20_poly1305_rtpsize',
  'aead_aes256_gcm_rtpsize',
  'xsalsa20_poly1305',
  'xsalsa20_poly1305_suffix',
  'xsalsa20_poly1305_lite',
];
const FRAME_MS = 20;
const FRAME_SAMPLES = 48000 * FRAME_MS / 1000; // 960 samples per channel
const TAIL_SILENT_FRAMES = 3;                  // 60 ms of silence so the tail does not clip
const SILENCE_OPUS_FRAME = Buffer.from([0xf8, 0xff, 0xfe]); // minimal valid opus silence packet (dysnomia's SILENCE_FRAME)
const IDLE_KEEPALIVE_MS = 5000;                // idle media keepalive cadence — well under the observed ~13 s drop

// --- pure helpers (exported for the selftest) -------------------------------

function out(obj) { process.stdout.write(JSON.stringify(obj) + '\n'); }

// Secret keys arrive as JSON number arrays on current Discord; base64 strings
// were the old format and older libraries assumed them. Accept both.
export function toSecretKey(value) {
  if (Buffer.isBuffer(value)) return value;
  if (Array.isArray(value)) return Buffer.from(value);
  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'base64');
    if (buf.length === 32 || buf.length === 0) return buf;
    // Not plausible base64: treat the string itself as raw bytes.
    return Buffer.from(value, 'utf8');
  }
  throw new Error('secret_key has an unsupported wire type: ' + typeof value);
}

export function pickMode(offered) {
  const list = Array.isArray(offered) ? offered : [];
  for (const mode of MODE_PREFERENCE) if (list.includes(mode)) return mode;
  return list.length ? list[0] : 'xsalsa20_poly1305';
}

export function randomNBit(bits) { return Math.floor(Math.random() * 2 ** bits); }

// 74-byte IP discovery request: type=1, length=70, ssrc, zero padding.
export function makeDiscoveryPacket(ssrc) {
  const buf = Buffer.alloc(74);
  buf.writeUInt16BE(1, 0);
  buf.writeUInt16BE(70, 2);
  buf.writeUInt32BE(ssrc >>> 0, 4);
  return buf;
}

// Discovery response: type=2, then ssrc, NUL-terminated ip, port BE.
// Returns null for anything that is not a discovery reply.
export function parseDiscoveryResponse(buf) {
  if (!buf || buf.length < 10 || buf.readUInt16BE(0) !== 2) return null;
  const nul = buf.indexOf(0, 8);
  if (nul <= 8) return null;
  const ip = buf.subarray(8, nul).toString('utf8');
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return null;
  const port = buf.readUInt16BE(buf.length - 2);
  return { ip, port };
}

// 8-byte keep-alive packet: incrementing counter, uint32 LE.
export function makeKeepalivePacket(counter) {
  const buf = Buffer.alloc(8);
  buf.writeUInt32LE(counter >>> 0, 0);
  return buf;
}

// 12-byte RTP header for one Opus frame: V=2, no extension/padding/CSRC,
// payload type 121 (Opus — RFC 7587 / Discord standard), sequence/timestamp/ssrc
// big-endian.
export function buildRtpHeader({ sequence, timestamp, ssrc }) {
  const buf = Buffer.alloc(12);
  buf[0] = 0x80;
  buf[1] = 121;
  buf.writeUInt16BE(sequence & 0xffff, 2);
  buf.writeUInt32BE(timestamp >>> 0, 4);
  buf.writeUInt32BE(ssrc >>> 0, 8);
  return buf;
}

// HChaCha20 — the key-derivation half of XChaCha20 (draft-irtf-cfrg-xchacha).
// ChaCha state layout: 4 constant words, 8 key words, then 4 nonce words
// (no block counter). After 20 rounds the first and last rows of the state
// are concatenated (little-endian) into a 32-byte subkey. Node's crypto has
// no xchacha20-poly1305 cipher, so the AEAD xchacha mode builds on this.
export function hchacha20(key, nonce16) {
  if (key.length !== 32) throw new Error('hchacha20: key must be 32 bytes');
  if (nonce16.length !== 16) throw new Error('hchacha20: nonce must be 16 bytes');
  const s = new Uint32Array(16);
  s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574;
  for (let i = 0; i < 8; i++) s[4 + i] = key.readUInt32LE(i * 4);
  for (let i = 0; i < 4; i++) s[12 + i] = nonce16.readUInt32LE(i * 4);
  const x = s.slice();
  const rotl = (v, c) => ((v << c) | (v >>> (32 - c))) >>> 0;
  const quarter = (a, b, c, d) => {
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 16);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 12);
    x[a] = (x[a] + x[b]) >>> 0; x[d] = rotl(x[d] ^ x[a], 8);
    x[c] = (x[c] + x[d]) >>> 0; x[b] = rotl(x[b] ^ x[c], 7);
  };
  for (let i = 0; i < 10; i++) {
    quarter(0, 4, 8, 12); quarter(1, 5, 9, 13); quarter(2, 6, 10, 14); quarter(3, 7, 11, 15);
    quarter(0, 5, 10, 15); quarter(1, 6, 11, 12); quarter(2, 7, 8, 13); quarter(3, 4, 9, 14);
  }
  const out = Buffer.alloc(32);
  const words = [0, 1, 2, 3, 12, 13, 14, 15];
  for (let i = 0; i < 8; i++) out.writeUInt32LE(x[words[i]], i * 4);
  return out;
}

// Encrypt one Opus frame per mode and assemble the full UDP payload.
//   xsalsa20_poly1305      — tweetnacl secretbox, nonce = RTP header + 12 zeros
//   xsalsa20_poly1305_suffix — random 24-byte nonce appended as a suffix
//   xsalsa20_poly1305_lite — 24-byte nonce (4-byte counter + zeros), counter appended
//   aead_xchacha20_*       — XChaCha20-Poly1305: HChaCha20 subkey from the first
//                            16 nonce bytes + RFC 8439 ChaCha20-Poly1305 on the
//                            remaining 8 nonce bytes prefixed with 4 NUL bytes
//   aead_*_rtpsize         — Node AEAD cipher, AAD = RTP header, 4-byte
//                            counter prefix in a 12/24-byte nonce + suffix
// Returns the complete packet buffer.
export function encryptAudioPacket({ mode, key, header, payload, counter, random }) {
  const nacl = require('tweetnacl');
  const secretbox = (msg, nonce) => Buffer.from(nacl.secretbox(msg, nonce, key));
  switch (mode) {
    case 'xsalsa20_poly1305': {
      const nonce = Buffer.alloc(24);
      header.copy(nonce, 0, 0, 12);
      return Buffer.concat([header, secretbox(payload, nonce)]);
    }
    case 'xsalsa20_poly1305_suffix': {
      const nonce = random ? random(24) : nacl.randomBytes(24);
      return Buffer.concat([header, secretbox(payload, nonce), nonce]);
    }
    case 'xsalsa20_poly1305_lite': {
      // secretbox needs a 24-byte nonce: 4-byte counter + 20 zeros; the
      // 4-byte counter rides along as the packet suffix for the receiver.
      const nonce = Buffer.alloc(24);
      nonce.writeUInt32BE(counter >>> 0, 0);
      const suffix = Buffer.alloc(4);
      suffix.writeUInt32BE(counter >>> 0, 0);
      return Buffer.concat([header, secretbox(payload, nonce), suffix]);
    }
    case 'aead_xchacha20_poly1305_rtpsize': {
      const { createCipheriv } = require('node:crypto');
      const nonce = Buffer.alloc(24);
      nonce.writeUInt32BE(counter >>> 0, 0);
      // XChaCha20-Poly1305 (draft-irtf-cfrg-xchacha): HChaCha20 turns the
      // first 16 nonce bytes into a subkey, then RFC 8439 ChaCha20-Poly1305
      // runs on the remaining 8 nonce bytes prefixed with 4 NUL bytes.
      const subkey = hchacha20(key, nonce.subarray(0, 16));
      const subnonce = Buffer.concat([Buffer.alloc(4), nonce.subarray(16, 24)]);
      const cipher = createCipheriv('chacha20-poly1305', subkey, subnonce);
      cipher.setAAD(header);
      const suffix = Buffer.alloc(4);
      suffix.writeUInt32BE(counter >>> 0, 0);
      return Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag(), suffix]);
    }
    case 'aead_aes256_gcm_rtpsize': {
      const { createCipheriv } = require('node:crypto');
      const nonce = Buffer.alloc(12);
      nonce.writeUInt32BE(counter >>> 0, 0);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      cipher.setAAD(header);
      const suffix = Buffer.alloc(4);
      suffix.writeUInt32BE(counter >>> 0, 0);
      return Buffer.concat([header, cipher.update(payload), cipher.final(), cipher.getAuthTag(), suffix]);
    }
    default:
      throw new Error('unsupported encryption mode: ' + mode);
  }
}

// Parse a RIFF/WAVE buffer into { sampleRate, channels, bits, pcm: Int16Array }.
// Integer PCM (8/16/24/32-bit) and IEEE float are normalized to 16-bit; other
// encodings (ADPCM etc.) are rejected with a clear error.
export function parseWav(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file');
  }
  let pos = 12;
  let fmt = null;
  let data = null;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = buf.subarray(pos + 8, pos + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        bits: body.readUInt16LE(14),
      };
      // WAVE_FORMAT_EXTENSIBLE (0xFFFE): the real format hides in the GUID.
      if (fmt.format === 0xfffe && size >= 26) fmt.format = body.readUInt16LE(16);
    } else if (id === 'data') {
      data = body;
    }
    pos += 8 + size + (size % 2); // chunks are word-aligned
  }
  if (!fmt) throw new Error('WAV has no fmt chunk');
  if (!data || !data.length) throw new Error('WAV has no data chunk');
  if (![0x0001, 0x0003, 0xfffe].includes(fmt.format)) {
    throw new Error('unsupported WAV format tag 0x' + fmt.format.toString(16) + ' (need PCM or IEEE float)');
  }
  if (!fmt.channels || !fmt.sampleRate) throw new Error('WAV fmt chunk is missing channels or sample rate');
  const float = fmt.format === 0x0003;
  const samples = new Int16Array(data.length * 8 / fmt.bits);
  for (let i = 0; i < samples.length; i++) {
    let v;
    if (float) {
      v = fmt.bits === 32 ? data.readFloatLE(i * 4) : data.readDoubleLE(i * 8);
      v = Math.max(-1, Math.min(1, v)) * 32767;
    } else if (fmt.bits === 8) {
      v = (data[i] - 128) * 256; // 8-bit WAV is unsigned
    } else if (fmt.bits === 16) {
      v = data.readInt16LE(i * 2);
    } else if (fmt.bits === 24) {
      v = data.readIntLE(i * 3, 3) >> 8; // sign-extend 24 -> 16 by dropping the low byte
    } else if (fmt.bits === 32) {
      v = data.readInt32LE(i * 4) >> 16;
    } else {
      throw new Error('unsupported bit depth ' + fmt.bits);
    }
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(v)));
  }
  return { sampleRate: fmt.sampleRate, channels: fmt.channels, bits: fmt.bits, pcm: samples };
}

// Mix down to mono and resample to 48 kHz. Already-48k mono input passes
// through untouched. Returns a fresh Int16Array.
//
// Resampling uses a windowed-sinc (Blackman) fractional-interpolation kernel:
// plain linear interpolation leaves strong imaging artifacts in the 8-14 kHz
// range, which reads as a hoarse "bad radio" quality on the far end.
const RESAMPLE_TAPS = 24;
const RESAMPLE_WINDOW = 12;
const resampleKernelCache = new Map();

function resampleWeights(ratio, frac) {
  // Sinc cutoff: the kernel sinc(f·d) passes |ν| < f/2 cycles per source
  // sample. Upsampling (ratio ≤ 1) must keep the whole source band up to
  // 0.5 cyc/sample (its Nyquist) → f = 1; downsampling (ratio > 1) must cut
  // at the output Nyquist in source-sample units → f = 1/ratio. The previous
  // f = 0.5/max(1,ratio) low-passed everything at ~11 kHz — the muffled
  // "bad radio" hoarseness. Normalising the taps to sum to 1 gives unity DC
  // gain at every interpolation phase, so no amplitude warble is added.
  const f = 1 / Math.max(1, ratio);
  const key = ratio + '|' + Math.round(frac * 1e6);
  let w = resampleKernelCache.get(key);
  if (w) return w;
  w = new Float64Array(RESAMPLE_TAPS);
  const lead = RESAMPLE_TAPS / 2 - 1; // first tap sits at lo - lead
  let sum = 0;
  for (let j = 0; j < RESAMPLE_TAPS; j++) {
    const d = frac + lead - j; // tap distance from the interpolation point
    const fd = f * d;
    const s = fd === 0 ? 1 : Math.sin(Math.PI * fd) / (Math.PI * fd);
    w[j] = s * (0.42 + 0.5 * Math.cos(Math.PI * d / RESAMPLE_WINDOW) + 0.08 * Math.cos(2 * Math.PI * d / RESAMPLE_WINDOW));
    sum += w[j];
  }
  if (sum !== 0) for (let j = 0; j < RESAMPLE_TAPS; j++) w[j] /= sum;
  resampleKernelCache.set(key, w);
  return w;
}

export function toMono48k({ sampleRate, channels, pcm }) {
  let mono = pcm;
  if (channels > 1) {
    mono = new Int16Array(pcm.length / channels);
    for (let i = 0; i < mono.length; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += pcm[i * channels + c];
      mono[i] = Math.round(sum / channels);
    }
  }
  if (sampleRate === 48000) return mono;
  const ratio = sampleRate / 48000;
  const outLen = Math.max(1, Math.floor(mono.length / ratio));
  const resampled = new Int16Array(outLen);
  const lead = RESAMPLE_TAPS / 2 - 1;
  for (let i = 0; i < outLen; i++) {
    const src = i * ratio;
    const lo = Math.floor(src);
    const w = resampleWeights(ratio, src - lo);
    let acc = 0;
    for (let j = 0; j < RESAMPLE_TAPS; j++) {
      let idx = lo - lead + j;
      if (idx < 0) idx = 0;
      else if (idx >= mono.length) idx = mono.length - 1;
      acc += w[j] * mono[idx];
    }
    let v = Math.round(acc);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    resampled[i] = v;
  }
  return resampled;
}

// Normalize a PCM buffer for encoding: remove DC offset, then scale so the
// loudest sample lands at targetPeak (default ~-1.4 dBFS). TTS output is often
// quiet (peak ~-14 dBFS), which makes Opus quantization noise audible as hiss
// and crackle; boosting to a healthy level raises SNR and perceived loudness.
// Clamping guards the (rare) resampler overshoot. Returns a fresh Int16Array.
export function normalizePcm(pcm, targetPeak = 28000) {
  const n = pcm.length;
  if (!n) return pcm;
  // 1. DC offset: mean of the signal.
  let sum = 0;
  for (let i = 0; i < n; i++) sum += pcm[i];
  const dc = sum / n;
  // 2. Peak amplitude after DC removal.
  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(pcm[i] - dc);
    if (a > peak) peak = a;
  }
  if (peak < 1) return pcm; // effectively silence — nothing to boost
  const gain = targetPeak / peak;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let v = Math.round((pcm[i] - dc) * gain);
    if (v > 32767) v = 32767;
    else if (v < -32768) v = -32768;
    out[i] = v;
  }
  return out;
}

// Split 48 kHz mono PCM into 20 ms frames, zero-padding the last one.
export function splitFrames(pcm48k) {
  const frames = [];
  for (let pos = 0; pos < pcm48k.length; pos += FRAME_SAMPLES) {
    const chunk = pcm48k.subarray(pos, Math.min(pos + FRAME_SAMPLES, pcm48k.length));
    const frame = Buffer.alloc(FRAME_SAMPLES * 2);
    // Buffer.from takes a BYTE length, but chunk.length counts Int16 elements —
    // passing it directly copies only half of each frame (the rest stays zero).
    // chunk.byteLength is the element count * 2, i.e. the real byte span.
    Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(frame);
    frames.push(frame);
  }
  if (!frames.length) frames.push(Buffer.alloc(FRAME_SAMPLES * 2));
  return frames;
}

// --- the connection class ----------------------------------------------------

// Lazy Opus loader: opusscript is CJS and only needed while speaking, so a
// helper that only joins a channel never pays for it (and tests can inject).
export function loadOpusDefault() {
  const OpusScript = require('opusscript');
  const enc = new OpusScript(48000, 1, OpusScript.Application.VOIP);
  // High-quality voice settings. opusscript only exposes setBitrate plus the
  // generic encoderCTL(ctl, arg), so the quality knobs go through libopus CTL
  // request codes: VBR at 128 kbps, max complexity, in-band FEC and a packet-loss
  // expectation — the "bad radio" artifacts are mostly loss concealment on the
  // UDP path, and FEC bakes redundancy into every packet.
  const set = (ctl, arg) => { try { enc.encoderCTL(ctl, arg); } catch { /* CTL unsupported on this build */ } };
  set(4004, 1105); // OPUS_SET_MAX_BANDWIDTH_REQUEST — OPUS_BANDWIDTH_FULLBAND (20 kHz): keep the whole 48 kHz band
  set(4006, 1);  // OPUS_SET_VBR_REQUEST
  set(4010, 10); // OPUS_SET_COMPLEXITY_REQUEST
  set(4012, 1);  // OPUS_SET_INBAND_FEC_REQUEST
  set(4014, 8);  // OPUS_SET_PACKET_LOSS_PERC_REQUEST — encoder assumes ~8% loss
  enc.setBitrate(128000);
  return enc;
}

export class VoiceConnection {
  constructor(options = {}) {
    this.token = String(options.token || '');
    this.selfId = String(options.selfId || '');
    this.apiBase = options.apiBase || API;
    this.gatewayUrl = options.gatewayUrl || GATEWAY_URL;
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    // Injectable IO (tests drive these instead of real sockets/timers):
    this.WebSocketImpl = options.WebSocket || WebSocket;
    this.createSocket = options.createSocket || (() => dgram.createSocket('udp4'));
    this.loadOpus = options.loadOpus || loadOpusDefault;
    this.now = options.now || (() => Date.now());
    this.schedule = options.schedule || ((fn, ms) => setTimeout(fn, ms));
    // Connection state machine:
    // idle -> main -> joining -> voice -> ready -> (leaving) -> idle
    this.state = 'idle';
    this.target = null;        // { channelId, guildId } pending/active join
    this.sessionId = '';       // voice session id from the bot's VOICE_STATE_UPDATE
    this.voiceToken = '';      // token from VOICE_SERVER_UPDATE
    this.endpoint = '';
    this.mainWs = null;
    this.voiceWs = null;
    this.udp = null;
    this.mainWsGen = 0;
    this.voiceWsGen = 0;
    this.mainSeq = null;
    this.mainHbTimer = null;
    this.mainHbAcked = true;
    this.voiceHbTimer = null;
    this.voiceHbAcked = true;
    this.keepAliveTimer = null;
    this.keepAliveCounter = 0;
    this.mode = '';
    this.secretKey = null;
    this.ssrc = 0;
    this.localIp = '';
    this.localPort = 0;
    this.rtpSequence = 0;
    this.rtpTimestamp = 0;
    this.rtpCounter = 0;
    this.speakQueue = [];
    this.speaking = false;
    this.discoveryTimeout = null;
    this.joinTimeout = null;
    this.idleKeepAliveTimer = null;
    // DAVE (MLS E2EE) state — created on voice identify, torn down on reset:
    this.daveSession = null;       // DAVESession holding the MLS group state
    this.daveVersion = 0;          // negotiated dave_protocol_version (0 = legacy)
    this.daveTransitionId = null;  // last transition id from op 21/29
    this.daveInitiated = false;    // key package (op 26) already sent for this connection
    this.daveRoster = new Set();   // user ids seen via CLIENTS_CONNECT (op 11), minus CLIENT_DISCONNECT (op 13)
  }

  emit(event, extra) { this.onEvent({ event, ...extra }); }
  warn(text) { this.emit('warn', { text: String(text).slice(0, 400) }); }

  async api(path) {
    const res = await fetch(this.apiBase + path, {
      headers: { authorization: 'Bot ' + this.token },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 180);
      throw new Error('api ' + res.status + ' on ' + path + (body ? ': ' + body : ''));
    }
    return res.json();
  }

  // ------------------------------------------------------------------ arming
  async arm({ token, selfId } = {}) {
    if (token) this.token = String(token);
    if (!this.token) throw new Error('no token in control line or DISCORD_TOKEN env');
    if (selfId) this.selfId = String(selfId);
    if (!this.selfId) {
      const me = await this.api('/users/@me');
      this.selfId = String((me && me.id) || '');
      if (!this.selfId) throw new Error('could not resolve the bot user id');
    }
    if (this.state === 'idle') {
      this.state = 'main';
      this.emit('voice_state', { stage: 'main-connecting' });
      this.connectMainGateway();
    }
  }

  // -------------------------------------------------------------------- join
  async join({ channelId, guildId } = {}) {
    if (!channelId) throw new Error('join needs a channelId');
    if (!this.token) throw new Error('not armed: no token');
    channelId = String(channelId);
    if (!guildId) {
      // Resolve the guild from the channel so callers can pass a bare channel id.
      const ch = await this.api('/channels/' + encodeURIComponent(channelId));
      if (!ch || !ch.id) throw new Error('channel ' + channelId + ' was not found');
      if (![2, 13].includes(Number(ch.type))) {
        throw new Error('channel ' + channelId + ' (type ' + ch.type + ') is not a voice or stage channel');
      }
      guildId = ch.guild_id;
      if (!guildId) throw new Error('channel ' + channelId + ' has no guild_id');
    }
    this.target = { channelId, guildId: String(guildId) };
    if (this.state === 'idle' || this.state === 'main') {
      if (this.state === 'idle') {
        this.state = 'main';
        this.emit('voice_state', { stage: 'main-connecting' });
        this.connectMainGateway();
      }
      return; // the READY/voice-state handlers finish the join
    }
    // Already on a main gateway connection: push the state update now.
    this.state = 'joining';
    this.sendVoiceStateUpdate();
  }

  // ------------------------------------------------------------- main gateway
  connectMainGateway() {
    const gen = ++this.mainWsGen;
    this.mainWs = new this.WebSocketImpl(this.gatewayUrl);
    this.mainWs.onmessage = (ev) => {
      if (gen !== this.mainWsGen) return;
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); }
      catch { this.warn('main gateway packet was not JSON'); return; }
      this.onMainPacket(msg);
    };
    this.mainWs.onerror = () => { /* onclose follows and schedules the retry */ };
    this.mainWs.onclose = (closeEvent) => {
      if (gen !== this.mainWsGen) return;
      this.clearMainHeartbeat();
      if (this.state === 'idle' || this.state === 'leaving') return;
      const code = closeEvent && closeEvent.code;
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(code)) {
        this.emit('voice_lost', { reason: 'fatal main gateway close code ' + code });
        this.resetConnection();
        return;
      }
      // Transient drop while a join/target is active: reconnect and re-push.
      this.mainWs = null;
      this.schedule(() => {
        if (this.state === 'idle' || this.state === 'leaving') return;
        this.emit('voice_state', { stage: 'main-reconnecting' });
        this.connectMainGateway();
      }, 2000);
    };
  }

  onMainPacket(msg) {
    const { op, d, t, s } = msg;
    if (s !== undefined && s !== null) this.mainSeq = s;
    if (op === 10) { // HELLO: start heartbeating, then identify
      this.startMainHeartbeat(d && d.heartbeat_interval);
      this.sendMain(2, {
        token: this.token,
        intents: VOICE_INTENTS,
        properties: { os: process.platform, browser: 'agent-discord', device: 'agent-discord' },
      });
      return;
    }
    if (op === 11) { this.mainHbAcked = true; return; } // heartbeat ACK
    if (op === 1) { // server asked for an immediate heartbeat
      this.sendMain(1, this.mainSeq === null ? null : this.mainSeq);
      return;
    }
    if (op === 7) { // RECONNECT
      this.mainWsGen += 1;
      try { if (this.mainWs) this.mainWs.close(); } catch {}
      this.mainWs = null;
      this.schedule(() => { if (this.state !== 'idle' && this.state !== 'leaving') this.connectMainGateway(); }, 1500);
      return;
    }
    if (op === 0 && t) {
      if (t === 'READY') {
        this.emit('voice_state', { stage: 'main-ready' });
        if (this.target) { this.state = 'joining'; this.sendVoiceStateUpdate(); }
        return;
      }
      if (t === 'VOICE_STATE_UPDATE' && d) {
        // The bot's own voice state carries the session id the voice gateway
        // needs for its Identify; other users' states are irrelevant here.
        if (String(d.user_id) === this.selfId) {
          this.sessionId = String(d.session_id || '');
          if (this.target && String(d.channel_id || '') === this.target.channelId) {
            this.emit('voice_state', { stage: 'state-confirmed' });
          }
        }
        return;
      }
      if (t === 'VOICE_SERVER_UPDATE' && d) {
        this.voiceToken = String(d.token || '');
        this.endpoint = String(d.endpoint || '');
        if (!this.voiceToken || !this.endpoint) {
          this.warn('VOICE_SERVER_UPDATE lacked token or endpoint');
          return;
        }
        this.emit('voice_state', { stage: 'voice-server-update' });
        this.state = 'voice';
        this.connectVoiceGateway();
        return;
      }
    }
  }

  sendMain(op, d) {
    if (this.mainWs && this.mainWs.readyState === 1) {
      try { this.mainWs.send(JSON.stringify({ op, d })); } catch { /* a close follows */ }
    }
  }

  startMainHeartbeat(interval) {
    this.clearMainHeartbeat();
    this.mainHbAcked = true;
    const ms = Number(interval) > 0 ? Number(interval) : 45000;
    // One timer per beat; each beat re-arms itself. A missed ACK means the
    // socket is a zombie — force a fresh connection rather than wait forever.
    const beatOnce = () => {
      if (this.state === 'idle' || this.state === 'leaving') return;
      if (!this.mainHbAcked) {
        this.mainWsGen += 1;
        try { if (this.mainWs) this.mainWs.close(); } catch {}
        this.mainWs = null;
        this.schedule(() => { if (this.state !== 'idle' && this.state !== 'leaving') this.connectMainGateway(); }, 2000);
        return;
      }
      this.mainHbAcked = false;
      this.sendMain(1, this.mainSeq === null ? null : this.mainSeq);
      this.mainHbTimer = this.schedule(beatOnce, ms);
    };
    this.mainHbTimer = this.schedule(beatOnce, ms);
  }

  clearMainHeartbeat() {
    if (this.mainHbTimer && typeof this.mainHbTimer.clear === 'function') { try { this.mainHbTimer.clear(); } catch {} }
    else if (this.mainHbTimer && typeof this.mainHbTimer.cancel === 'function') { try { this.mainHbTimer.cancel(); } catch {} }
    this.mainHbTimer = null;
  }

  sendVoiceStateUpdate() {
    if (!this.target) return;
    this.sendMain(4, {
      guild_id: this.target.guildId,
      channel_id: this.target.channelId,
      self_mute: false,
      self_deaf: false,
    });
    this.emit('voice_state', { stage: 'state-sent' });
  }

  // ------------------------------------------------------------ voice gateway
  connectVoiceGateway() {
    const gen = ++this.voiceWsGen;
    this.voiceWs = new this.WebSocketImpl('wss://' + this.endpoint + '?v=8');
    this.voiceWs.onmessage = async (ev) => {
      if (gen !== this.voiceWsGen) return;
      const data = ev.data;
      if (typeof data === 'string') {
        let msg;
        try { msg = JSON.parse(data); }
        catch { this.warn('voice gateway packet was not JSON'); return; }
        this.onVoicePacket(msg);
        return;
      }
      // Binary frame: DAVE opcodes arrive as [seq uint16 BE][opcode uint8][payload].
      let buf;
      try {
        if (Buffer.isBuffer(data)) buf = data;
        else if (typeof Blob !== 'undefined' && data instanceof Blob) buf = Buffer.from(await data.arrayBuffer());
        else if (data instanceof ArrayBuffer) buf = Buffer.from(data);
        else if (ArrayBuffer.isView(data)) buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        else buf = Buffer.from(String(data));
      } catch { this.warn('voice gateway binary packet was unreadable'); return; }
      this.onVoiceBinary(buf);
    };
    this.voiceWs.onerror = () => { /* onclose follows */ };
    this.voiceWs.onclose = (closeEvent) => {
      if (gen !== this.voiceWsGen) return;
      this.clearVoiceHeartbeat();
      if (this.state === 'idle' || this.state === 'leaving') return;
      const code = closeEvent && closeEvent.code;
      // 4015 (server crashed) and codes below 4000 are resumable; everything
      // else means the session is gone. The parent may re-join.
      const resumable = code === 4015 || (typeof code === 'number' && code < 4000);
      this.emit('voice_lost', {
        reason: 'voice gateway closed (' + String(code) + (resumable ? ', resumable' : '') + ')',
        resumable: !!resumable,
      });
      this.resetConnection();
    };
    // Identify immediately on open (before HELLO arrives — the voice gateway
    // accepts it and then sends the hello with the heartbeat interval).
    const open = () => {
      if (gen !== this.voiceWsGen) return;
      this.warn('voice identify -> guild=' + (this.target ? this.target.guildId : '?') +
        ' channel=' + (this.target ? this.target.channelId : '?') +
        ' self=' + (this.selfId || '?') +
        ' session=' + (this.sessionId ? this.sessionId.length + 'ch' : 'EMPTY') +
        ' token=' + (this.voiceToken ? this.voiceToken.length + 'ch' : 'EMPTY') +
        ' endpoint=' + (this.endpoint || '?'));
      let maxDave = 0;
      try { maxDave = loadDavey().DAVE_PROTOCOL_VERSION; }
      catch (e) { this.warn('davey load failed: ' + String((e && e.message) || e)); }
      this.sendVoice(0, {
        server_id: this.target ? this.target.guildId : '',
        channel_id: this.target ? this.target.channelId : '',
        user_id: this.selfId,
        session_id: this.sessionId,
        token: this.voiceToken,
        max_dave_protocol_version: maxDave,
      });
      this.initDaveSession();
      this.emit('voice_state', { stage: 'voice-identified' });
    };
    if (typeof this.voiceWs.addEventListener === 'function') this.voiceWs.addEventListener('open', open);
    else this.voiceWs.onopen = open;
  }

  onVoicePacket(msg) {
    const { op, d } = msg;
    switch (op) {
      case 8: // HELLO
        this.startVoiceHeartbeat(d && d.heartbeat_interval);
        return;
      case 6: // HeartbeatAck
        this.voiceHbAcked = true;
        return;
      case 2: // Ready: { ip, port, ssrc, modes } — start UDP + discovery
        this.ssrc = Number(d && d.ssrc) || randomNBit(32);
        this.rtpSequence = randomNBit(16);
        this.rtpTimestamp = randomNBit(32);
        this.rtpCounter = 0;
        this.endpointIp = String((d && d.ip) || '');
        this.endpointPort = Number((d && d.port) || 0);
        this.modesOffered = Array.isArray(d && d.modes) ? d.modes : [];
        this.emit('voice_state', { stage: 'udp-discovery' });
        this.startUdp();
        return;
      case 4: // SessionDescription: { mode?, secret_key, dave_protocol_version?, ... } — encryption up
        this.mode = String((d && d.mode) || '') || pickMode(this.modesOffered);
        if (d && d.dave_protocol_version != null) {
          const nv = Number(d.dave_protocol_version) || 0;
          if (nv !== this.daveVersion) {
            // The session was created at Identify with the maximum advertised
            // version; align it with what the gateway actually negotiated
            // (0 = transport-only, no MLS group).
            this.daveVersion = nv;
            if (nv > 0) this.reinitDave();
            else if (this.daveSession) {
              try {
                this.daveSession.reset();
                if (typeof this.daveSession.setPassthroughMode === 'function') this.daveSession.setPassthroughMode(true);
              } catch { /* best effort */ }
            }
          }
        }
        try { this.secretKey = toSecretKey(d && d.secret_key); }
        catch (e) { this.warn(String((e && e.message) || e)); return; }
        if (!this.secretKey || this.secretKey.length < 32) {
          this.warn('session secret_key is too short (' + (this.secretKey ? this.secretKey.length : 0) + ' bytes)');
          return;
        }
        this.state = 'ready';
        this.clearJoinTimeout();
        this.emit('voice_ready', {
          channelId: this.target ? this.target.channelId : '',
          guildId: this.target ? this.target.guildId : '',
          ssrc: this.ssrc,
          mode: this.mode,
          endpoint: this.endpoint,
          localIp: this.localIp,
          localPort: this.localPort,
        });
        this.drainSpeakQueue();
        // Establish the media path right away (dysnomia sends a silence frame on
        // SESSION_DESCRIPTION): one raw silence packet now, then a low-rate
        // keepalive while idle so the server never sees a dead media stream.
        this.sendRtpFrame(SILENCE_OPUS_FRAME, { silence: true });
        this.startIdleKeepAlive();
        // DAVE is supported (Identify advertised max_dave_protocol_version): join the
        // MLS group now by sending our key package, rather than waiting for the
        // gateway to push an external-sender package first.
        if (this.daveVersion > 0) this.initiateDave();
        return;
      case 21: { // DAVE prepare-transition: { protocol_version, transition_id }
        const tid = d && d.transition_id != null ? Number(d.transition_id) : 0;
        const ver = Number((d && d.protocol_version) || this.daveVersion) || this.daveVersion;
        this.daveTransitionId = tid;
        this.warn('dave <- op21 prepare-transition tid=' + tid + ' ver=' + ver);
        if (this.daveSession) {
          try { this.daveSession.prepareTransition(tid, ver); }
          catch (e) { this.warn('dave prepareTransition op21 failed: ' + String((e && e.message) || e)); }
        }
        // A downgrade (protocol_version 0) means transport-only frames are
        // accepted until the transition is executed.
        if (tid !== 0 && ver === 0 && this.daveSession && typeof this.daveSession.setPassthroughMode === 'function') {
          try { this.daveSession.setPassthroughMode(true); } catch { /* best effort */ }
        }
        // Transition ID 0 is a (re)initialization that davey executes inside
        // prepareTransition; any other id needs an explicit "ready" from us.
        if (tid !== 0) this.sendDaveReady(tid);
        return;
      }
      case 22: { // DAVE execute-transition: { transition_id }
        const tid = Number((d && d.transition_id) || 0);
        this.warn('dave <- op22 execute-transition tid=' + tid);
        // Transition ID 0 was already executed by davey inside prepareTransition.
        if (tid !== 0 && this.daveSession) {
          try { this.daveSession.executeTransition(tid); }
          catch (e) { this.warn('dave executeTransition op22 failed: ' + String((e && e.message) || e)); }
        }
        return;
      }
      case 24: { // DAVE prepare-epoch: { protocol_version, epoch } — epoch 1 creates a new MLS group
        if (d && d.protocol_version != null) this.daveVersion = Number(d.protocol_version) || 0;
        const epoch = d && d.epoch != null ? Number(d.epoch) : 0;
        this.warn('dave <- op24 prepare-epoch epoch=' + epoch + ' ver=' + this.daveVersion);
        if (this.daveVersion > 0) this.reinitDave();
        else if (this.daveSession) {
          try {
            this.daveSession.reset();
            if (typeof this.daveSession.setPassthroughMode === 'function') this.daveSession.setPassthroughMode(true);
          } catch { /* best effort */ }
        }
        return;
      }
      case 11: // CLIENTS_CONNECT: users joining — feed the DAVE recognized set
        this.daveTrackRoster(d, true);
        this.warn('dave <- op11 clients-connect ' + JSON.stringify(d).slice(0, 140) + ' -> roster=[' + [...this.daveRoster].join(',') + ']');
        return;
      case 13: // CLIENT_DISCONNECT: users leaving the channel
        this.daveTrackRoster(d, false);
        this.warn('dave <- op13 client-disconnect ' + JSON.stringify(d).slice(0, 140) + ' -> roster=[' + [...this.daveRoster].join(',') + ']');
        return;
      default:
        // Speaking(5) and other opcodes the sender side needs no action on.
        return;
    }
  }

  // ------------------------------------------------------------- DAVE (E2EE)
  // Discord requires MLS-based end-to-end encryption (DAVE) for voice channels
  // since March 2026. The voice gateway drives the negotiation; the davey
  // library holds the MLS group state. Server->client binary opcodes arrive as
  // [seq uint16 BE][opcode uint8][payload]; client->server binary omits the seq.

  initDaveSession() {
    if (this.daveSession) return this.daveSession;
    if (!this.selfId || !this.target) return null;
    try {
      const davey = loadDavey();
      // Negotiated version when we already saw one (SESSION_DESCRIPTION / op 24),
      // otherwise the maximum we advertised at Identify.
      const ver = this.daveVersion || davey.DAVE_PROTOCOL_VERSION;
      this.daveSession = new davey.DAVESession(ver, this.selfId, this.target.channelId);
      this.daveVersion = ver;
      this.emit('voice_state', { stage: 'dave-session' });
    } catch (e) {
      this.warn('dave session init failed: ' + String((e && e.message) || e));
      this.daveSession = null;
    }
    return this.daveSession;
  }

  // Wipe the MLS group state (reinit keeps the class and its decryptors) and
  // re-submit a fresh key package so the gateway re-adds us — used on epoch
  // changes, negotiated-version changes, and after a failed commit/welcome.
  reinitDave() {
    if (!this.selfId || !this.target) return;
    try {
      const davey = loadDavey();
      const ver = this.daveVersion || davey.DAVE_PROTOCOL_VERSION;
      if (this.daveSession) this.daveSession.reinit(ver, this.selfId, this.target.channelId);
      else this.daveSession = new davey.DAVESession(ver, this.selfId, this.target.channelId);
      this.daveInitiated = true;
      this.emit('voice_state', { stage: 'dave-session' });
      this.sendDaveKeyPackage();
    } catch (e) {
      this.warn('dave session reinit failed: ' + String((e && e.message) || e));
    }
  }

  // The gateway waits for the joining client to initiate the MLS group, so once the
  // session description confirms DAVE we send our key package (op 26) right away
  // instead of waiting for an external-sender package (op 25) that may never come.
  initiateDave() {
    if (this.daveInitiated) return;
    const session = this.initDaveSession();
    if (!session) return;
    this.daveInitiated = true;
    this.sendDaveKeyPackage();
  }

  onVoiceBinary(buf) {
    if (!buf || buf.length < 3) return;
    const opcode = buf.readUInt8(2);
    const payload = buf.subarray(3);
    switch (opcode) {
      case 25: this.handleDaveExternalSender(payload); return;
      case 27: this.handleDaveProposals(payload); return;
      case 29: this.handleDaveAnnounceCommit(payload); return;
      case 30: this.handleDaveWelcome(payload); return;
      default: return; // other binary opcodes: the sender side needs no action
    }
  }

  handleDaveExternalSender(payload) {
    const session = this.initDaveSession();
    if (!session) return;
    try {
      session.setExternalSender(payload);
      this.warn('dave <- op25 external-sender len=' + payload.length);
      // initiateDave() normally already sent the key package after the session
      // description; only send it here if that hasn't happened yet.
      if (!this.daveInitiated) {
        this.daveInitiated = true;
        this.sendDaveKeyPackage();
      }
    } catch (e) {
      this.warn('dave setExternalSender failed: ' + String((e && e.message) || e));
    }
  }

  sendDaveKeyPackage() {
    const session = this.daveSession;
    if (!session || !this.voiceWs || this.voiceWs.readyState !== 1) return;
    try {
      const kp = session.getSerializedKeyPackage();
      const frame = Buffer.alloc(1 + kp.length);
      frame.writeUInt8(26, 0);
      kp.copy(frame, 1);
      this.voiceWs.send(frame);
      this.warn('dave -> op26 key-package len=' + kp.length);
    } catch (e) {
      this.warn('dave key-package send failed: ' + String((e && e.message) || e));
    }
  }

  handleDaveProposals(payload) {
    const session = this.daveSession;
    if (!session || payload.length < 1) return;
    // [operation_type uint8][proposals bytes]
    const operationType = payload.readUInt8(0);
    const proposals = payload.subarray(1);
    this.warn('dave <- op27 proposals op=' + operationType + ' len=' + proposals.length);
    try {
      const result = session.processProposals(operationType, proposals, this.daveRecognizedUsers());
      if (result && result.commit) {
        this.sendDaveCommitWelcome(result.commit, result.welcome);
      }
    } catch (e) {
      this.warn('dave processProposals failed: ' + String((e && e.message) || e));
      this.sendDaveInvalidCommitWelcome(0);
    }
  }

  sendDaveCommitWelcome(commit, welcome) {
    if (!this.voiceWs || this.voiceWs.readyState !== 1) return;
    try {
      // op 28 payload is the commit followed by the welcome (when present),
      // concatenated with no length prefixes — the gateway splits them by MLS
      // message framing.
      const payload = welcome && welcome.length ? Buffer.concat([commit, welcome]) : commit;
      const frame = Buffer.alloc(1 + payload.length);
      frame.writeUInt8(28, 0);
      payload.copy(frame, 1);
      this.voiceWs.send(frame);
      this.warn('dave -> op28 commit len=' + commit.length + ' welcome len=' + (welcome ? welcome.length : 0));
    } catch (e) {
      this.warn('dave commit-welcome send failed: ' + String((e && e.message) || e));
    }
  }

  handleDaveAnnounceCommit(payload) {
    const session = this.daveSession;
    if (!session || payload.length < 2) return;
    // [transition_id uint16 BE][commit bytes]
    const transitionId = payload.readUInt16BE(0);
    const commit = payload.subarray(2);
    this.daveTransitionId = transitionId;
    this.warn('dave <- op29 announce-commit transition=' + transitionId + ' len=' + commit.length);
    try {
      const shouldPrepare = session.processCommit(commit);
      if (shouldPrepare) {
        session.prepareTransition(transitionId, session.protocolVersion);
        // Transition ID 0 is executed by davey inside prepareTransition; any other
        // id needs an explicit "ready" before the gateway executes it.
        if (transitionId !== 0) this.sendDaveReady(transitionId);
      }
    } catch (e) {
      this.warn('dave processCommit failed: ' + String((e && e.message) || e));
      this.sendDaveInvalidCommitWelcome(transitionId);
    }
  }

  handleDaveWelcome(payload) {
    const session = this.daveSession;
    if (!session || payload.length < 2) return;
    // [transition_id uint16 BE][welcome bytes]
    const transitionId = payload.readUInt16BE(0);
    const welcome = payload.subarray(2);
    this.warn('dave <- op30 welcome transition=' + transitionId + ' len=' + welcome.length);
    try {
      session.processWelcome(welcome, this.daveRecognizedUsers());
      session.prepareTransition(transitionId, session.protocolVersion);
      if (transitionId !== 0) this.sendDaveReady(transitionId);
    } catch (e) {
      this.warn('dave processWelcome failed: ' + String((e && e.message) || e));
      this.sendDaveInvalidCommitWelcome(transitionId);
    }
  }

  sendDaveReady(transitionId) {
    this.sendVoice(23, { transition_id: transitionId });
  }

  sendDaveInvalidCommitWelcome(transitionId) {
    // op 31: flag an invalid commit/welcome; the gateway rolls the group back and
    // we reinit the session and re-submit a fresh key package so it re-adds us.
    this.sendVoice(31, { transition_id: transitionId != null ? transitionId : 0 });
    this.reinitDave();
  }

  // USAGE.md: recognizedUserIds is the set of user ids seen via CLIENTS_CONNECT
  // plus our own — processProposals/processWelcome check proposed members against it.
  daveRecognizedUsers() {
    const set = new Set(this.daveRoster);
    if (this.selfId) set.add(String(this.selfId));
    return [...set];
  }

  // CLIENTS_CONNECT (op 11) / CLIENT_DISCONNECT (op 13) carry the joining/leaving
  // user ids; the gateway has used a couple of field shapes, so accept the common ones.
  daveUserIdsFrom(d) {
    if (!d) return [];
    if (Array.isArray(d)) return d.map(String);
    for (const key of ['user_ids_snowflake', 'user_ids', 'users']) {
      const arr = d[key];
      if (Array.isArray(arr)) {
        return arr
          .map((u) => (u && typeof u === 'object' ? String(u.id || u.user_id || '') : String(u)))
          .filter((s) => /^\d+$/.test(s));
      }
    }
    if (d.user_id != null && /^\d+$/.test(String(d.user_id))) return [String(d.user_id)];
    return [];
  }

  daveTrackRoster(d, adding) {
    for (const id of this.daveUserIdsFrom(d)) {
      if (adding) this.daveRoster.add(id);
      else this.daveRoster.delete(id);
    }
  }

  sendVoice(op, d) {
    if (this.voiceWs && this.voiceWs.readyState === 1) {
      try { this.voiceWs.send(JSON.stringify({ op, d })); } catch { /* a close follows */ }
    }
  }

  startVoiceHeartbeat(interval) {
    this.clearVoiceHeartbeat();
    this.voiceHbAcked = true;
    const ms = Number(interval) > 0 ? Number(interval) : 45000;
    const beatOnce = () => {
      if (this.state === 'idle' || this.state === 'leaving') return;
      if (!this.voiceHbAcked) {
        this.emit('voice_lost', { reason: 'voice gateway heartbeat not acknowledged' });
        this.resetConnection();
        return;
      }
      this.voiceHbAcked = false;
      this.sendVoice(3, { t: this.now() }); // { op: 3, d: { t: <epoch ms> } } — eris/dysnomia wire format
      this.voiceHbTimer = this.schedule(beatOnce, ms);
    };
    // First beat after one interval (eris/dysnomia cadence): the gateway only
    // starts watching for heartbeats once the interval elapses.
    this.voiceHbTimer = this.schedule(beatOnce, ms);
  }

  clearVoiceHeartbeat() {
    if (this.voiceHbTimer && typeof this.voiceHbTimer.clear === 'function') { try { this.voiceHbTimer.clear(); } catch {} }
    else if (this.voiceHbTimer && typeof this.voiceHbTimer.cancel === 'function') { try { this.voiceHbTimer.cancel(); } catch {} }
    this.voiceHbTimer = null;
  }

  // While idle (not speaking), emit a raw silence RTP packet every few seconds so
  // the server keeps treating our media stream as alive — a silent-forever client
  // gets pruned (observed: gateway close 4020 ~13 s after a clean DAVE handshake).
  startIdleKeepAlive() {
    this.clearIdleKeepAlive();
    const beat = () => {
      if (this.state === 'ready' && !this.speaking) {
        this.sendRtpFrame(SILENCE_OPUS_FRAME, { silence: true });
      }
      this.idleKeepAliveTimer = this.schedule(beat, IDLE_KEEPALIVE_MS);
    };
    this.idleKeepAliveTimer = this.schedule(beat, IDLE_KEEPALIVE_MS);
  }

  clearIdleKeepAlive() {
    if (this.idleKeepAliveTimer && typeof this.idleKeepAliveTimer.clear === 'function') { try { this.idleKeepAliveTimer.clear(); } catch {} }
    else if (this.idleKeepAliveTimer && typeof this.idleKeepAliveTimer.cancel === 'function') { try { this.idleKeepAliveTimer.cancel(); } catch {} }
    this.idleKeepAliveTimer = null;
  }

  // --------------------------------------------------------------------- UDP
  startUdp() {
    if (!this.endpointIp || !this.endpointPort) {
      this.emit('voice_lost', { reason: 'voice Ready payload lacked ip/port' });
      this.resetConnection();
      return;
    }
    this.udp = this.createSocket();
    this.udp.on('error', (e) => this.warn('udp error: ' + String((e && e.message) || e)));
    this.udp.on('message', (buf) => {
      const found = parseDiscoveryResponse(buf);
      if (!found) return;
      this.clearDiscoveryTimeout();
      this.localIp = found.ip;
      this.localPort = found.port;
      this.selectProtocol();
    });
    // Keep-alive: 8-byte counter packet every 5 s (Discord drops silent sockets).
    const keepAliveOnce = () => {
      if (!this.udp || this.state === 'idle' || this.state === 'leaving') return;
      try { this.udp.send(makeKeepalivePacket(this.keepAliveCounter), this.endpointPort, this.endpointIp); } catch { /* socket is gone */ }
      this.keepAliveCounter = (this.keepAliveCounter + 1) & 0xffffffff;
      this.keepAliveTimer = this.schedule(keepAliveOnce, 5000);
    };
    this.keepAliveTimer = this.schedule(keepAliveOnce, 5000);
    this.udp.send(makeDiscoveryPacket(this.ssrc), this.endpointPort, this.endpointIp);
    this.discoveryTimeout = this.schedule(() => {
      if (this.state === 'ready') return;
      this.emit('voice_lost', { reason: 'IP discovery timed out' });
      this.resetConnection();
    }, 10000);
  }

  clearDiscoveryTimeout() {
    if (this.discoveryTimeout && typeof this.discoveryTimeout.clear === 'function') { try { this.discoveryTimeout.clear(); } catch {} }
    this.discoveryTimeout = null;
  }

  clearJoinTimeout() {
    if (this.joinTimeout && typeof this.joinTimeout.clear === 'function') { try { this.joinTimeout.clear(); } catch {} }
    this.joinTimeout = null;
  }

  selectProtocol() {
    const mode = pickMode(this.modesOffered);
    this.mode = mode;
    this.sendVoice(1, { protocol: 'udp', data: { address: this.localIp, port: this.localPort, mode } });
    this.emit('voice_state', { stage: 'protocol-selected', mode });
  }

  // ------------------------------------------------------------------ speak
  // Queue one utterance; plays start as soon as the connection is ready.
  speak({ id, wavBase64 } = {}) {
    const utterance = { id: String(id || ('s' + Date.now())), wavBase64: String(wavBase64 || '') };
    if (!utterance.wavBase64) throw new Error('speak needs wavBase64');
    if (this.state !== 'ready') {
      throw new Error('not in a voice channel yet (state: ' + this.state + ') — join first');
    }
    this.speakQueue.push(utterance);
    this.drainSpeakQueue();
  }

  drainSpeakQueue() {
    if (this.speaking || !this.speakQueue.length || this.state !== 'ready') return;
    const item = this.speakQueue.shift();
    this.speaking = true;
    this.playUtterance(item).catch((e) => {
      this.emit('speech_failed', { id: item.id, error: String((e && e.message) || e) });
      this.speaking = false;
      this.drainSpeakQueue();
    });
  }

  async playUtterance(item) {
    const wav = Buffer.from(item.wavBase64, 'base64');
    const parsed = parseWav(wav);
    const pcm = normalizePcm(toMono48k(parsed));
    const frames = splitFrames(pcm);
    let opus;
    try { opus = this.loadOpus(); } catch (e) {
      throw new Error('Opus encoder unavailable: ' + String((e && e.message) || e));
    }
    const packets = [];
    try {
      for (const frame of frames) packets.push(opus.encode(frame, FRAME_SAMPLES));
    } finally {
      if (typeof opus.delete === 'function') { try { opus.delete(); } catch {} }
    }
    // Encode one silent frame for the tail so the last word does not clip
    // when the speaking state flips off.
    const silentFrame = (() => {
      try {
        const o = this.loadOpus();
        try { return o.encode(Buffer.alloc(FRAME_SAMPLES * 2), FRAME_SAMPLES); }
        finally { if (typeof o.delete === 'function') { try { o.delete(); } catch {} } }
      } catch { return Buffer.alloc(0); }
    })();
    const all = packets.concat(Array.from({ length: TAIL_SILENT_FRAMES }, () => silentFrame));
    // With DAVE active, wait briefly for the MLS group to finish negotiating so
    // the first frames are not dropped for lacking an encryption key.
    const daveWaitStart = this.now();
    while (this.daveVersion > 0 && this.daveSession && !this.daveSession.canEncrypt && this.now() - daveWaitStart < 3000) {
      await new Promise((resolve) => { this.schedule(resolve, 25); });
    }
    this.emit('speech_started', { id: item.id });
    this.sendVoice(5, { speaking: 1, delay: 0, ssrc: this.ssrc });
    const startAt = this.now() + 120; // small lead so the first frame is never late
    for (let i = 0; i < all.length; i++) {
      const at = startAt + i * FRAME_MS;
      const wait = Math.max(0, at - this.now());
      await new Promise((resolve) => { this.schedule(resolve, wait); });
      this.sendRtpFrame(all[i], { silence: i >= packets.length });
    }
    this.sendVoice(5, { speaking: 0, delay: 0, ssrc: this.ssrc });
    this.emit('speech_done', {
      id: item.id,
      frames: packets.length,
      durationMs: Math.round(pcm.length / 48), // 48 samples per ms at 48 kHz
    });
    this.speaking = false;
    this.drainSpeakQueue();
  }

  sendRtpFrame(opusFrame, opts) {
    if (!this.udp || !this.secretKey) return;
    // Per davey's USAGE.md: silence frames go out as raw opus (no E2EE); voice
    // frames are DAVE-encrypted once the group can encrypt, and dropped before
    // that so a keyless frame never leaks. Transport encryption wraps the whole
    // RTP packet either way.
    const silence = !!(opts && opts.silence);
    let payload = opusFrame;
    if (this.daveVersion > 0 && this.daveSession && !silence) {
      if (this.daveSession.canEncrypt) {
        try { payload = this.daveSession.encryptOpus(opusFrame); }
        catch (e) { this.warn('dave encryptOpus failed: ' + String((e && e.message) || e)); }
      } else {
        return; // MLS group not ready yet — drop rather than send an unencryptable frame
      }
    }
    const header = buildRtpHeader({
      sequence: this.rtpSequence,
      timestamp: this.rtpTimestamp,
      ssrc: this.ssrc,
    });
    const packet = encryptAudioPacket({
      mode: this.mode,
      key: this.secretKey,
      header,
      payload,
      counter: this.rtpCounter,
    });
    try { this.udp.send(packet, this.endpointPort, this.endpointIp); }
    catch (e) { this.warn('rtp send failed: ' + String((e && e.message) || e)); }
    this.rtpSequence = (this.rtpSequence + 1) & 0xffff;
    this.rtpTimestamp = (this.rtpTimestamp + 960) >>> 0;
    this.rtpCounter = (this.rtpCounter + 1) & 0xffffffff;
  }

  // ------------------------------------------------------------------- leave
  leave() {
    if (this.state === 'idle') { this.emit('voice_left', {}); return; }
    this.state = 'leaving';
    // Tell the main gateway we left the channel, then tear everything down.
    this.sendMain(4, { guild_id: this.target ? this.target.guildId : '', channel_id: null, self_mute: false, self_deaf: false });
    this.resetConnection();
    this.emit('voice_left', {});
  }

  resetConnection() {
    this.clearMainHeartbeat();
    this.clearVoiceHeartbeat();
    this.clearIdleKeepAlive();
    this.clearDiscoveryTimeout();
    this.clearJoinTimeout();
    if (this.keepAliveTimer && typeof this.keepAliveTimer.clear === 'function') { try { this.keepAliveTimer.clear(); } catch {} }
    this.keepAliveTimer = null;
    this.mainWsGen += 1;
    this.voiceWsGen += 1;
    try { if (this.mainWs) this.mainWs.close(); } catch {}
    try { if (this.voiceWs) this.voiceWs.close(); } catch {}
    try { if (this.udp) this.udp.close(); } catch {}
    this.mainWs = null;
    this.voiceWs = null;
    this.udp = null;
    this.target = null;
    this.sessionId = '';
    this.voiceToken = '';
    this.endpoint = '';
    this.mode = '';
    this.secretKey = null;
    this.daveSession = null;
    this.daveVersion = 0;
    this.daveTransitionId = null;
    this.daveInitiated = false;
    this.daveRoster.clear();
    this.speakQueue = [];
    this.speaking = false;
    this.state = 'idle';
  }
}

// --- NDJSON child loop (only when run directly, not when imported) -----------

const { resolve } = require('node:path');
const isMain = !!process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  let conn = null;
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const trimmed = String(line).trim();
    if (!trimmed) return;
    const cap = trimmed.startsWith('{') && /"cmd"\s*:\s*"speak"/.test(trimmed) ? MAX_SPEAK_LINE : MAX_CONTROL_LINE;
    if (trimmed.length > cap) { out({ event: 'warn', text: 'control line exceeds ' + cap + ' bytes; ignored' }); return; }
    let cmd;
    try { cmd = JSON.parse(trimmed); } catch { out({ event: 'warn', text: 'control line is not JSON' }); return; }
    (async () => {
      try {
        if (!conn) {
          conn = new VoiceConnection({
            token: String(cmd.token || process.env.DISCORD_TOKEN || ''),
            selfId: String(cmd.selfId || process.env.DISCORD_SELF_ID || ''),
            apiBase: process.env.DISCORD_API_BASE || API,
            onEvent: out,
          });
          out({ event: 'hello', nodeVersion: process.versions.node });
        }
        switch (cmd.cmd) {
          case 'arm':
            await conn.arm({ token: cmd.token, selfId: cmd.selfId });
            break;
          case 'join':
            await conn.join({ channelId: cmd.channelId, guildId: cmd.guildId });
            break;
          case 'speak':
            conn.speak({ id: cmd.id, wavBase64: cmd.wavBase64 });
            break;
          case 'leave':
            conn.leave();
            break;
          default:
            out({ event: 'warn', text: 'unknown cmd: ' + String(cmd.cmd) });
        }
      } catch (e) {
        out({ event: 'warn', text: String((e && e.message) || e) });
      }
    })();
  });
  rl.on('close', () => {
    try { if (conn) conn.leave(); } catch {}
    process.exit(0);
  });
}