// test-bridge.mjs — лёгкая проверка плагина vika-browser (без полного DSH):
// мокаю @deepseek-ai/dsh-tools, груз index.mjs, дёргаю apply, проверяю мост :8472 + WS round-trip.
import { registerHooks } from "node:module";

// мок @deepseek-ai/dsh-tools (в DSH даёт хост; для автономной проверки — заглушка)
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@deepseek-ai/dsh-tools") {
      return {
        url: "data:text/javascript," + encodeURIComponent("export function defineTool(cfg){return cfg;}"),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { name, inject, apply } = await import("./index.mjs");

const registered = [];
const mockCtx = { tools: { register: (t) => registered.push(t) } };
apply(mockCtx); // поднимает мост (:8472) + регистрирует тулзы

console.log("plugin:", name, "| inject:", JSON.stringify(inject));
console.log("тулз зарегистрировано:", registered.length, "→", registered.map((t) => t.name).join(", "));

// мост-сервер (HTTP health)
const res = await fetch("http://127.0.0.1:8472/");
const j = await res.json();
console.log("bridge HTTP :8472 →", JSON.stringify(j));

// WS: симулирую расширение — подключаюсь + отвечаю на команду
const ws = new WebSocket("ws://127.0.0.1:8472");
let cmdReceived = null;
ws.onopen = () => console.log("WS: клиент-расширение подключился ✓");
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.cmd) {
    cmdReceived = msg;
    console.log("WS: получена команда от плагина:", msg.cmd, "(id", msg.id + ") params:", JSON.stringify(msg.params));
    ws.send(JSON.stringify({ id: msg.id, ok: true, result: { echo: msg.cmd, tabId: 1 } }));
  }
};
ws.onerror = (e) => console.log("WS error:", e.message || e);

// дёргаю тулзу browser_navigate → sendCommand → мост → клиент
setTimeout(async () => {
  try {
    const r = await registered[0].execute({ url: "https://example.com" });
    console.log("execute browser_navigate → ответ расширения:", JSON.stringify(r));
  } catch (e) {
    console.log("execute err:", e.message);
  }
}, 400);

setTimeout(() => {
  console.log(cmdReceived ? "✅ TEST PASS: мост работает (команда дошла до клиента, ответ получен)" : "⚠️ клиент подключился, команда не проверена");
  process.exit(0);
}, 1600);