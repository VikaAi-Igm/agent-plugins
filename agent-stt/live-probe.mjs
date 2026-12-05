// live-probe для @local/agent-stt: гоняет тот же код плагина по живому хабу
// (unsloth-стиль: логин -> статус -> raw-расшифровка wav с эталонным текстом).
// Запуск: node --loader ./loader.mjs live-probe.mjs <путь к wav>
// wav можно задать аргументом или STT_WAV; эталонная фраза — STT_EXPECT;
// доступ к хабу — STT_BASE/STT_MODEL/STT_USER/STT_PASS (по умолчанию localhost,
// модель large-v3-turbo, без логина).
import { apply } from './index.js';

const WAV = process.argv[2] || process.env.STT_WAV || '';
if (!WAV) {
  console.error('нужен путь к wav-файлу: node --loader ./loader.mjs live-probe.mjs <файл> (или задайте STT_WAV)');
  process.exit(1);
}
const EXPECT = process.env.STT_EXPECT || 'привет это проверка ушей агента';
const cfg = {
  sttUrl: process.env.STT_BASE || 'http://127.0.0.1:8888',
  sttModel: process.env.STT_MODEL || 'large-v3-turbo',
  sttUser: process.env.STT_USER || '',
  sttPassword: process.env.STT_PASS || '',
  sttPath: '/api/inference/audio/transcribe/raw',
  timeoutSeconds: 240,
  maxMb: 40,
  allowRemote: false,
};

const registered = [];
apply({ tools: { register: (t) => registered.push(t) } }, cfg);
const byName = Object.fromEntries(registered.map((t) => [t.name, t]));

console.log('живой хаб:', cfg.sttUrl, '| модель:', cfg.sttModel, '| файл:', WAV.slice(-30));
const h = await byName.stt_health.execute({});
console.log('stt_health:', h.ok ? 'ок' : 'ОШИБКА ' + h.error);
if (h.ok) console.log('  статус хаба:', String(h.data.hubStatus).slice(0, 160), '\n  модели:', String(h.data.models).slice(0, 120));
const t = await byName.stt_transcribe.execute({ path: WAV });
if (!t.ok) { console.log('stt_transcribe: ОШИБКА ' + t.error); process.exit(1); }
const norm = String(t.data.text).toLowerCase().replace(/[^a-zа-яё0-9 ]/g, '').replace(/\s+/g, ' ').trim();
console.log('stt_transcribe: ок | язык:', t.data.language, '| длительность:', t.data.duration, '| знаков текста:', t.data.text.length);
console.log('  текст:', String(t.data.text).replace(/\s+/g, ' ').slice(0, 160));
const hit = norm.includes(EXPECT);
console.log('эталонная фраза найдена:', hit ? 'ДА — уши работают сквозняком' : 'НЕТ (расшифровка другой формы)');
process.exit(hit ? 0 : 2);
