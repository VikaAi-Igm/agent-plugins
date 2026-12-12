// diag-quality.mjs — end-to-end encoding/format diagnostic for the voice chain.
// Measures, on a real Astra-sidecar synthesis:
//   1. WAV header field consistency (format tag, channels, rate, byte rate,
//      block align, bits, data size).
//   2. PCM statistics (min/max/mean/RMS, clipping, sample-to-sample jumps =
//      click/pop detector, DC offset, zero-crossing rate).
//   3. Spectral bandwidth via Goertzel at key frequencies (is the high band
//      actually present, or is the signal low-passed?).
//   4. Opus round-trip fidelity: encode 20 ms frames then decode back, with a
//      small delay search for Opus algorithmic latency, report SNR in dB.
// Run: node diag-quality.mjs   (launches the real sidecar; ~20-40 s)
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve as resolvePath } from 'node:path';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));

const { parseWav, toMono48k, splitFrames, loadOpusDefault, normalizePcm } = await import('./voice-helper.mjs');
const shimMod = await import(pathToFileURL(resolvePath(HERE, '..', '..', 'astra-ref', 'voice', 'astra-tts.mjs')).href);

const TEXT = 'Проверка кодировки: шипящие, свист и звонкие согласные — полный частотный диапазон должен быть чистым.';

// --- WAV header inspection -------------------------------------------------
function inspectWavHeader(buf) {
  const out = { chunks: [] };
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    out.error = 'not RIFF/WAVE';
    return out;
  }
  out.riffType = buf.toString('ascii', 8, 12);
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = buf.subarray(pos + 8, pos + 8 + size);
    out.chunks.push(id + ':' + size);
    if (id === 'fmt ') {
      out.fmt = {
        formatTag: body.readUInt16LE(0),
        channels: body.readUInt16LE(2),
        sampleRate: body.readUInt32LE(4),
        byteRate: body.readUInt32LE(8),
        blockAlign: body.readUInt16LE(12),
        bits: body.readUInt16LE(14),
        fmtSize: size,
      };
    } else if (id === 'data') {
      out.dataSize = size;
    }
    pos += 8 + size + (size % 2);
  }
  return out;
}

// --- PCM statistics ---------------------------------------------------------
function pcmStats(pcm, sampleRate) {
  let min = 32767, max = -32768, sum = 0, sumSq = 0, clipped = 0, maxDelta = 0, zc = 0;
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    sumSq += v * v;
    if (v >= 32700 || v <= -32700) clipped += 1;
    if (i > 0) {
      const d = Math.abs(v - pcm[i - 1]);
      if (d > maxDelta) maxDelta = d;
      if ((v >= 0) !== (pcm[i - 1] >= 0)) zc += 1;
    }
  }
  const n = pcm.length || 1;
  const dur = pcm.length / sampleRate;
  return {
    samples: pcm.length,
    durationSec: +dur.toFixed(3),
    min, max,
    mean: +(sum / n).toFixed(1),
    rms: +Math.sqrt(sumSq / n).toFixed(1),
    clipped,
    maxDelta,
    zcPerSec: dur > 0 ? Math.round(zc / dur) : 0,
  };
}

// --- Goertzel band energies (relative to total signal energy) ---------------
function bandEnergies(pcm, sampleRate, freqs) {
  let totalSq = 0;
  for (let i = 0; i < pcm.length; i++) totalSq += pcm[i] * pcm[i];
  const N = pcm.length;
  return freqs.map((f) => {
    const w = 2 * Math.PI * f / sampleRate;
    const coeff = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < N; i++) {
      const s0 = pcm[i] + coeff * s1 - s2;
      s2 = s1; s1 = s0;
    }
    const power = s1 * s1 + s2 * s2 - coeff * s1 * s2;
    return { hz: f, rel: totalSq > 0 ? +(power / totalSq).toFixed(5) : 0 };
  });
}

// --- Opus round-trip SNR with delay search ----------------------------------
// opusscript's decode() returns one byte per PCM sample-cell, laid out as
// [lo, hi] pairs (the C++ writer stores the low byte at pcm[2i] and the high
// byte at pcm[2i+1], each as its own short). So the decoded Buffer is 2 bytes
// per sample and a sample is reconstructed as readInt16LE(2i) — NOT as a plain
// 16-bit LE stream read at stride 4. toInt16 below does exactly that.
function toInt16(x) {
  if (x instanceof Int16Array) return x;
  const out = new Int16Array(Math.floor(x.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = x.readInt16LE(i * 2);
  return out;
}
function bestSnr(ref, dec, maxDelaySamples, step) {
  let best = -Infinity, bestOff = 0;
  for (let off = 0; off <= maxDelaySamples; off += step) {
    let se = 0, sig = 0;
    const n = Math.min(ref.length, dec.length - off);
    if (n < 200) continue;
    for (let i = 0; i < n; i++) {
      const err = dec[i + off] - ref[i];
      se += err * err;
      sig += ref[i] * ref[i];
    }
    const snr = se > 0 ? 10 * Math.log10(sig / se) : Infinity;
    if (snr > best) { best = snr; bestOff = off; }
  }
  return { snr: +best.toFixed(2), delayMs: +(bestOff / 48).toFixed(2) };
}

// --- run --------------------------------------------------------------------
const shim = await shimMod.startShim(0);
let launched = null;
let report = {};
try {
  launched = await shimMod.launchSidecar(shim.port);
  const wav = await shimMod.synthesize(TEXT, { port: launched.capabilityPort, deadlineMs: 60000 });

  // 1. Header
  const hdr = inspectWavHeader(wav);
  report.header = hdr;
  if (hdr.fmt) {
    const f = hdr.fmt;
    const expectedByteRate = f.sampleRate * f.channels * f.bits / 8;
    const expectedBlockAlign = f.channels * f.bits / 8;
    const samplesFromData = hdr.dataSize / expectedBlockAlign;
    report.headerChecks = {
      byteRateOk: f.byteRate === expectedByteRate,
      blockAlignOk: f.blockAlign === expectedBlockAlign,
      dataSizeConsistent: Math.abs(samplesFromData - Math.round(samplesFromData)) < 0.01,
      pcmTag: f.formatTag === 0x0001,
      floatTag: f.formatTag === 0x0003,
    };
  }

  // 2. PCM
  const parsed = parseWav(wav);
  report.parsed = { sampleRate: parsed.sampleRate, channels: parsed.channels, bits: parsed.bits, pcmLength: parsed.pcm.length };
  report.sourceStats = pcmStats(parsed.pcm, parsed.sampleRate);

  // 3. Resample + normalize + spectral
  const pcm48 = normalizePcm(toMono48k(parsed));
  report.resampledStats = pcmStats(pcm48, 48000);
  report.bands = bandEnergies(pcm48, 48000, [250, 500, 1000, 2000, 4000, 8000, 12000, 16000, 20000]);

  // 4. Opus round-trip
  const frames = splitFrames(pcm48);
  const opus = loadOpusDefault();
  const decAll = [];
  try {
    for (const fr of frames) {
      const enc = opus.encode(fr, 960);
      // decode() takes just the packet; it returns len*2 bytes of [lo, hi] pairs.
      const d = toInt16(opus.decode(enc));
      for (let i = 0; i < d.length; i++) decAll.push(d[i]);
    }
  } finally { if (typeof opus.delete === 'function') opus.delete(); }
  const dec = Int16Array.from(decAll);
  report.opus = {
    frames: frames.length,
    decodedSamples: dec.length,
    // Opus is mode/frame-size adaptive, so its algorithmic delay is not fixed:
    // a narrow-band sine aligns at ~10 ms while full-band speech lands near
    // ~28 ms. Search a generous 50 ms window at 1-sample resolution so the
    // SNR is measured at the true alignment instead of a truncated one.
    ...bestSnr(pcm48, dec, 2400, 1),
  };
} finally {
  try { if (launched) launched.proc.kill(); } catch { /* already gone */ }
  try { await shim.close(); } catch { /* already closed */ }
}

console.log(JSON.stringify(report, null, 2));