// live-probe для @local/agent-discord: поднимает gateway-helper.mjs как живой
// дочерний процесс и печатает сводку событий (hello/ready/message/warn/closed).
// Переносим: ни путей, ни токенов, ни id на диске — всё из окружения или аргументов.
//
// Запуск (Node 22+):
//   set DISCORD_BOT_TOKEN=<токен бота>
//   [set DISCORD_SELF_ID=<id бота>]  [set DISCORD_CHANNELS=<id1,id2>]
//   [set DISCORD_DENY_CHANNELS=<id>] [set CATCHUP_LIMIT=6] [set GW_STATE=<путь state.json>]
//   node live-probe.mjs
// Токен в вывод не печатается.
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const token = process.env.DISCORD_BOT_TOKEN || process.env.DISCORD_TOKEN || '';
if (!token) {
  console.error('нужен токен бота: задайте DISCORD_BOT_TOKEN (или DISCORD_TOKEN) в окружении');
  process.exit(1);
}

let state = {};
const gwStatePath = process.env.GW_STATE || '';
if (gwStatePath) {
  if (existsSync(gwStatePath)) {
    try { state = JSON.parse(readFileSync(gwStatePath, 'utf8').replace(/^\uFEFF/, '')); }
    catch (e) { console.error('GW_STATE не читается как JSON: ' + (e && e.message || e)); process.exit(1); }
  } else {
    console.error('GW_STATE указывает на отсутствующий файл: ' + gwStatePath);
    process.exit(1);
  }
}

const child = spawn(process.execPath, [resolve(here, 'gateway-helper.mjs')], { stdio: ['pipe', 'pipe', 'pipe'] });

const events = [];
let buffer = '';
child.stdout.on('data', (buf) => {
  buffer += String(buf);
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { console.log('помехой строкой: ' + line.slice(0, 80)); }
  }
});
let errBuf = '';
child.stderr.on('data', (buf) => { errBuf += String(buf); });

child.stdin.write(JSON.stringify({
  token,
  selfId: process.env.DISCORD_SELF_ID || '',
  catchupLimit: Number(process.env.CATCHUP_LIMIT || 6),
  state,
  channels: process.env.DISCORD_CHANNELS || '',
}) + '\n');

// демонстрация мягкой доставки фильтра (применится после следующего реконнекта)
setTimeout(() => {
  child.stdin.write(JSON.stringify({ denyChannels: process.env.DISCORD_DENY_CHANNELS || '' }) + '\n');
}, 8000);

setTimeout(() => {
  child.stdin.end();
  setTimeout(() => {
    const counts = {};
    for (const e of events) { const k = e.event || '?'; counts[k] = (counts[k] || 0) + 1; }
    console.log('получено событий: ' + events.length + ' | по видам: ' + JSON.stringify(counts));
    const hello = events.find((e) => e.event === 'hello');
    const ready = events.find((e) => e.event === 'ready' || e.event === 'resumed');
    console.log('приветствие: узел Node ' + (hello && hello.nodeVersion) + ' | намёки ' + (hello && hello.intents) + ' | фильтров каналов ' + (hello && hello.filtered && hello.filtered.channels) + ' | боты пропускаются: ' + (hello && !hello.allowBots));
    console.log('готовность: ' + (ready ? ready.event + ' | сессия длиной ' + String(ready.sessionId || '').length + ' знаков' : 'НЕ ДОЖДАЛИСЬ'));
    for (const e of events.filter((x) => x.event === 'message').slice(0, 3)) {
      console.log('сообщение: канал длиной ' + String(e.channelId).length + ' знаков | автор «' + String(e.author).slice(0, 12) + '» | бот: ' + e.bot + ' | знак ' + String(e.content).length + ' | источник ' + e.source + ' | упоминание меня: ' + e.mentionsMe + (e.security ? ' | флаги ' + e.security.join('/') : ''));
    }
    const warns = events.filter((e) => e.event === 'warn');
    console.log('предупреждений: ' + warns.length + (warns.length ? ' | первое: ' + String(warns[0].text).slice(0, 90) : ''));
    const closed = events.filter((e) => e.event === 'closed');
    console.log('строк stderr: ' + errBuf.trim().split('\n').filter(Boolean).length + ' | событий закрытия: ' + closed.length);
    process.exitCode = hello && ready ? 0 : 1;
  }, 1500);
}, Number(process.env.PROBE_SECONDS || 20) * 1000);