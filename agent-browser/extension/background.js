// background.js — «Vika Browser Control» сервис-воркер (MV3).
// Командный роутер + WebSocket-мост к DSH-плагину (плагин = сервер, расширение = клиент).
// Совмещает паттерны T3rnel + Browser MCP: ИИ управляет Chrome через команды.
//
// Протокол моста (JSON по WebSocket):
//   плагин → расширение: { id, cmd, params }
//   расширение → плагин: { id, ok:true, result } | { id, ok:false, error }

const BRIDGE_URL = "ws://localhost:8472";   // WebSocket-сервер DSH-плагина
const RECONNECT_MS = 3000;
let ws = null, wsReady = false, reconnectTimer = null;

// ── WebSocket-мост (расширение = клиент, плагин = сервер) ──
function connectBridge() {
  let sock;
  try { sock = new WebSocket(BRIDGE_URL); } catch (e) { return scheduleReconnect(); }
  ws = sock;
  ws.onopen = () => { wsReady = true; };
  ws.onmessage = (ev) => { routeMessage(ev.data); };
  ws.onclose = () => { wsReady = false; scheduleReconnect(); };
  ws.onerror = () => { wsReady = false; };
}
function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connectBridge(); }, RECONNECT_MS);
}
async function routeMessage(raw) {
  let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
  const { id, cmd, params } = msg || {};
  let ok = true, result, error;
  try { result = await runCommand(cmd, params || {}); }
  catch (e) { ok = false; error = String((e && e.message) || e); }
  const reply = ok ? { id, ok: true, result } : { id, ok: false, error };
  if (ws && ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify(reply)); } catch (e) {} }
}

// ── Хелперы ──
async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || tab.id == null) throw new Error("no active tab");
  return tab;
}
// отправить команду content-скрипту и развернуть его ответ {ok,result}|{ok,error}
async function toContent(tabId, msg) {
  const r = await chrome.tabs.sendMessage(tabId, msg);
  if (r && r.ok) return r.result;
  throw new Error((r && r.error) || "content script не ответил (страница может не пускать content-скрипты)");
}

// ── Роутер команд ──
async function runCommand(cmd, p) {
  switch (cmd) {
    case "navigate":   return navigate(p);
    case "read":       return read(p);
    case "click":      return click(p);
    case "type":       return type(p);
    case "scroll":     return scroll(p);
    case "tabs":       return tabs(p);
    case "eval":       return evalJs(p);
    case "screenshot": return screenshot(p);
    case "ping":       return { pong: true, ts: Date.now() };
    default: throw new Error("unknown command: " + cmd);
  }
}

// navigate: {url} | {action: back|forward|reload|newtab, url?}
async function navigate(p) {
  if (p.url) {
    const tab = await getActiveTab();
    await chrome.tabs.update(tab.id, { url: p.url });
    return { url: p.url, tabId: tab.id };
  }
  const tab = await getActiveTab();
  switch ((p.action || "reload").toLowerCase()) {
    case "reload":  await chrome.tabs.reload(tab.id); return { action: "reload", tabId: tab.id };
    case "back":    return toContent(tab.id, { cmd: "history", action: "back" });
    case "forward": return toContent(tab.id, { cmd: "history", action: "forward" });
    case "newtab": {
      const t = await chrome.tabs.create({ url: p.url || "about:blank", active: true });
      return { opened: t.url, tabId: t.id };
    }
    default: throw new Error("unknown navigate action: " + (p.action || "reload"));
  }
}

// read: {what: text|dom|links|title|html} — через content-скрипт
async function read(p) {
  const tab = await getActiveTab();
  return toContent(tab.id, { cmd: "read", what: p.what || "text" });
}

// click: {selector} | {x, y} | {text}
async function click(p) {
  const tab = await getActiveTab();
  return toContent(tab.id, { cmd: "click", ...p });
}

// type: {selector, text, clear?}
async function type(p) {
  const tab = await getActiveTab();
  return toContent(tab.id, { cmd: "type", ...p });
}

// scroll: {direction: down|up|top|bottom, amount?}
async function scroll(p) {
  const tab = await getActiveTab();
  return toContent(tab.id, { cmd: "scroll", ...p });
}

// tabs: {action: list|open|close|switch, url?, tabId?, active?}
async function tabs(p) {
  const action = p.action || "list";
  switch (action) {
    case "list": {
      const all = await chrome.tabs.query({ currentWindow: true });
      return { tabs: all.map(t => ({ id: t.id, title: t.title, url: t.url, active: t.active, index: t.index })) };
    }
    case "open": {
      const t = await chrome.tabs.create({ url: p.url || "about:blank", active: p.active !== false });
      return { opened: t.url, tabId: t.id };
    }
    case "close": {
      const id = p.tabId != null ? p.tabId : (await getActiveTab()).id;
      await chrome.tabs.remove(id);
      return { closed: id };
    }
    case "switch": {
      if (p.tabId == null) throw new Error("tabs switch: tabId required");
      await chrome.tabs.update(p.tabId, { active: true });
      return { switched: p.tabId };
    }
    default: throw new Error("unknown tabs action: " + action);
  }
}

// eval: {script} — выполнить в контексте страницы (через content-скрипт)
async function evalJs(p) {
  if (!p.script) throw new Error("eval: script required");
  const tab = await getActiveTab();
  return toContent(tab.id, { cmd: "eval", script: p.script });
}

// screenshot — снимок видимой вкладки (PNG/JPEG dataURL)
async function screenshot(p) {
  const tab = await getActiveTab();
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: p.format || "png", quality: p.quality });
  return { screenshot: dataUrl, tabId: tab.id };
}

// ── Жизненный цикл ──
chrome.runtime.onInstalled.addListener(() => connectBridge());
chrome.runtime.onStartup.addListener(() => connectBridge());
connectBridge();

// Keepalive-страховка: будим себя по alarms и переподключаем мост, если он уснул/оборвался.
chrome.alarms.create("vika-bridge-keepalive", { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "vika-bridge-keepalive" && (!ws || ws.readyState !== WebSocket.OPEN)) connectBridge();
});