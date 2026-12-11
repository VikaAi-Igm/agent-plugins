# Vika Browser Control — Chrome-расширение + DSH-плагин

Исполнительная половина «рук Вики в браузере». Связка: **Chrome-расширение (MV3)** здесь
(`vika-browser-ext`) + **DSH-плагин** `@local/vika-browser-plugin` (`../vika-browser-plugin`).
ИИ управляет Chrome командами: навигация, чтение страницы, взаимодействие, табы, скриншоты, eval.
Совмещает паттерны референсов **T3rnel** + **Browser MCP**.

## Архитектура
```
DSH (Вика) ── browser_* тулзы ──> плагин vika-browser-plugin
                                        │ WebSocket-сервер 127.0.0.1:8472
                                        ▼
                            расширение (background, клиент)
                                        │ chrome.tabs / chrome.scripting
                                        ▼
                                  Chrome (вкладки, DOM)
```
- **background.js** (сервис-воркер): роутер команд + WebSocket-клиент моста + авто-реконнект.
- **content.js** (инжект в страницы, `<all_urls>`): DOM-операции — read (text/dom/links/title/html),
  click (selector | x,y | text), type, scroll, history, eval.
- **плагин index.mjs**: минимальный WebSocket-сервер (встроенные http+crypto, без зависимостей)
  + мост с корреляцией команд по id + 8 тулз.

## Тулзы (browser_*)
`browser_navigate` · `browser_read` · `browser_click` · `browser_type` · `browser_scroll` ·
`browser_tabs` · `browser_eval` · `browser_screenshot`

## Установка (однократно)
1. Плагин уже зарегистрирован в профиле (`package.json`: dependencies + bundles) и слинкован
   (`pnpm install`).
2. Загрузи расширение в Chrome: `chrome://extensions` → «Загрузить распакованное расширение…» →
   папка `vika-browser-ext` (или перезапуск Chrome с `--load-extension=...\vika-browser-ext`).
3. Перезапусти DSH (активирует плагин, поднимет мост `:8472`).
4. Расширение само подключится к мосту (иконка-сова; при обрыве — авто-реконнект 3 с).

## Проверка
В DSH: `browser_navigate {url:"example.com"}` → потом `browser_read {what:"text"}`.
Мост жив: `http://127.0.0.1:8472` (JSON, `extension_connected: true` когда Chrome с расширением открыт).

## Безопасность
- Мост слушает только **127.0.0.1:8472** — снаружи недоступен.
- Расширение имеет власть над всеми вкладками (`<all_urls>`) — это осознанно («максимальный доступ
  к веб-ресурсам»). Не ставь на чужие машины.
- Подпись/секреты не нужны: мост локальный, команды идут от твоего же DSH.

## Заметки
- Временное распакованное расширение слетает при закрытии Chrome. Для постоянства — подписанная
  сборка (.xpi через `web-ext`) или Dev Edition/ESR (`xpinstall.signatures.required=false`).
- Старая схема (Firefox «Vika Browser Bridge», мост :8470, тулзы vb_*) заменена на Chrome MV3
  по задаче Лёши 10.12.