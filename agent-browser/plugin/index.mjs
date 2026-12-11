// vika-browser-plugin — DSH-плагин для Chrome-расширения «Vika Browser Control» (MV3).
// Мост WebSocket (:8472, только 127.0.0.1): плагин = сервер, расширение = клиент.
// Тулзы browser_* шлют команды расширению через мост; расширение исполняет их в Chrome
// (навигация, чтение страницы, взаимодействие, табы, скриншоты, eval) и возвращает результат.
// Минимальный WebSocket-сервер на встроенных http+crypto — без внешних зависимостей.
// Совмещает паттерны референсов T3rnel + Browser MCP.

import { defineTool } from "@deepseek-ai/dsh-tools";
import http from "node:http";
import crypto from "node:crypto";

const name = "vika-browser";
const inject = ["tools"];

const PORT = 8472;                       // мост слушает только 127.0.0.1 (снаружи недоступен)
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

let wsClient = null;                     // сокет подключения расширения (Chrome)
let cmdSeq = 0;
const pending = new Map();               // id → { resolve, reject, timer }

// ── кадр WebSocket (text, сервер→клиент без маски) ──
function wsFrame(obj) {
  const data = Buffer.from(JSON.stringify(obj), "utf8");
  const len = data.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, data]);
}

// ── отправка команды расширению (корреляция по id) ──
function sendCommand(cmd, params, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const trySend = () => {
      if (!wsClient || wsClient.destroyed) {
        // MV3 service worker may be asleep; give it up to 30s to wake/reconnect.
        if (Date.now() - began < 30000) { setTimeout(trySend, 1000); return; }
        reject(new Error("расширение не подключено — Chrome запущен с загруженным «Vika Browser Control»?"));
        return;
      }
      const id = ++cmdSeq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error("таймаут команды: " + cmd)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { wsClient.write(wsFrame({ id, cmd, params: params || {} })); }
      catch (e) { pending.delete(id); clearTimeout(timer); reject(e); }
    };
    trySend();
  });
}

// ── приём ответа расширения ──
function handleExtensionMessage(raw) {
  let msg; try { msg = JSON.parse(raw); } catch { return; }
  const { id, ok, result, error } = msg || {};
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  clearTimeout(p.timer);
  if (ok) p.resolve(result); else p.reject(new Error(error || "ошибка расширения"));
}

// ── минимальный WebSocket-сервер (handshake + фреймы, встроенные http+crypto) ──
function startBridge() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ ok: true, plugin: name, ws: PORT, host: "127.0.0.1", extension_connected: !!wsClient }));
  });
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || String(req.headers.upgrade || "").toLowerCase() !== "websocket") { socket.destroy(); return; }
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Accept: " + accept + "\r\n\r\n"
    );
    wsClient = socket;
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const b0 = buf[0], b1 = buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f, offset = 2;
        if (len === 126) { if (buf.length < 4) break; len = buf.readUInt16BE(2); offset = 4; }
        else if (len === 127) { if (buf.length < 10) break; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
        let mask = null;
        if (masked) { if (buf.length < offset + 4) break; mask = buf.subarray(offset, offset + 4); offset += 4; }
        if (buf.length < offset + len) break;
        let payload = buf.subarray(offset, offset + len);
        if (masked && mask) { payload = Buffer.from(payload); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
        buf = buf.subarray(offset + len);
        if (opcode === 0x1) handleExtensionMessage(payload.toString("utf8"));
        else if (opcode === 0x8) { try { socket.end(); } catch {} break; }
      }
    });
    socket.on("close", () => { wsClient = null; });
    socket.on("error", () => { wsClient = null; });
  });
  server.listen(PORT, "127.0.0.1");
  // Keepalive: periodic ping over WS resets the MV3 service-worker idle timer,
  // so the extension stays connected instead of dying after 30s idle.
  const keepalive = setInterval(() => {
    if (wsClient && !wsClient.destroyed) {
      try { wsClient.write(wsFrame({ id: 0, cmd: "ping", params: {} })); } catch {}
    }
  }, 20000);
  server.on("close", () => clearInterval(keepalive));
  return server;
}

function apply(ctx) {
  startBridge();
  const renderJson = (_a, v) => [{ type: "text", text: JSON.stringify(v) }];
  const tool = (n, desc, params, timeoutMs, cmd) => ctx.tools.register(defineTool({
    name: n, description: desc, parameters: params, timeoutMs,
    output: { schema: { type: "json" }, render: renderJson },
    async execute(a) { return sendCommand(cmd, a); },
  }));

  tool("browser_navigate",
    "Navigate the active Chrome tab (Vika Browser Control extension): {url} OR {action: back|forward|reload|newtab, url?}.",
    { url: { type: "string", description: "URL to open (omit when using action)." },
      action: { type: "string", description: "back|forward|reload|newtab (or pass url instead)." } },
    30000, "navigate");

  tool("browser_read",
    "Read the active tab page: {what: text|dom|links|title|html}. Returns page content (text/structure/links) for the AI.",
    { what: { type: "string", description: "text|dom|links|title|html (default text)." } },
    30000, "read");

  tool("browser_click",
    "Click on the page: pass {selector} OR {x,y} OR {text}. Scrolls the element into view, then clicks.",
    { selector: { type: "string", description: "CSS selector." },
      x: { type: "number", description: "X coordinate (with y)." },
      y: { type: "number", description: "Y coordinate (with x)." },
      text: { type: "string", description: "Click element containing this text." } },
    30000, "click");

  tool("browser_type",
    "Type into a field: {selector, text, clear?}. Sets value/contentEditable, dispatches input+change events.",
    { selector: { type: "string", required: true, description: "CSS selector of the field." },
      text: { type: "string", required: true, description: "Text to type." },
      clear: { type: "boolean", description: "Clear before typing (default true)." } },
    30000, "type");

  tool("browser_scroll",
    "Scroll the page: {direction: down|up|top|bottom, amount?}. amount = px per step (default 600).",
    { direction: { type: "string", description: "down|up|top|bottom (default down)." },
      amount: { type: "number", description: "Pixels per step (down/up)." } },
    30000, "scroll");

  tool("browser_tabs",
    "Manage Chrome tabs: {action: list|open|close|switch, url?, tabId?, active?}.",
    { action: { type: "string", required: true, description: "list|open|close|switch." },
      url: { type: "string", description: "URL for open." },
      tabId: { type: "number", description: "Tab id for close/switch." },
      active: { type: "boolean", description: "open: make active (default true)." } },
    30000, "tabs");

  tool("browser_eval",
    "Run JavaScript in the active tab page context: {script}. Returns the result as a string (indirect eval).",
    { script: { type: "string", required: true, description: "JS code to evaluate in the page." } },
    30000, "eval");

  tool("browser_screenshot",
    "Capture a screenshot of the visible tab: {format?: png|jpeg, quality?}. Returns a dataURL image.",
    { format: { type: "string", description: "png|jpeg (default png)." },
      quality: { type: "number", description: "JPEG quality 0-100 (jpeg only)." } },
    30000, "screenshot");
}

export { name, inject, apply };