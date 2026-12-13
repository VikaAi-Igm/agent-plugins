// Voice selftest for @local/agent-discord (built on @discordjs/voice).
//
// Covers the parts we control: the pure audio helpers (parseWav / toMono48k /
// normalizePcm / encodeWav), the speak preprocessing pipeline, and the
// VoiceConnection lifecycle. @discordjs/voice owns the transport (signalling,
// DAVE, Opus, UDP), so no live Discord channel is needed here — those paths
// are exercised by the live test instead.
//
// Run: node voice-selftest.mjs   (exit 1 on any failure)
import { existsSync, rmSync } from 'node:fs';
import { GatewayIntentBits } from 'discord.js';

const TOKEN = 'mock-token-123';

const {
  VoiceConnection, parseWav, toMono, toMono48k, toStt16k, toSttWav, normalizePcm, encodeWav,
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

// Build a WAV buffer for a given format (test fixture, not part of the impl).
function buildWav({ sampleRate = 44100, channels = 1, bits = 16, float = false, pcm }) {
  const bytesPerSample = bits / 8;
  const blockAlign = channels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataBytes = pcm.length * bytesPerSample;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // fmt chunk size (PCM / IEEE float)
  buf.writeUInt16LE(float ? 0x0003 : 0x0001, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bits, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  let off = 44;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i];
    if (float) { buf.writeFloatLE(v, off); off += 4; }
    else if (bits === 8) { buf.writeUInt8(Math.max(0, Math.min(255, Math.round(v) + 128)), off); off += 1; }
    else if (bits === 16) { buf.writeInt16LE(v, off); off += 2; }
    else if (bits === 24) { buf.writeIntLE(v << 8, off, 3); off += 3; }
    else if (bits === 32) { buf.writeInt32LE(v, off); off += 4; }
  }
  return buf;
}

// ------------------------------------------------------------------ parseWav
await T('parseWav: 16-bit mono 44.1 kHz decodes to Int16 PCM', () => {
  const pcm = Int16Array.from({ length: 100 }, (_, i) => (i - 50) * 100);
  const out = parseWav(buildWav({ sampleRate: 44100, channels: 1, bits: 16, pcm }));
  return (out.sampleRate === 44100 && out.channels === 1 && out.bits === 16
    && out.pcm.length === 100 && out.pcm[50] === 0)
    || JSON.stringify({ sr: out.sampleRate, ch: out.channels, bits: out.bits, n: out.pcm.length });
});

await T('parseWav: stereo keeps channel count and sample count', () => {
  const pcm = Int16Array.from({ length: 200 }, (_, i) => i - 100);
  const out = parseWav(buildWav({ sampleRate: 48000, channels: 2, bits: 16, pcm }));
  return (out.channels === 2 && out.pcm.length === 200) || 'ch=' + out.channels + ' n=' + out.pcm.length;
});

await T('parseWav: 8-bit unsigned decodes with the right depth', () => {
  const pcm = Int16Array.from({ length: 50 }, (_, i) => ((i % 2) * 2 - 1) * 100);
  const out = parseWav(buildWav({ sampleRate: 22050, channels: 1, bits: 8, pcm }));
  return (out.bits === 8 && out.pcm.length === 50 && out.sampleRate === 22050)
    || 'bits=' + out.bits + ' n=' + out.pcm.length;
});

await T('parseWav: 24-bit decodes with the right depth', () => {
  const pcm = Int16Array.from({ length: 60 }, (_, i) => ((i % 3) * 2 - 1) * 8000);
  const out = parseWav(buildWav({ sampleRate: 32000, channels: 1, bits: 24, pcm }));
  return (out.bits === 24 && out.pcm.length === 60) || 'bits=' + out.bits + ' n=' + out.pcm.length;
});

await T('parseWav: 32-bit IEEE float decodes into range', () => {
  const pcm = Float32Array.from({ length: 40 }, (_, i) => Math.sin(i / 4) * 0.5);
  const out = parseWav(buildWav({ sampleRate: 44100, channels: 1, bits: 32, float: true, pcm }));
  let inRange = true;
  for (let i = 0; i < out.pcm.length; i++) if (out.pcm[i] > 32767 || out.pcm[i] < -32768) inRange = false;
  return (out.pcm.length === 40 && inRange) || 'n=' + out.pcm.length + ' inRange=' + inRange;
});

await T('parseWav: non-RIFF input throws', () => {
  try { parseWav(Buffer.from('THIS IS NOT A WAV FILE, NOT EVEN CLOSE')); return 'did not throw'; }
  catch { return true; }
});

// ----------------------------------------------------------------- toMono48k
await T('toMono48k: stereo 44.1 kHz → mono 48 kHz (downmix + resample)', () => {
  const pcm = Int16Array.from({ length: 4410 }, (_, i) => ((i % 2 === 0 ? 1 : -1)) * 10000);
  const out = toMono48k({ sampleRate: 44100, channels: 2, pcm });
  // 4410 stereo samples = 2205 frames; 2205 * 48000/44100 = 2400 output samples.
  const expected = Math.round((4410 / 2) * 48000 / 44100);
  return Math.abs(out.length - expected) <= 5 || 'len=' + out.length + ' expected ~' + expected;
});

await T('toMono48k: already 48 kHz mono passes through untouched', () => {
  const pcm = Int16Array.from({ length: 960 }, (_, i) => i);
  const out = toMono48k({ sampleRate: 48000, channels: 1, pcm });
  return (out === pcm) || 'passthrough returned a different buffer';
});

await T('toMono48k: upsampling 8 kHz → 48 kHz scales the length', () => {
  const pcm = Int16Array.from({ length: 800 }, (_, i) => ((i % 2) * 2 - 1) * 8000);
  const out = toMono48k({ sampleRate: 8000, channels: 1, pcm });
  // 800 samples at 8 kHz → 800 * 48000/8000 = 4800 samples at 48 kHz.
  const expected = Math.round(800 * 48000 / 8000);
  return Math.abs(out.length - expected) <= 5 || 'len=' + out.length + ' expected ~' + expected;
});

await T('toMono48k: output is finite and within Int16 range', () => {
  const pcm = Int16Array.from({ length: 4410 * 2 }, (_, i) => (i % 7) * 4000 - 12000);
  const out = toMono48k({ sampleRate: 44100, channels: 2, pcm });
  let bad = 0;
  for (let i = 0; i < out.length; i++) if (!Number.isFinite(out[i]) || out[i] > 32767 || out[i] < -32768) bad++;
  return bad === 0 || bad + ' out-of-range samples';
});

// ------------------------------------------------------------- normalizePcm
await T('normalizePcm: removes DC offset and peaks at the target', () => {
  // Signal with a +5000 DC offset and ±10000 amplitude.
  const pcm = Int16Array.from({ length: 1000 }, (_, i) => 5000 + Math.round(Math.sin(i / 10) * 10000));
  const out = normalizePcm(pcm, 28000);
  let peak = 0, sum = 0;
  for (let i = 0; i < out.length; i++) { peak = Math.max(peak, Math.abs(out[i])); sum += out[i]; }
  const mean = sum / out.length;
  return (peak >= 27000 && peak <= 28100 && Math.abs(mean) < 50)
    || 'peak=' + peak + ' mean=' + mean.toFixed(1);
});

await T('normalizePcm: silence passes through unchanged', () => {
  const pcm = new Int16Array(100); // all zeros → peak < 1
  const out = normalizePcm(pcm);
  return (out === pcm) || 'silence was modified';
});

await T('normalizePcm: honours a custom target peak', () => {
  const pcm = Int16Array.from({ length: 500 }, (_, i) => Math.round(Math.sin(i / 5) * 3000));
  const out = normalizePcm(pcm, 16000);
  let peak = 0;
  for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
  return (peak >= 15000 && peak <= 16100) || 'peak=' + peak + ' expected ~16000';
});

// ----------------------------------------------------------------- encodeWav
await T('encodeWav: produces a valid RIFF/WAVE buffer', () => {
  const pcm = Int16Array.from({ length: 480 }, (_, i) => Math.round(Math.sin(i / 8) * 20000));
  const wav = encodeWav({ sampleRate: 48000, channels: 1, pcm });
  return (wav.toString('ascii', 0, 4) === 'RIFF' && wav.toString('ascii', 8, 12) === 'WAVE'
    && wav.length === 44 + pcm.length * 2) || 'bad header or length';
});

await T('encodeWav → parseWav round-trip preserves the PCM', () => {
  const pcm = Int16Array.from({ length: 960 }, (_, i) => Math.round(Math.sin(i / 6) * 15000));
  const out = parseWav(encodeWav({ sampleRate: 48000, channels: 1, pcm }));
  let match = out.sampleRate === 48000 && out.channels === 1 && out.pcm.length === pcm.length;
  if (match) for (let i = 0; i < pcm.length; i++) if (out.pcm[i] !== pcm[i]) { match = false; break; }
  return match || 'round-trip mismatch';
});

// -------------------------------------------------- VoiceConnection lifecycle
await T('VoiceConnection.arm: stores a token; arm without one throws', async () => {
  const conn = new VoiceConnection({ onEvent: () => {} });
  await conn.arm({ token: TOKEN });
  if (conn.token !== TOKEN) return 'token not stored';
  const conn2 = new VoiceConnection({ onEvent: () => {} });
  try { await conn2.arm({}); return 'no-token arm did not throw'; }
  catch { return true; }
});

await T('VoiceConnection.ensureClient: creates and caches a client with voice intents', () => {
  const conn = new VoiceConnection({ token: TOKEN, onEvent: () => {} });
  const c1 = conn.ensureClient();
  const c2 = conn.ensureClient();
  if (!c1 || c1 !== c2) { try { c1 && c1.destroy(); } catch { /* noop */ } return 'client not cached'; }
  // Best-effort: verify the voice intents are set (tolerant of the options shape).
  let intentsOk = true;
  try {
    const intents = (c1.options && c1.options.intents) || c1.intents;
    if (intents && typeof intents.has === 'function') {
      intentsOk = intents.has(GatewayIntentBits.Guilds) && intents.has(GatewayIntentBits.GuildVoiceStates);
    }
  } catch { /* intents shape unexpected — do not fail on it */ }
  try { c1.destroy(); } catch { /* noop */ }
  return intentsOk || 'missing Guilds/GuildVoiceStates intent';
});

await T('VoiceConnection.ensureTempDir: creates the temp directory', () => {
  const conn = new VoiceConnection({ token: TOKEN, onEvent: () => {} });
  const dir = conn.ensureTempDir();
  const ok = typeof dir === 'string' && existsSync(dir);
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* noop */ }
  return ok || 'temp dir not created: ' + dir;
});

await T('VoiceConnection.join: without a token throws a clear error', async () => {
  const conn = new VoiceConnection({ onEvent: () => {} });
  try { await conn.join({ channelId: '1', guildId: '2' }); return 'no-token join did not throw'; }
  catch (e) { return /token/i.test(String((e && e.message) || e)) || 'wrong error: ' + e; }
});

await T('VoiceConnection.speak: before join throws "not in a voice channel"', () => {
  const conn = new VoiceConnection({ token: TOKEN, onEvent: () => {} });
  try {
    conn.speak({ id: 'x', wavBase64: Buffer.from('fake-wav').toString('base64') });
    return 'speak-before-join did not throw';
  } catch (e) {
    return /voice channel/i.test(String((e && e.message) || e)) || 'wrong error: ' + e;
  }
});

// ---------------------------------------------------- speak preprocessing
await T('speak preprocessing: WAV → mono 48 kHz normalized WAV', () => {
  // Replicate the speak() preprocessing pipeline and verify the output shape.
  const src = Int16Array.from({ length: 4410 }, (_, i) => 3000 + Math.round(Math.sin(i / 9) * 6000));
  const srcWav = buildWav({ sampleRate: 44100, channels: 2, bits: 16, pcm: src });
  const parsed = parseWav(srcWav);
  const pcm = normalizePcm(toMono48k(parsed));
  const out = parseWav(encodeWav({ sampleRate: 48000, channels: 1, pcm }));
  if (out.sampleRate !== 48000 || out.channels !== 1) return 'not 48k mono: ' + out.sampleRate + '/' + out.channels;
  let peak = 0;
  for (let i = 0; i < out.pcm.length; i++) peak = Math.max(peak, Math.abs(out.pcm[i]));
  return (peak >= 27000 && peak <= 28100) || 'peak not normalized: ' + peak;
});

// ------------------------------------------------------------------ STT path
await T('toStt16k: stereo 48 kHz → mono 16 kHz (downmix + decimate)', () => {
  // 1 second of stereo 48 kHz → 1 second of mono 16 kHz = 16000 samples.
  const pcm = Int16Array.from({ length: 48000 * 2 }, (_, i) => (i % 2 === 0 ? 8000 : -8000));
  const out = toStt16k({ sampleRate: 48000, channels: 2, pcm });
  return (out.length >= 15990 && out.length <= 16010) || 'len=' + out.length + ' expected ~16000';
});

await T('toSttWav: raw decoder PCM → valid 16 kHz mono WAV', () => {
  // 0.5 s of stereo 48 kHz 16-bit interleaved (the prism-media decoder output).
  const frames = 24000;
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin(i / 20) * 10000);
    buf.writeInt16LE(v, i * 4);
    buf.writeInt16LE(v, i * 4 + 2);
  }
  const wav = toSttWav(buf, { sampleRate: 48000, channels: 2 });
  const out = parseWav(wav);
  return (out.sampleRate === 16000 && out.channels === 1 && out.pcm.length >= 7990 && out.pcm.length <= 8010)
    || 'sr=' + out.sampleRate + ' ch=' + out.channels + ' n=' + out.pcm.length;
});

await T('toMono: generic target rate (pass-through when already mono at target)', () => {
  const pcm = Int16Array.from({ length: 16000 }, (_, i) => i % 100);
  const out = toMono({ sampleRate: 16000, channels: 1, pcm }, 16000);
  return (out === pcm || (out.length === pcm.length && out[0] === pcm[0])) || 'pass-through broken';
});

await T('VoiceConnection.listen: before join throws "not in a voice channel"', () => {
  const conn = new VoiceConnection({ token: TOKEN, onEvent: () => {} });
  try { conn.listen({}); return 'listen-before-join did not throw'; }
  catch (e) { return /voice channel/i.test(String((e && e.message) || e)) || 'wrong error: ' + e; }
});

// ---------------------------------------------------------------------- итог
let failed = 0;
for (const [label, ok, detail] of results) {
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (detail ? '  ' + detail : ''));
  if (!ok) failed += 1;
}
console.log('итог голосовой самопроверки: ' + (results.length - failed) + '/' + results.length + ' — ' + (failed === 0 ? 'чисто' : 'есть провалы'));
process.exit(failed === 0 ? 0 : 1);