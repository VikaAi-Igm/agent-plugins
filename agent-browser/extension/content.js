// content.js — «Vika Browser Control» content-скрипт (инжектится в страницы, <all_urls>).
// Обрабатывает DOM-операции по командам от background: read/click/type/scroll/history/eval.
// Ответ через sendResponse: { ok:true, result } | { ok:false, error } (async — return true).

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      const result = await handle(msg || {});
      sendResponse({ ok: true, result });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true; // асинхронный ответ
});

async function handle(msg) {
  switch (msg.cmd) {
    case "read":    return read(msg.what || "text");
    case "click":   return click(msg);
    case "type":    return type(msg);
    case "scroll":  return scroll(msg);
    case "history": return history(msg.action);
    case "eval":    return evalJs(msg.script);
    default: throw new Error("unknown content cmd: " + msg.cmd);
  }
}

function $(sel) {
  const el = document.querySelector(sel);
  if (!el) throw new Error("selector not found: " + sel);
  return el;
}

// read: text | dom | links | title | html
function read(what) {
  switch (what) {
    case "title":
      return { title: document.title, url: location.href };
    case "html":
      return { html: document.documentElement.outerHTML.slice(0, 200000), url: location.href };
    case "links": {
      const links = [...document.querySelectorAll("a[href]")].slice(0, 300)
        .map(a => ({ text: (a.innerText || "").trim().slice(0, 120), href: a.href }))
        .filter(l => l.text || l.href);
      return { url: location.href, title: document.title, count: links.length, links };
    }
    case "dom": {
      const interactive = [...document.querySelectorAll("a,button,input,select,textarea,[role=button],[onclick],[contenteditable]")]
        .slice(0, 200)
        .map(el => ({
          tag: el.tagName.toLowerCase(), type: el.type || null,
          text: (el.innerText || el.value || "").trim().slice(0, 80),
          id: el.id || null, name: el.name || null, placeholder: el.placeholder || null,
        }));
      return { url: location.href, title: document.title, text: (document.body.innerText || "").slice(0, 20000), interactive };
    }
    default: // text
      return { url: location.href, title: document.title, text: (document.body.innerText || "").slice(0, 50000) };
  }
}

// click: {selector} | {x, y} | {text}
function click(p) {
  let el = null;
  if (p.selector) el = $(p.selector);
  else if (p.x != null && p.y != null) el = document.elementFromPoint(p.x, p.y);
  else if (p.text) {
    const t = String(p.text).toLowerCase();
    el = [...document.querySelectorAll("a,button,[role=button],input[type=submit],input[type=button]")]
      .find(e => (e.innerText || e.value || "").toLowerCase().includes(t)) || null;
  } else throw new Error("click: нужно selector | {x,y} | {text}");
  if (!el) throw new Error("click: цель не найдена");
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.click();
  return { clicked: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || "").trim().slice(0, 80) };
}

// type: {selector, text, clear?}
function type(p) {
  const el = $(p.selector);
  const txt = p.text == null ? "" : String(p.text);
  const isValue = ("value" in el);
  if (p.clear === false) {
    if (isValue) el.value = (el.value || "") + txt;
    else if (el.isContentEditable) el.textContent = (el.textContent || "") + txt;
    else { el.focus(); if (isValue) el.value = txt; }
  } else {
    if (isValue) el.value = txt;
    else if (el.isContentEditable) el.textContent = txt;
    else el.focus();
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { typed: true, selector: p.selector, value: (isValue ? el.value : el.textContent || "").slice(0, 200) };
}

// scroll: {direction: down|up|top|bottom, amount?}
function scroll(p) {
  const amount = p.amount || 600;
  const dir = (p.direction || "down").toLowerCase();
  if (dir === "top") window.scrollTo(0, 0);
  else if (dir === "bottom") window.scrollTo(0, document.body.scrollHeight);
  else if (dir === "up") window.scrollBy(0, -amount);
  else window.scrollBy(0, amount);
  return { scrolled: dir, y: Math.round(window.scrollY) };
}

// history: back | forward
function history(action) {
  if (action === "back") window.history.back();
  else if (action === "forward") window.history.forward();
  else throw new Error("unknown history action: " + action);
  return { history: action };
}

// eval: script (строка) — косвенный eval в контексте страницы
function evalJs(script) {
  if (!script) throw new Error("eval: script required");
  let result;
  try { result = (0, eval)(script); }
  catch (e) { throw new Error("eval error: " + String((e && e.message) || e)); }
  return { eval: result === undefined ? null : String(result).slice(0, 5000) };
}