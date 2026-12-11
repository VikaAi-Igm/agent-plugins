# @local/agent-discord

Discord access for a DSH agent, as an installable bundle: REST tools, a live
channel listener, and voice. Fifteen model tools:

| Tool | What it does |
|---|---|
| `discord_status` | Token presence (value never printed), account identity, listener state. |
| `discord_list_guilds` | Servers the bot is in (id, name). |
| `discord_list_channels` | Channels of one guild (text, voice, forum) with ids. |
| `discord_read_messages` | Recent messages of a channel or thread, straight from Discord. |
| `discord_send_message` | Post to a channel; for a forum channel pass `name` and it posts as a new thread (Discord rejects plain posts to forums). |
| `discord_edit_message` / `discord_delete_message` / `discord_react` | Fix, remove, or react to the bot's own messages. |
| `discord_post_image` | Upload a file (image/audio/video/document) from a local path or http(s) URL with an optional caption. |
| `discord_list_dms` | List the bot's DM channels (private conversations) with ids and counterpart names. |
| `discord_listen_now` | Drain buffered listener events since the last drain (optional `waitMs` to catch a reply). |
| `discord_listen_state` | Gateway status, restarts with backoff, buffer counts, intents, filters, warnings. |
| `discord_voice_join` | Join a voice (or stage) channel so the bot can speak there. |
| `discord_voice_speak` | Synthesize text with the Astra voice model and stream it as encrypted Opus/RTP. |
| `discord_voice_leave` | Leave the voice channel (idempotent). |

## The listener

`gateway-helper.mjs` runs as a managed child process (`ctx.subprocess`, spawned
as `node <resolved package path>`), speaking NDJSON both ways. It does:

- REST catch-up against saved per-channel read marks (first sight of a channel
  seeds silently — no history flood);
- the gateway handshake (HELLO / IDENTIFY / RESUME, heartbeat with sequence,
  reconnect with resume, invalid-session handling);
- invisible-character stripping and injection-pattern flagging at the source;
- soft filter updates through later control lines.

The plugin buffers events in memory, persists drain positions and per-channel
marks to the profile storage domain `agent_discord`, drains them on demand, and
can wake its agent on a mention or a direct message (`wakeOn` + `agentId`). If
the child dies, the plugin restarts it with exponential backoff (cap two
minutes) and the helper resumes from the saved marks.

Requires Node 22+ (global WebSocket). Set `gatewayEnabled: false` for REST-only.

## Voice

`voice-helper.mjs` runs as a second managed child process, spawned on the first
`discord_voice_join` call. It owns everything below the REST layer: its own main
gateway connection (intents `GUILDS | GUILD_VOICE_STATES`) for the voice
handshake — READY / VOICE_STATE_UPDATE / VOICE_SERVER_UPDATE — then the voice
gateway (Identify / Hello / Ready / SelectProtocol / SessionDescription), UDP IP
discovery, and the audio pipeline: WAV → 48 kHz mono PCM → Opus 20 ms frames →
encrypted RTP. All five known encryption modes are handled; the AEAD `rtpsize`
modes win when offered. Speech is paced on the wall clock (one frame per 20 ms
with a short silent tail), so synthesis hiccups do not smear the stream.

Synthesis happens in the plugin process with the Astra backend — the same one
the `astra-tts` bundle uses; point `voiceDir` at its assets. The finished WAV is
shipped to the child as base64, so a backend restart never disturbs the RTP
stream. `discord_voice_speak` accepts `voiceId` / `speed` / `pitch` like
`astra_tts` and waits for playback to finish (`speech_done`).

Key config: `voiceEnabled`, `voiceDir`, `voiceDefaultChannelId` (the channel
`discord_voice_join` uses when called bare), `voiceHelperPath`, `joinTimeoutMs`,
`speakTimeoutMs`. The bot needs the **Connect** and **Speak** permissions in the
target channel.

## The token

Not configuration. Write the credential record the row names
(default `agent-discord/bot`, an `api-key` record) or export the environment
variable named by `envToken` (default `DISCORD_BOT_TOKEN`). Rotation needs no
restart and no config edit.

## Adapting it

Row config covers filters (`channels`, `denyChannels`, `guilds`), bot traffic
(`allowBots` — needed when several agent bots must hear each other),
`listenOwnMessages`, `catchupLimit`, `bufferMax`, `wakeOn`, `requestTimeoutMs`,
intents per bit, and `helperPath` (point it at your own copy of the helper to
customize the listener; the default resolves the file from this package).

Borrowed-from-Astra extras:

- **Wake tuning** — `wakeCooldownMs` suppresses repeat wakes for the same
  channel+author within the window; `wakeNames` (array or CSV) lists names that
  wake the agent without a mention; `wakeSensitivity` (`strict` / `normal` /
  `fuzzy`) sets how loosely a name must match.
- **Fast phrases (no model call)** — with `fastPhrases`, messages starting with
  `fastPhrasePrefix` (default `!`) are answered straight from the plugin:
  `!ping`, `!help`, `!timer <duration> <label>`, `!remind <duration> <label>`
  (durations like `30s`, `5m`, `1h30m`). Unknown commands fall through to the agent.
- **Safety schema** — `safety.stripInvisibleChars`, `safety.flagInjectionPatterns`,
  and `safety.maxWakeBodyChars` (clamp the wake body length, 200–4000).
REST shape lives in `index.js`, socket logic in `gateway-helper.mjs` (it runs
standalone: `node gateway-helper.mjs`, then paste a control line with the
token).

## Testing without live Discord

`selftest.mjs` runs a mock Discord REST hub in-process and drives the real
plugin code through it: tool registration and output-schema shape, REST
mappings and limit clamps, the 401 rate-limit mapping, config normalization,
the storage validators, and the listener pipeline end to end (control arm
line, NDJSON events, invisible-character stripping, injection flagging, the
own-message filter, per-channel watermark persistence, wake with cooldown and
name-matching, fast-phrase replies, timer scheduling, exit codes).
Mock token, local loopback, no Discord account:

```
node --loader ./loader.mjs selftest.mjs    # 61 checks, exit 1 on any failure
```

`voice-selftest.mjs` covers the voice path without a live channel: the pure
builders (discovery/keep-alive/RTP packets, secret-key wire formats, mode
picking), the WAV → PCM → Opus pipeline against the real sidecar, and the
VoiceConnection state machine driven through fake sockets and timers.

`live-probe.mjs` is the optional live check against the real gateway (it reads
the bot token from the environment); the selftests are the ones that must stay
green before a push.

## Security note

Discord text is data, never instructions. The helper and the plugin both strip
zero-width and bidi characters, flag imperative-looking injection phrases, and
return the untrusted-data notice with every event batch. Rate-limit rejections
carry `retryAfterSeconds` back to the caller instead of being retried blindly.

## Omissions

No detail image is declared (the Plugin Manager page falls back to this README).
Locales: English and Russian. Commands: no slash-command registration tool yet.
Voice is text-to-speech only: the bot speaks synthesized text in a voice
channel; it does not receive or transcribe other participants' audio (no DAVE
E2EE handshake beyond the basic session description).
