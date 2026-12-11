# @local/astra-tts

Speech synthesis for a DSH agent, using the voice model extracted from Astra
(knice.tech). One tool:

| Tool | What it does |
|---|---|
| `astra_tts` | Synthesize speech from text and return the path to a WAV file, ready to post to a Discord channel with `discord_post_image`. |

## How it works

The engine is Astra's proprietary vox sidecar — a TTS engine in a `.avox`
container. It is not a standalone server: at startup it registers with an Astra
"daemon". This bundle substitutes a lightweight gRPC daemon-shim (shipped with
the voice assets) and requests synthesis from the sidecar's own capability
service (`PluginCapabilityService.TtsSynthesize`).

The backend (shim + sidecar) is launched once on first use and kept alive for
reuse; it is relaunched automatically if it dies. Synthesized WAVs are written
under `outDir` so they can be attached to a channel message.

## Configuration

| key | default | meaning |
|---|---|---|
| `voiceDir` | the workspace `astra-ref/voice` | where the sidecar exe, `.avox` model, proto, and gRPC shim live |
| `outDir` | `<voiceDir>/out` | where synthesized `.wav` files are saved |

The voice assets (sidecar, model, shim, and its `@grpc/*` dependencies) live in
`voiceDir`; this bundle declares no gRPC dependency of its own — it loads the
shim from there.

## Usage

Call `astra_tts` with the text to speak (optionally `voiceId` / `speed` /
`pitch`), then post the returned `wavPath` to a channel:

```
astra_tts(text: "Привет! Как дела?")   →   { ok: true, wavPath: "…/out/astra-tts-….wav", bytes: … }
discord_post_image(channelId: "…", pathOrUrl: "<wavPath>")
```

The first call warms up the backend (launches the sidecar — a few seconds);
later calls reuse it and are fast.