# @local/monica-presets

Три агент-пресета для Моники — заимствованы из Astra (MINICE) и адаптированы под DSH.
Каждый пресет сочетает настроенную **persona** и подходящий режиму **набор инструментов**.
Память для авто-извлечения фактов уже даёт профильный memory-плагин (`memory-qdrant`:
`memory_store` / `memory_recall` / `memory_forget`), поэтому отдельная memory-группа в
пресетах не монтируется.

## Пресеты

| id | Режим | Для чего | Ключевые инструменты |
|----|-------|----------|----------------------|
| `monica-chat` | Monica · Chat | Лёгкое общение (Discord): короткие ответы, вопросы, веб | web, ask-user, todo, present |
| `monica-task` | Monica · Task | Агентная работа к цели: план → шаги → исполнение → проверка | fs, fs-search, shell, jobs, schedule, goal, web, todo |
| `monica-code` | Monica · Code | Разработка: чистый код, тесты, понятные решения | fs, fs-search, shell, jobs, todo, present |

Инструменты памяти (`memory_store` / `memory_recall` / `memory_forget`) в пресеты не
монтируются — их уже даёт профильный `memory-qdrant` (см. раздел «Память»).

## Авто-извлечение фактов (фича 5)

В каждой persona зашито правило: после значимых фактов, предпочтений, решений или уроков
**молча сохранять их через `memory_store`** (не спрашивая разрешения). kind подбирается по
содержанию: `detail` (факты/предпочтения), `dialogue` (контекст беседы), `experience` (уроки),
`code` (заметки кодовой базы, с `project`-тегом). Инструменты памяти предоставляет профильный
`memory-qdrant`; persona-правило вызывает их напрямую.

## Модель / reasoning / раунды

В DSH модель, reasoning effort и лимит раундов задаются на уровне **профиля и маршрутов модели**
(`dsh-base`: `agent-default-model`, `llm-*`), а не в declaration пресета. Пресеты здесь отвечают
за persona и состав инструментов; переключатель модели — в UI сессии (model selection).

## Установка

Пресеты используют память из профиля (`memory-qdrant` уже установлен и активен), поэтому
достаточно установить сам bundle:

1. `@local/monica-presets` (эти пресеты) — `agent-plugins/monica-presets`.

Через `plugin_manager` → `install_bundle` с абсолютным путём к каталогу bundle, либо в UI
(Plugins). После установки в списке пресетов появятся `Monica · Chat / Task / Code`
(строки loader `preset-monica-chat|task|code`).

Опционально: `@local/agent-memory` (`agent-plugins/agent-memory`) — расширенный memory-стек
(инструменты `memory_store` / `memory_recall` / `memory_forget` / `memory_list` / `memory_stats`
+ движок с лексическим и опциональным векторным ранжированием). Если захочешь перейти на него,
отключи профильный `memory-qdrant`, чтобы имена инструментов не конфликтровали.

## Память

По умолчанию память даёт профильный `memory-qdrant` (`memory_store` / `memory_recall` /
`memory_forget`) — отдельной конфигурации пресеты не требуют.

Если предпочтител расширенный стек `@local/agent-memory`, установи его bundle и отключи
профильный `memory-qdrant`. У его движка настраиваются `qdrantUrl` (пусто = лексический режим),
`qdrantCollection`, `namespace`, `maxRecords` и др.