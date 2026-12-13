// voice-helper.mjs — Discord voice helper (managed child process), built on
// @discordjs/voice.
//
// It owns the audio pipeline, but delegates the hard parts to the library:
// connection signalling, DAVE/MLS end-to-end encryption (@snazzah/davey),
// Opus encoding (@discordjs/opus) and playback. This module only speaks
// NDJSON on stdin/stdout so the plugin parent stays in charge of orchestration
// and TTS synthesis:
//
//   {"cmd":"arm","token"?,"selfId"?}      — arm the helper (token falls back
//                                           to the DISCORD_TOKEN env var)
//   {"cmd":"join","channelId","guildId"}  — join a voice channel
//   {"cmd":"speak","id","wavBase64"}      — play a 16-bit PCM WAV as speech
//   {"cmd":"listen","silenceMs"?,"language"?,"model"?} — start listening (STT)
//   {"cmd":"unlisten"}                    — stop listening (sidecar stays warm)
//   {"cmd":"leave"}                       — leave the voice channel
//
// Events emitted on stdout: hello, voice_state, voice_ready, speech_started,
// speech_done, speech_failed, voice_left, voice_lost, warn, listening,
// unlistened, user_speech, transcript, stt_failed, stt_state.
//
// The pure audio helpers (parseWav / toMono48k / normalizePcm / encodeWav) are
// exported so the selftest can exercise them without a live connection.

import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync, unlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client, GatewayIntentBits } from 'discord.js';
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  VoiceConnectionStatus,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  EndBehaviorType,
  entersState,
} from '@discordjs/voice';
import { opus as prismOpus } from 'prism-media';

const MAX_CONTROL_LINE = 64 * 1024;
const MAX_SPEAK_LINE = 16 * 1024 * 1024; // a speak line carries a whole WAV in base64

// --- pure audio helpers (exported for the selftest) -------------------------

// Decode a RIFF/WAVE buffer (PCM or IEEE float, 8/16/24/32-bit) into
// { sampleRate, channels, bits, pcm: Int16Array }. Unsupported encodings
// (ADPCM etc.) are rejected with a clear error.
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

// Mix down to mono and resample to the target rate (default 48 kHz). Input
// that is already at the target rate and mono passes through untouched.
// Returns a fresh Int16Array.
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
  // at the output Nyquist in source-sample units → f = 1/ratio. Normalising
  // the taps to sum to 1 gives unity DC gain at every interpolation phase, so
  // no amplitude warble is added.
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

export function toMono({ sampleRate, channels, pcm }, targetRate = 48000) {
  let mono = pcm;
  if (channels > 1) {
    mono = new Int16Array(pcm.length / channels);
    for (let i = 0; i < mono.length; i++) {
      let sum = 0;
      for (let c = 0; c < channels; c++) sum += pcm[i * channels + c];
      mono[i] = Math.round(sum / channels);
    }
  }
  if (sampleRate === targetRate) return mono;
  const ratio = sampleRate / targetRate;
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

// Convenience wrappers: the playback path targets 48 kHz, the STT path 16 kHz.
export function toMono48k(input) { return toMono(input, 48000); }
export function toStt16k(input) { return toMono(input, 16000); }

// Normalize a PCM buffer for playback: remove DC offset, then scale so the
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

// Encode 16-bit PCM as a RIFF/WAVE buffer so preprocessed audio can be handed
// to @discordjs/voice through a file (it reads the header for rate/channels).
export function encodeWav({ sampleRate, channels, pcm }) {
  const bytesPerSample = 2;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = pcm.length * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size (PCM)
  buf.writeUInt16LE(0x0001, 20); // audio format: PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(pcm[i], 44 + i * 2);
  return buf;
}

// Convert raw 16-bit PCM as produced by the prism-media Opus decoder
// (interleaved, default 48 kHz stereo) into the 16 kHz mono WAV that the STT
// sidecar (faster-whisper) expects. Returns a RIFF/WAVE Buffer.
export function toSttWav(pcmBuffer, opts = {}) {
  const sampleRate = opts.sampleRate || 48000;
  const channels = opts.channels || 2;
  const buf = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
  // 16-bit little-endian samples; guard the (rare) odd byte offset.
  const aligned = buf.byteOffset % 2 === 0 ? buf : Buffer.from(buf);
  const pcm = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.length >> 1);
  const mono = toStt16k({ sampleRate, channels, pcm });
  return encodeWav({ sampleRate: 16000, channels: 1, pcm: mono });
}

// --- the connection class (built on @discordjs/voice) ------------------------

export class VoiceConnection {
  constructor(options = {}) {
    this.token = String(options.token || '');
    this.selfId = String(options.selfId || '');
    this.onEvent = typeof options.onEvent === 'function' ? options.onEvent : () => {};
    this.client = null; // discord.js Client, created lazily on first join
    this.connection = null; // @discordjs/voice VoiceConnection
    this.player = null; // @discordjs/voice AudioPlayer
    this.state = 'idle'; // idle | ready
    this.tempDir = null;
    this.queue = []; // pending utterances while the player is busy
    this.current = null; // the utterance currently playing
    // Listening (STT) state.
    this.listening = false;
    this.listenOptions = { silenceMs: 300, language: 'ru', model: 'base', python: '' };
    this.listenStreams = new Map(); // userId → { userId, stream, decoder, chunks }
    this.stt = null; // { proc, pending: Map<id, meta>, ended, stderrTail }
    this.sttSeq = 0;
    this._ssrcBound = false;
    this._ssrcHandlers = null;
  }

  emit(event, data = {}) {
    try { this.onEvent({ event, ...data }); } catch { /* a listener threw; never break the pipeline */ }
  }

  warn(text) { this.emit('warn', { text: String(text) }); }

  async arm({ token, selfId } = {}) {
    if (token) this.token = String(token);
    if (selfId) this.selfId = String(selfId);
    if (!this.token) throw new Error('no token in control line or DISCORD_TOKEN env');
    // The discord.js client is created lazily on the first join, so a helper
    // that is only armed never pays for a gateway connection.
  }

  ensureClient() {
    if (this.client) return this.client;
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });
    client.on('error', (e) => this.warn('discord client error: ' + String((e && e.message) || e)));
    this.client = client;
    return client;
  }

  ensureTempDir() {
    if (!this.tempDir) {
      this.tempDir = join(tmpdir(), 'agent-discord-voice-' + process.pid);
      try { mkdirSync(this.tempDir, { recursive: true }); } catch { /* best effort */ }
    }
    return this.tempDir;
  }

  async join({ channelId, guildId } = {}) {
    if (!this.token) throw new Error('not armed: no token');
    if (!channelId || !guildId) throw new Error('join needs channelId and guildId');
    if (this.state === 'ready') throw new Error('already in a voice channel');

    this.emit('voice_state', { stage: 'main-connecting' });
    const client = this.ensureClient();
    if (!client.user) {
      // Wait for the gateway to be fully ready before touching the guild: a guild
      // that is only REST-fetched (client not ready) comes back "unavailable"
      // with no name/members, which breaks joinVoiceChannel. Register the ready
      // listener before login so the event can't be missed.
      await new Promise((res, rej) => {
        const t = setTimeout(() => { cleanup(); rej(new Error('voice helper: client ready timeout')); }, 30_000);
        const onR = () => { cleanup(); res(); };
        const cleanup = () => { clearTimeout(t); client.off('clientReady', onR); };
        client.once('clientReady', onR);
        client.login(this.token).catch(rej);
      });
    }
    this.emit('voice_state', { stage: 'state-confirmed' });

    const guild = await client.guilds.fetch(String(guildId));
    if (!guild) throw new Error('guild not found: ' + guildId);
    this.emit('voice_state', {
      stage: 'guild-fetched',
      guildId: String(guild.id || guildId),
      guildName: String(guild.name || '(none)'),
      memberCount: guild.memberCount ?? null,
      available: guild.available ?? null,
      botId: client.user ? String(client.user.id) : '(none)',
      adapterType: typeof guild.voiceAdapterCreator,
    });

    this.emit('voice_state', { stage: 'voice-server-update' });
    this.connection = joinVoiceChannel({
      channelId: String(channelId),
      guildId: String(guildId),
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: false,
    });
    this._lastConnState = 'created';
    this.connection.on('stateChange', (oldS, newS) => {
      this._lastConnState = String(newS.status);
      this.emit('voice_state', { stage: String(newS.status), from: String(oldS.status) });
      if (newS.status === VoiceConnectionStatus.Destroyed) {
        this.emit('voice_lost', { reason: 'voice connection destroyed' });
      }
    });
    this.connection.on('error', (e) => this.warn('voice connection error: ' + String((e && e.message) || e)));

    // Wait for the real media path (UDP + DAVE group), not just "looks joined".
    try {
      await entersState(this.connection, VoiceConnectionStatus.Ready, 60_000);
    } catch (e) {
      this.warn('join: connection did not reach Ready (' + String((e && e.message) || e) + '); last state=' + (this._lastConnState || '?'));
      throw e;
    }

    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    // Persistent player listeners drive the speak queue: when playback ends
    // (Idle) or errors, finish the current utterance and start the next one.
    this.player.on('stateChange', (oldS, newS) => {
      if (newS.status === AudioPlayerStatus.Idle && oldS.status !== AudioPlayerStatus.Idle) this.onPlayerIdle();
    });
    this.player.on('error', (e) => {
      this.warn('audio player error: ' + String((e && e.message) || e));
      this.onPlayerError(e);
    });
    this.connection.subscribe(this.player);

    this.state = 'ready';
    this.emit('voice_ready', {
      channelId: String(channelId),
      guildId: String(guildId),
      ssrc: 0, // @discordjs/voice owns the RTP layer; no single SSRC to report
      mode: 'dave_aead_xchacha20_poly1305',
      endpoint: '',
      localIp: '',
      localPort: 0,
    });
  }

  speak({ id, wavBase64 } = {}) {
    const utteranceId = String(id || ('s' + Date.now()));
    if (!wavBase64) throw new Error('speak needs wavBase64');
    if (this.state !== 'ready' || !this.connection || !this.player) {
      throw new Error('not in a voice channel (call join first)');
    }

    this.emit('speech_started', { id: utteranceId });
    const dir = this.ensureTempDir();
    const tmpPath = join(dir, 'speech-' + utteranceId.replace(/[^a-zA-Z0-9_-]/g, '') + '-' + Date.now() + '.wav');

    try {
      // Preprocess: decode → mono 48 kHz → normalize loudness → re-encode WAV.
      // This keeps TTS at a healthy level (quiet input makes Opus quantization
      // noise audible) and hands @discordjs/voice a clean 48 kHz mono file.
      let pcm = null;
      let wav;
      try {
        const parsed = parseWav(Buffer.from(wavBase64, 'base64'));
        pcm = normalizePcm(toMono48k(parsed));
        wav = encodeWav({ sampleRate: 48000, channels: 1, pcm });
      } catch (e) {
        this.warn('wav preprocessing failed (' + String((e && e.message) || e) + '); playing raw input');
        wav = Buffer.from(wavBase64, 'base64');
      }
      const durationMs = pcm ? Math.round((pcm.length / 48000) * 1000) : 0;
      const frames = pcm ? Math.max(1, Math.ceil(pcm.length / 960)) : 0; // 20 ms @ 48 kHz

      writeFileSync(tmpPath, wav);
      const resource = createAudioResource(tmpPath);
      const item = { id: utteranceId, resource, frames, durationMs, tempPath: tmpPath };
      // Play immediately when nothing is playing; otherwise queue it so
      // back-to-back speaks play sequentially instead of cutting each other off.
      if (!this.current) this.playItem(item);
      else this.queue.push(item);
    } catch (e) {
      try { unlinkSync(tmpPath); } catch { /* best effort */ }
      this.emit('speech_failed', { id: utteranceId, error: String((e && e.message) || e) });
    }
  }

  // Start playing a queued utterance.
  playItem(item) {
    this.current = item;
    this.player.play(item.resource);
  }

  // The player finished the current utterance: report it, clean up its temp
  // file, then start the next queued one (if any).
  onPlayerIdle() {
    const item = this.current;
    this.current = null;
    if (item) {
      try { unlinkSync(item.tempPath); } catch { /* best effort */ }
      this.emit('speech_done', { id: item.id, frames: item.frames, durationMs: item.durationMs });
    }
    const next = this.queue.shift();
    if (next) this.playItem(next);
  }

  // Playback errored: report it, clean up, then start the next queued one.
  onPlayerError(e) {
    const item = this.current;
    this.current = null;
    if (item) {
      try { unlinkSync(item.tempPath); } catch { /* best effort */ }
      this.emit('speech_failed', { id: item.id, error: String((e && e.message) || e) });
    }
    const next = this.queue.shift();
    if (next) this.playItem(next);
  }

  // --- listening (STT) -------------------------------------------------------

  // Start listening: subscribe to every speaking participant (except ourselves)
  // and run each finished phrase through the STT sidecar. Idempotent — calling
  // it again just updates the options for the next subscription.
  listen({ silenceMs, language, model, python } = {}) {
    if (this.state !== 'ready' || !this.connection) throw new Error('not in a voice channel (call join first)');
    if (silenceMs != null && Number.isFinite(Number(silenceMs))) {
      this.listenOptions.silenceMs = Math.max(100, Math.min(5000, Math.trunc(Number(silenceMs))));
    }
    if (language) this.listenOptions.language = String(language);
    if (model) this.listenOptions.model = String(model);
    if (python) this.listenOptions.python = String(python);
    if (this.listening) return;
    this.listening = true;
    this.bindSsrc();
    this.ensureStt(); // spawn the sidecar; the model loads in the background
    this.emit('listening', {
      silenceMs: this.listenOptions.silenceMs,
      language: this.listenOptions.language,
      model: this.listenOptions.model,
    });
  }

  // Stop listening (tear down the receive streams). The STT sidecar stays alive
  // so a later listen does not pay for the model again.
  unlisten() {
    if (!this.listening) return;
    this.listening = false;
    this.unbindSsrc();
    for (const userId of Array.from(this.listenStreams.keys())) this.teardownUser(userId);
    this.emit('unlistened', {});
  }

  // Hook the receiver's SSRC map: Discord sends a Speaking packet (op 4) when a
  // participant starts/stops speaking, so speakers are discovered dynamically
  // and each one gets a receive subscription (skipping ourselves — no echo).
  bindSsrc() {
    if (this._ssrcBound || !this.connection) return;
    const sm = this.connection.receiver.ssrcMap;
    this._ssrcHandlers = {
      create: (data) => this.onSsrcSeen(data),
      update: (existing, data) => this.onSsrcSeen(data),
      delete: (data) => this.onSsrcGone(data),
    };
    sm.on('create', this._ssrcHandlers.create);
    sm.on('update', this._ssrcHandlers.update);
    sm.on('delete', this._ssrcHandlers.delete);
    this._ssrcBound = true;
    // Catch speakers who were already talking when we started listening.
    if (sm.map && typeof sm.map.values === 'function') {
      for (const data of sm.map.values()) this.onSsrcSeen(data);
    }
  }

  unbindSsrc() {
    if (!this._ssrcBound) return;
    const sm = this.connection && this.connection.receiver && this.connection.receiver.ssrcMap;
    if (sm && this._ssrcHandlers) {
      sm.off('create', this._ssrcHandlers.create);
      sm.off('update', this._ssrcHandlers.update);
      sm.off('delete', this._ssrcHandlers.delete);
    }
    this._ssrcHandlers = null;
    this._ssrcBound = false;
  }

  onSsrcSeen(data) {
    if (!this.listening || !data || !data.userId) return;
    const userId = String(data.userId);
    if (!userId || userId === this.selfId) return; // never listen to ourselves
    this.subscribeUser(userId);
  }

  onSsrcGone(data) {
    if (!data || !data.userId) return;
    const userId = String(data.userId);
    if (this.listenStreams.has(userId)) this.teardownUser(userId);
  }

  // Subscribe to one participant: opus stream → prism decoder → PCM phrase
  // buffer. The stream ends after `silenceMs` of silence (AfterSilence); the
  // decoder then flushes and onPhraseEnd turns the buffer into a transcript.
  subscribeUser(userId) {
    if (!this.listening || !this.connection) return;
    if (this.listenStreams.has(userId)) return;
    const stream = this.connection.receiver.subscribe(userId, {
      end: { behavior: EndBehaviorType.AfterSilence, duration: this.listenOptions.silenceMs },
    });
    const decoder = new prismOpus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
    const entry = { userId, stream, decoder, chunks: [] };
    this.listenStreams.set(userId, entry);
    this.emit('user_subscribed', { userId });
    stream.on('error', (e) => this.warn('receive stream error (' + userId + '): ' + String((e && e.message) || e)));
    decoder.on('data', (c) => { entry.chunks.push(c); });
    // Natural end (AfterSilence) → pipe ends the decoder → flush → phrase done.
    stream.pipe(decoder);
    decoder.on('end', () => this.onPhraseEnd(entry));
    decoder.on('error', (e) => {
      this.warn('opus decoder error (' + userId + '): ' + String((e && e.message) || e));
      this.teardownUser(userId);
      if (this.listening) this.subscribeUser(userId); // keep listening
    });
    // When the receive stream closes (phrase ended or user gone) and we are
    // still listening, open a fresh subscription for the next phrase. The
    // receiver removes its own subscription on close before this fires.
    stream.on('close', () => {
      if (!this.listening) return;
      const cur = this.listenStreams.get(userId);
      if (cur && cur.stream === stream) {
        this.listenStreams.delete(userId);
        this.subscribeUser(userId);
      }
    });
  }

  teardownUser(userId) {
    const entry = this.listenStreams.get(userId);
    if (!entry) return;
    this.listenStreams.delete(userId);
    try { entry.stream.destroy(); } catch { /* best effort */ }
    try { entry.decoder.destroy(); } catch { /* best effort */ }
  }

  // A phrase is complete (the receive stream ended after silence): turn the
  // buffered PCM into a 16 kHz mono WAV and hand it to the STT sidecar.
  onPhraseEnd(entry) {
    const pcm = Buffer.concat(entry.chunks);
    entry.chunks = [];
    // stereo 16-bit 48 kHz → 192000 bytes per second of audio
    const audioMs = Math.round(pcm.length / 192);
    if (pcm.length < 192 * 400) return; // shorter than ~0.4 s — noise, skip STT
    this.emit('user_speech', { userId: entry.userId, audioMs });
    this.prepareStt(entry.userId, pcm, audioMs).catch((e) => {
      this.warn('stt prepare failed (' + entry.userId + '): ' + String((e && e.message) || e));
    });
  }

  async prepareStt(userId, pcm, audioMs) {
    const username = await this.resolveUsername(userId);
    const id = 't' + (++this.sttSeq) + '-' + Date.now();
    const wav = toSttWav(pcm, { sampleRate: 48000, channels: 2 });
    const wavPath = join(this.ensureTempDir(), 'stt-' + id + '.wav');
    writeFileSync(wavPath, wav);
    const stt = this.ensureStt();
    stt.pending.set(id, { userId, username, audioMs, wavPath, language: this.listenOptions.language });
    this.writeStt(stt, { cmd: 'transcribe', id, wavPath, language: this.listenOptions.language });
  }

  // Best-effort display name for a speaker (cache first, REST fallback).
  async resolveUsername(userId) {
    try {
      const cached = this.client && this.client.users.cache.get(userId);
      if (cached && cached.username) return String(cached.username);
      const user = await this.client.users.fetch(userId);
      return String((user && user.username) || '');
    } catch { return ''; }
  }

  // --- STT sidecar (faster-whisper) -------------------------------------------

  // Spawn (or reuse) the Python STT sidecar. The model loads in the background;
  // transcriptions queue until it is ready.
  ensureStt() {
    if (this.stt && !this.stt.ended) return this.stt;
    const script = join(dirname(fileURLToPath(import.meta.url)), 'stt-sidecar.py');
    const py = this.listenOptions.python || process.env.STT_PYTHON || 'python';
    const proc = spawn(py, [script], {
      env: {
        ...process.env,
        STT_MODEL: this.listenOptions.model,
        STT_LANGUAGE: this.listenOptions.language,
        STT_DEVICE: process.env.STT_DEVICE || 'cpu',
        STT_COMPUTE: process.env.STT_COMPUTE || 'int8',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stt = { proc, pending: new Map(), ended: false, stderrTail: '' };
    this.stt = stt;
    this.emit('stt_state', { stage: 'sidecar-starting', model: this.listenOptions.model, python: py });
    let buf = '';
    proc.stdout.on('data', (chunk) => {
      buf += String(chunk);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { this.warn('stt sidecar: non-JSON line: ' + line.slice(0, 120)); continue; }
        this.onSttLine(stt, obj);
      }
    });
    proc.stderr.on('data', (chunk) => {
      stt.stderrTail = (stt.stderrTail + String(chunk)).slice(-2000); // keep the tail for diagnostics
    });
    proc.on('error', (e) => {
      stt.ended = true;
      this.warn('stt sidecar spawn error: ' + String((e && e.message) || e) + ' (is Python installed and on PATH?)');
      this.failPendingStt(stt, 'sidecar spawn failed');
    });
    proc.on('exit', (code) => {
      if (stt.ended) return;
      stt.ended = true;
      this.stt = null;
      this.emit('stt_state', { stage: 'sidecar-exited', code: code == null ? -1 : code, stderr: stt.stderrTail.slice(-300) });
      this.failPendingStt(stt, 'sidecar exited (code ' + String(code) + ')');
    });
    return stt;
  }

  writeStt(stt, obj) {
    if (!stt.proc.stdin || !stt.proc.stdin.writable) throw new Error('stt sidecar stdin closed');
    stt.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  onSttLine(stt, obj) {
    const type = String(obj.type || '');
    if (type === 'ready' || type === 'model-loading') {
      this.emit('stt_state', { stage: type, model: obj.model || this.listenOptions.model });
      return;
    }
    if (obj.id && stt.pending.has(String(obj.id))) {
      const id = String(obj.id);
      const p = stt.pending.get(id);
      stt.pending.delete(id);
      try { unlinkSync(p.wavPath); } catch { /* best effort */ }
      if (obj.error) {
        this.emit('stt_failed', { id, userId: p.userId, error: String(obj.error) });
      } else {
        this.emit('transcript', {
          id,
          userId: p.userId,
          username: p.username || '',
          text: String(obj.text == null ? '' : obj.text),
          language: String(obj.language || p.language || ''),
          durationMs: Number(obj.durationMs) || 0,
          audioMs: p.audioMs || 0,
        });
      }
    }
  }

  failPendingStt(stt, reason) {
    for (const [id, p] of stt.pending) {
      try { unlinkSync(p.wavPath); } catch { /* best effort */ }
      this.emit('stt_failed', { id, userId: p.userId, error: reason });
    }
    stt.pending.clear();
  }

  leave() {
    // Stop listening first so the receive streams do not try to finalize while
    // the connection is being torn down.
    if (this.listening) {
      this.listening = false;
      this.unbindSsrc();
      for (const userId of Array.from(this.listenStreams.keys())) this.teardownUser(userId);
    }
    // Detach the queue first so the player-stop state change doesn't try to
    // finish or advance utterances.
    for (const item of this.queue) { try { unlinkSync(item.tempPath); } catch { /* best effort */ } }
    if (this.current) { try { unlinkSync(this.current.tempPath); } catch { /* best effort */ } }
    this.queue = [];
    this.current = null;
    if (this.player) {
      try { this.player.stop(true); } catch { /* best effort */ }
      this.player = null;
    }
    if (this.connection) {
      try { this.connection.destroy(); } catch { /* best effort */ }
      this.connection = null;
    }
    this.state = 'idle';
    this.emit('voice_left', {});
  }

  destroy() {
    this.leave();
    // Kill the STT sidecar so the loaded model does not linger in memory.
    if (this.stt && this.stt.proc) {
      try { this.stt.proc.stdin.end(); } catch { /* best effort */ }
      try { this.stt.proc.kill(); } catch { /* best effort */ }
      this.stt = null;
    }
    if (this.client) {
      try { this.client.destroy(); } catch { /* best effort */ }
      this.client = null;
    }
    if (this.tempDir) {
      try { rmSync(this.tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
      this.tempDir = null;
    }
  }
}

// --- NDJSON child loop (only when run directly, not when imported) -----------

function out(obj) {
  try { process.stdout.write(JSON.stringify(obj) + '\n'); } catch { /* stdout closed */ }
}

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
          case 'listen':
            conn.listen({ silenceMs: cmd.silenceMs, language: cmd.language, model: cmd.model, python: cmd.python });
            break;
          case 'unlisten':
            conn.unlisten();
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
    try { if (conn) conn.destroy(); } catch { /* best effort */ }
    process.exit(0);
  });
}
