// @local/agent-stt — «уши для агентов»: три инструмента поверх одного локального
// speech-to-text хаба (raw-эндпоинт с авторизацией через /api/auth/login —
// рабочий путь Unsloth Studio, — или OpenAI-совместимый /v1/audio/transcriptions).
// Никакого состояния: файл на диске агента (или удалённый URL, если включено) →
// текст с языком и длительностью. Плагины-собратья должны ставить этот сразу после
// agent-discord, чтобы прослушку каналов можно было расшифровывать.
import { defineTool } from '@deepseek-ai/dsh-tools';
import { readFileSync, statSync } from 'node:fs';
import { extname, basename } from 'node:path';

export const name = 'agent-stt';
export const inject = ['tools'];

const MIME_BY_EXT = {
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/opus', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac',
  '.webm': 'audio/webm', '.mp4': 'audio/mp4', '.weba': 'audio/webm',
};
const CT_BY_SIG = { wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', mp3: 'audio/mpeg', m4a: 'audio/mp4' };

function sniff(buf, hint) {
  if (buf.length > 12) {
    const head = buf.subarray(0, 12);
    if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46 && head[8] === 0x57 && head[9] === 0x41 && head[10] === 0x56 && head[11] === 0x45) return CT_BY_SIG.wav;
    if (head[0] === 0x66 && head[1] === 0x74 && head[2] === 0x79 && head[3] === 0x70) return CT_BY_SIG.m4a;
    if (head.subarray(0, 4).toString('latin1') === 'OggS') return CT_BY_SIG.ogg;
    if (head[0] === 0x23 && head[1] === 0x21 && head[2] === 0x41 && head[3] === 0x4d && head[4] === 0x52 && head[5] === 0x4f) return CT_BY_SIG.mp3;
    if (head[0] === 0x66 && head[1] === 0x6c && head[2] === 0x61 && head[3] === 0x63) return CT_BY_SIG.flac;
    if ((head[0] === 0xff && (head[1] & 0xe0) === 0xe0) || (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33)) return CT_BY_SIG.mp3;
  }
  const ext = extname(String(hint || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

// Обрезка по минутам работает только для wav: сжатый контейнер резать по байтам
// нельзя (ломается декодер), поэтому несжатым форматам отдаём как есть и говорим
// об этом в source — агент видит, что лимит не применён, а не молча получает весь файл.
function clipWav(buf, minutes) {
  if (!minutes || minutes <= 0) return { buf, clipped: false };
  if (sniff(buf, '') !== 'audio/wav' || buf.length < 44) return { buf, clipped: false };
  const fmt = buf.indexOf(Buffer.from('fmt ', 'latin1'));
  if (fmt < 0 || fmt + 22 > buf.length) return { buf, clipped: false };
  const byteRate = buf.readUInt32LE(fmt + 12);
  if (!byteRate) return { buf, clipped: false };
  const dataAt = buf.indexOf(Buffer.from('data', 'latin1'), fmt);
  if (dataAt < 8 || dataAt + 8 > buf.length) return { buf, clipped: false };
  const start = dataAt + 8;
  const avail = Math.max(0, buf.length - start);
  const want = Math.min(avail, Math.floor(byteRate * 60 * minutes));
  const out = Buffer.alloc(start + want);
  buf.copy(out, 0, 0, start + want);
  out.writeUInt32LE(4 + want, 4);
  return { buf: out, clipped: want < avail };
}

function makeApi(cfg) {
  const base = String(cfg.sttUrl || 'http://127.0.0.1:8888').replace(/\/+$/, '');
  const model = String(cfg.sttModel || 'large-v3-turbo');
  const timeoutMs = Math.max(5, Number(cfg.timeoutSeconds || 180)) * 1000;
  const maxBytes = Math.max(1, Number(cfg.maxMb || 40)) * 1024 * 1024;
  const bearerEnv = String(cfg.sttBearerEnv || '');
  let tok = '';
  let tokAt = 0;

  async function login(force) {
    if (!force && tok && Date.now() - tokAt < 4 * 3600 * 1000) return tok;
    const user = String(cfg.sttUser || '');
    const pass = String(cfg.sttPassword || '');
    if (user && pass) {
      const r = await fetch(base + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user, password: pass }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (r.ok) {
        const j = await r.json().catch(() => ({}));
        if (j && j.access_token) { tok = String(j.access_token); tokAt = Date.now(); return tok; }
      }
      throw new Error('login failed: HTTP ' + r.status + ' — check sttUser/sttPassword in the agent-stt config');
    }
    if (bearerEnv && process.env[bearerEnv]) { tok = String(process.env[bearerEnv]); tokAt = Date.now(); return tok; }
    tok = ''; tokAt = Date.now();
    return '';
  }

  function authHeaders(t) {
    const h = {};
    if (cfg.openaiMode) { if (t) h.authorization = 'Bearer ' + t; return h; }
    if (t) h.authorization = 'Bearer ' + t;
    return h;
  }

  async function transcribeBytes(buf, contentType, opts) {
    const language = String((opts && opts.language) || 'auto');
    let t = '';
    try { t = await login(false); } catch (e) { throw e; }
    const send = async (token) => {
      if (cfg.openaiMode) {
        const fd = new FormData();
        fd.append('file', new Blob([buf], { type: contentType || 'application/octet-stream' }), (opts && opts.name) || 'audio');
        fd.append('model', model);
        fd.append('language', language);
        fd.append('response_format', 'json');
        const h = authHeaders(token); delete h['content-type'];
        return fetch(base + '/v1/audio/transcriptions', { method: 'POST', headers: h, body: fd, signal: AbortSignal.timeout(timeoutMs) });
      }
      const url = base + String(cfg.sttPath || '/api/inference/audio/transcribe/raw') + '?model=' + encodeURIComponent(model)
        + (language && language !== 'auto' ? '&language=' + encodeURIComponent(language) : '');
      return fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'content-type': contentType || 'application/octet-stream' }, authHeaders(token)),
        body: buf,
        signal: AbortSignal.timeout(timeoutMs),
      });
    };
    let r = await send(t);
    if (r.status === 401) { r = await send(await login(true)); }
    const text = await r.text().catch(() => '');
    if (!r.ok) {
      const e = new Error('transcribe failed: HTTP ' + r.status + ' ' + text.slice(0, 220));
      e.status = r.status;
      throw e;
    }
    let j = {};
    try { j = JSON.parse(text); } catch { return { text: text.trim(), language: '', duration: '' }; }
    const out = {
      text: String(j.text || j.transcript || ''),
      language: j.language ? String(j.language) : (j.detected_language ? String(j.detected_language) : ''),
      duration: j.duration !== undefined ? String(j.duration) : (j.audio_duration !== undefined ? String(j.audio_duration) : ''),
    };
    if (!out.text && (Array.isArray(j.segments) || Array.isArray(j.chunks))) {
      const arr = j.segments || j.chunks || [];
      out.text = arr.map((s) => String(s.text || '').trim()).filter(Boolean).join('\n');
    }
    return out;
  }

  async function status() {
    const t = await login(true);
    const h = authHeaders(t);
    const out = { base, model, auth: t ? 'ok' : 'none (open access or bearer unset)' };
    try {
      const r = await fetch(base + '/api/inference/audio/stt/status', { headers: h, signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)) });
      const j = r.ok ? await r.json().catch(() => ({})) : { http: r.status };
      out.hubStatus = typeof j === 'object' ? JSON.stringify(j).slice(0, 300) : String(j);
    } catch (e) { out.hubStatus = 'status endpoint not reachable: ' + String((e && e.message) || e); }
    try {
      const r2 = await fetch(base + '/v1/models', { headers: h, signal: AbortSignal.timeout(Math.min(timeoutMs, 15000)) });
      if (r2.ok) {
        const j2 = await r2.json().catch(() => ({}));
        const names = (Array.isArray(j2.data) ? j2.data : []).map((m) => String(m.id)).filter(Boolean);
        out.models = names.length + ' model ids visible; requested model present: ' + (names.some((n) => n === model || n.includes(model)) ? 'yes' : 'not listed');
      }
    } catch { /* optional endpoint */ }
    return out;
  }

  return { base, model, maxBytes, timeoutMs, transcribeBytes, status, login };
}

function render(_args, v) {
  if (!v || v.ok !== true) return [{ type: 'text', text: 'stt error: ' + String((v && v.error) || 'unknown') }];
  const d = v.data || {};
  if (d.text !== undefined) {
    const head = [];
    if (d.language) head.push('language=' + d.language);
    if (d.duration) head.push('duration=' + d.duration + 's');
    if (d.source) head.push('source=' + d.source);
    const meta = head.length ? '[' + head.join(' · ') + ']\n' : '';
    return [{ type: 'text', text: d.text ? meta + d.text : meta + '(no speech detected)' }];
  }
  return [{ type: 'text', text: JSON.stringify(d, null, 1).slice(0, 1500) }];
}

async function guard(fn) {
  try { return { ok: true, data: await fn() }; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}

const outSchema = {
  type: 'object',
  // The dsh-tools author DSL requires an explicit openness flag on every
  // object node (it is compiled synchronously inside defineTool). `data`
  // carries heterogeneous results (text, language, timings, ...), so both
  // this object and `data` stay open.
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
};

export function apply(ctx, config) {
  const cfg = config || {};
  const api = makeApi(cfg);
  const allowRemote = cfg.allowRemote === true;

  ctx.tools.register(defineTool({
    name: 'stt_health',
    description:
      'Ask the speech-to-text hub whether it is alive and ready: authenticates, reads the STT status endpoint, and lists model ids when the hub exposes /v1/models. ' +
      'Call it once before your first transcription (a cold hub loads the model on the first request), and again whenever stt_transcribe starts failing — ' +
      'it separates "endpoint down / auth wrong / model missing" from "the audio itself was bad". Reports the configured base url and model.',
    parameters: {},
    output: { schema: outSchema, render },
    async execute() {
      return guard(() => api.status());
    },
  }));

  ctx.tools.register(defineTool({
    name: 'stt_transcribe',
    description:
      'Convert a speech audio file that exists on the machine this agent runs on into text (whisper-style model served by your local hub). ' +
      'Works with wav/mp3/ogg/opus/m4a/aac/flac/webm; the container is sniffed from magic bytes, so misnamed files are fine. ' +
      'Give path as an absolute path (or a path relative to the agent working directory). language: BCP-47 like "ru" or "zh" when you know it, "auto" otherwise — ' +
      'naming the language improves both speed and accuracy. minutes caps the audio processed (cheap smoke tests). ' +
      'Returns the transcript text plus detected language and duration; "(no speech detected)" means the audio carried no words, which is a valid answer.',
    parameters: {
      path: { type: 'string', required: true, description: 'Audio file to transcribe (absolute path, or relative to the agent working directory).' },
      language: { type: 'string', description: 'Speech language, e.g. ru/en/zh, or auto (default auto).' },
      minutes: { type: 'integer', description: 'Process only the first N minutes of audio (for fast smoke tests).' },
    },
    output: { schema: outSchema, render },
    async execute(args) {
      return guard(async () => {
        let buf; let size = 0;
        try {
          const st = statSync(args.path);
          size = st.size;
          if (!st.isFile()) throw new Error('not a file: ' + args.path);
          buf = readFileSync(args.path);
        } catch (e) {
          throw new Error('cannot read audio: ' + String((e && e.message) || e));
        }
        if (buf.length === 0) throw new Error('file is empty: ' + args.path);
        const ct = sniff(buf, args.path);
        const clip = clipWav(buf, Number(args.minutes || 0));
        if (clip.buf.length > api.maxBytes) throw new Error('file is ' + (buf.length / 1048576).toFixed(1) + ' MB' + (clip.clipped ? '' : ' (minutes cap applies only to wav)') + ', over the agent-stt limit of ' + (api.maxBytes / 1048576) + ' MB — pass a shorter clip (minutes for wav) or raise maxMb in the plugin config');
        const out = await api.transcribeBytes(clip.buf, ct, { language: args.language, name: basename(args.path) });
        out.source = basename(args.path) + ' (' + (size / 1024).toFixed(0) + ' KB, ' + ct + ')'
          + (clip.clipped ? ', first ' + Number(args.minutes) + ' minutes of ' + (buf.length / 1024).toFixed(0) + ' KB' : (Number(args.minutes) ? ', minutes cap not applied to ' + ct : ''));
        return out;
      });
    },
  }));

  ctx.tools.register(defineTool({
    name: 'stt_transcribe_url',
    description:
      (allowRemote ? '' : 'DISABLED by default: set allowRemote: true in the agent-stt config to use it. ') +
      'Same as stt_transcribe but takes an http(s) URL instead of a local path — the plugin downloads the audio itself and runs it through the hub. ' +
      'For a bot agent this is the shortest way to ears: read the message attachment url from your chat plugin, pass it here, get text. ' +
      'Only http/https URLs are accepted, the download is capped at maxMb, and a redirect is followed at most once.',
    parameters: {
      url: { type: 'string', required: true, description: 'Direct audio URL (no pages, no links to link shorteners).' },
      language: { type: 'string', description: 'Speech language, e.g. ru/en/zh, or auto (default auto).' },
      name: { type: 'string', description: 'Optional file name hint for the log line.' },
    },
    output: { schema: outSchema, render },
    async execute(args) {
      return guard(async () => {
        if (!allowRemote) throw new Error('remote URLs are switched off in this install (set allowRemote: true in the agent-stt config to enable stt_transcribe_url)');
        const u = new URL(String(args.url));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs are accepted, got ' + u.protocol);
        const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(api.timeoutMs) });
        let finalUrl = u;
        let res = r;
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          finalUrl = new URL(res.headers.get('location'), u);
          res = await fetch(finalUrl, { redirect: 'manual', signal: AbortSignal.timeout(api.timeoutMs) });
        }
        if (!res.ok) throw new Error('download failed: HTTP ' + res.status + ' from ' + finalUrl.host);
        const clen = Number(res.headers.get('content-length') || 0);
        if (clen && clen > api.maxBytes) throw new Error('remote file claims ' + (clen / 1048576).toFixed(1) + ' MB, over the ' + (api.maxBytes / 1048576) + ' MB limit');
        const ab = await res.arrayBuffer();
        const buf = new Uint8Array(ab);
        if (buf.length > api.maxBytes) throw new Error('downloaded ' + (buf.length / 1048576).toFixed(1) + ' MB, over the ' + (api.maxBytes / 1048576) + ' MB limit');
        const hint = String(args.name || finalUrl.pathname || '');
        const ct = sniff(buf, hint) !== 'application/octet-stream' ? sniff(buf, hint) : String(res.headers.get('content-type') || 'application/octet-stream');
        const out = await api.transcribeBytes(buf, ct, { language: args.language, name: hint || 'audio' });
        out.source = finalUrl.host + finalUrl.pathname.slice(-40) + ' (' + (buf.length / 1024).toFixed(0) + ' KB, ' + ct + ')';
        return out;
      });
    },
  }));
}
