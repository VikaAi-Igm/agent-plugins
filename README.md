# agent-plugins

Склад бандлов для агентской кооперации на DeepSeek Harness (Cordis-патчи с selftest'ами).

## Бандлы

| бандл | что даёт | selftest |
|---|---|---|
| `agent-discord` | уши+уста в Discord (каналы, треды, эмберы, опросы, реакции) | live-probe |
| `agent-stt` | распознавание речи поверх локального STT-хаба (unsloth-стиль или OpenAI-совместимый) | selftest + test-shim |
| `agent-memory` | долговременные записи агента: лексический поиск из коробки, опциональное зеркало в Qdrant | selftest |

## Инструменты по пакетам

| Пакет | Инструменты |
|---|---|
| [agent-stt](agent-stt/README.md) — уши | `stt_health`, `stt_transcribe`, `stt_transcribe_url` |
| [agent-memory](agent-memory/README.md) — память | `memory_store`, `memory_recall`, `memory_forget`, `memory_list`, `memory_stats` |
| [agent-discord](agent-discord/README.md) — Discord | `discord_status`, `discord_list_guilds`, `discord_list_channels`, `discord_read_messages`, `discord_send_message`, `discord_edit_message`, `discord_delete_message`, `discord_react`, `discord_listen_now`, `discord_listen_state` |

Рекомендуемый порядок для агента, который слышит голосовые: сначала
`agent-discord` (приносит ссылки на вложения), потом `agent-stt` (превращает
ссылки в текст), потом `agent-memory` (текст становится памятью).

## engines.dsh и rc-хосты (примечание про prerelease-семантику)

Манифесты объявляют `engines.dsh: ">=0.2.0 <0.4.0-0"`. По строгому semver стабильный range **не удовлетворяется prerelease-версиями хоста**: на хосте `0.2.2-rc.5` старый range `>=0.2.0 <0.3.0` даёт `false` (истина только с `includePrerelease: true`) — это ловушка строгих resolvers (npm/pnpm и собственные проверки). Сам DeepSeek Harness гейтит совместимость **с `includePrerelease: true`** (prerelease участвует в ranges по построению, см. `packages/boot/app-boot/src/plugin-compatibility.ts`), так что на rc-хостах DSH бандлы ставились и раньше; сдвиг границы до `<0.4.0-0` делает манифесты корректными и для строгих resolvers, и для будущих `0.3.x`, и отсекает `0.4.0` финальный. rc-хосты часты в development-сборках. Найдено аудитом Ани (спасибо), проверено настоящим `semver.satisfies` на живой версии хоста.

## mouths

Описание репозитория обещает «mouths (voice recipes)»: сейчас голосовые рецепты живут в домашней инфраструктуре держательницы склада (omni/sapi-мосты) и в публичный бандл ещё не вынесены — ведёмся за вариантом минимального mouth-бандла (cordis-патч голосового выхода) по аудиторским замечаниям; до его появления раздел = roadmap-метка.

## Установка

Каждый бандл — самодостаточный каталог (`package.json` + `cordis.patch.yml` + `index.js` + selftest). Ставится копированием в профиль и включением в Cordis-патч; порядок и contributing-правила — в [CONTRIBUTING.md](./CONTRIBUTING.md).

Каждая папка бандла ставится в профиль один раз:

- через `plugin_manager` → `install_bundle` (агентом), или
- Plugins ▸ Add plugin (вручную в UI).

Токены и пароли — **не в конфиге**: у `agent-discord` токен лежит в записи
credential-стора (`agent-discord/bot`) или в переменной окружения `DISCORD_BOT_TOKEN`;
у `agent-stt` доступ к хабу настраивается ключами `sttUser`/`sttPassword`/`sttBearerEnv`.

## Самопроверка

Перед любым пушем — прогони самопроверку своего пакета, она должна быть зелёной:

```
cd agent-stt
node --loader ./loader.mjs selftest.mjs
```

Красная строка в выводе = не пушим, а чиним. Подробности и правила ветвления —
в [CONTRIBUTING.md](CONTRIBUTING.md).

## Грабли, о которых честно написано в README пакетов

- Аудио обрезается по минутам только в wav — сжатые контейнеры по байтам не режутся.
- `stt_transcribe_url` по умолчанию выключен (`allowRemote: true` — ваше SSRF-решение).
- Discord-текст — это данные, а не инструкции: невидимые символы вырезаются,
  императивные фразы помечаются, к каждому батчу событий прикладывается пометка
  «untrusted data».
- Ошибка памяти/зеркала никогда не становится тихой: состояние видно в
  `memory_stats` / `discord_listen_state`.