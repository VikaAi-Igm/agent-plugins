// stt-offline-test.mjs — offline STT verification (no live Discord).
//
// Synthesizes a Russian phrase with the Astra TTS sidecar, transcribes it with
// stt-sidecar.py (faster-whisper), and checks the transcript. The first run
// downloads the faster-whisper model from HuggingFace (~74 MB for "base"), so
// allow a generous timeout.
//
// Run: node stt-offline-test.mjs   (exit 1 on failure)
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, resolve as resolvePath } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

// 1. Synthesize a Russian phrase with the Astra TTS shim.
const shimMod = await import(pathToFileURL(resolvePath(HERE, '..', '..', 'astra-ref', 'voice', 'astra-tts.mjs')).href);
const shim = await shimMod.startShim(0);
const launched = await shimMod.launchSidecar(shim.port);
const phrase = 'Привет, это проверка распознавания речи.';
const wav = await shimMod.synthesize(phrase, { port: launched.capabilityPort, deadlineMs: 60000 });
const wavPath = join(tmpdir(), 'agent-discord-stt-offline.wav');
writeFileSync(wavPath, wav);
console.log('synthesized:', phrase, '| WAV', (wav.length / 1024).toFixed(0), 'KB');
try { await shim.close(); } catch { /* already closed */ }
try { launched.proc.kill(); } catch { /* already gone */ }

// 2. Transcribe with stt-sidecar.py over NDJSON.
const py = process.env.STT_PYTHON || 'python';
const proc = spawn(py, [join(HERE, 'stt-sidecar.py')], {
  env: { ...process.env, STT_MODEL: 'base', STT_LANGUAGE: 'ru', STT_DEVICE: 'cpu', STT_COMPUTE: 'int8' },
  stdio: ['pipe', 'pipe', 'pipe'],
});
const lines = [];
let buf = '';
proc.stdout.on('data', (c) => {
  buf += String(c);
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (line) { lines.push(line); console.log('sidecar:', line); }
  }
});
proc.stderr.on('data', (c) => process.stderr.write('[sidecar stderr] ' + String(c)));
proc.stdin.write(JSON.stringify({ cmd: 'transcribe', id: 't1', wavPath, language: 'ru' }) + '\n');

// Wait for the transcript line (id t1 with text or error). The first run pays
// for the model download, so allow up to 4 minutes.
const t0 = Date.now();
await new Promise((resolve, reject) => {
  const iv = setInterval(() => {
    const done = lines.some((l) => {
      try { const o = JSON.parse(l); return o.id === 't1' && (o.text !== undefined || o.error); } catch { return false; }
    });
    if (done) { clearInterval(iv); resolve(); }
    else if (Date.now() - t0 > 240000) { clearInterval(iv); reject(new Error('timeout waiting for transcript')); }
  }, 250);
});
try { proc.stdin.end(); } catch { /* already closed */ }
try { proc.kill(); } catch { /* already gone */ }

// 3. Verify the transcript.
const trLine = lines.find((l) => { try { return JSON.parse(l).id === 't1'; } catch { return false; } });
const tr = JSON.parse(trLine);
if (tr.error) { console.error('STT FAILED:', tr.error); process.exit(1); }
console.log('transcript:', JSON.stringify(tr.text), '| language:', tr.language, '| STT', tr.durationMs + 'ms', '| audio', tr.audioMs + 'ms');
const ok = /привет/i.test(tr.text) || /проверк/i.test(tr.text) || /реч/i.test(tr.text);
console.log(ok ? 'STT OFFLINE TEST OK' : 'STT transcript mismatch — check manually');
process.exit(ok ? 0 : 1);