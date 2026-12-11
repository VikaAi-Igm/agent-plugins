// astra-tts: speech synthesis for a DSH agent, using the voice model extracted
// from Astra (knice.tech). The engine is the proprietary vox sidecar (a TTS
// engine in a .avox container); it is not a standalone server — at startup it
// registers with an Astra "daemon". This bundle substitutes a lightweight gRPC
// daemon-shim (shipped with the voice assets) and requests synthesis from the
// sidecar's own capability service (PluginCapabilityService.TtsSynthesize).
//
// The backend (shim + sidecar) is launched once on first use and kept alive for
// reuse; it is relaunched automatically if it dies. Synthesized WAVs are written
// under outDir so they can be attached to a channel message (e.g.
// discord_post_image, which accepts audio).
import { defineTool } from '@deepseek-ai/dsh-tools';
import { pathToFileURL } from 'node:url';
import { join, resolve, dirname } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';

export const name = 'astra-tts';
export const inject = ['tools'];

const DEFAULTS = {
  voiceDir: 'C:/Users/Sharki/Documents/deepseek-harness/default-workspace/astra-ref/voice',
  outDir: '',
};

function normalize(raw) {
  const cfg = { ...DEFAULTS, ...(raw || {}) };
  const str = (v, d) => (v === undefined || v === null || v === '' ? d : String(v));
  const voiceDir = resolve(str(cfg.voiceDir, DEFAULTS.voiceDir));
  const outDir = resolve(str(cfg.outDir, '') || join(voiceDir, 'out'));
  return { voiceDir, outDir };
}

const outSchema = {
  type: 'object',
  // The dsh-tools author DSL requires an explicit openness flag on every object
  // node; tools may return extra fields, so the object stays open.
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    wavPath: { type: 'string' },
    bytes: { type: 'integer' },
  },
};

function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
}

class AstraTts {
  constructor(ctx, rawConfig) {
    this.ctx = ctx;
    this.cfg = normalize(rawConfig);
    this.shimMod = null;
    this.shim = null;
    this.proc = null;
    this.capabilityPort = null;
  }

  async start() {
    // Load the shim from the voice assets directory; its own node_modules resolve
    // @grpc/* from there, so this bundle needs no gRPC dependency of its own.
    const shimPath = join(this.cfg.voiceDir, 'astra-tts.mjs');
    this.shimMod = await import(pathToFileURL(shimPath).href);
  }

  async ensureBackend() {
    if (this.proc && this.capabilityPort) return;
    this.shim = await this.shimMod.startShim(0);
    try {
      const launched = await this.shimMod.launchSidecar(this.shim.port);
      this.proc = launched.proc;
      this.capabilityPort = launched.capabilityPort;
    } catch (e) {
      await this.stopBackend();
      throw e;
    }
  }

  async synthesize(text, opts) {
    await this.ensureBackend();
    try {
      return await this.shimMod.synthesize(text, { ...opts, port: this.capabilityPort });
    } catch (e) {
      // The backend may have died between calls; relaunch once and retry.
      await this.stopBackend();
      await this.ensureBackend();
      return await this.shimMod.synthesize(text, { ...opts, port: this.capabilityPort });
    }
  }

  async stopBackend() {
    try { if (this.proc) this.proc.kill(); } catch { /* already gone */ }
    this.proc = null;
    this.capabilityPort = null;
    try { if (this.shim) await this.shim.close(); } catch { /* already closed */ }
    this.shim = null;
  }

  async stop() {
    await this.stopBackend();
  }
}

export function apply(ctx, rawConfig) {
  const plugin = new AstraTts(ctx, rawConfig);

  ctx.effect(async () => {
    await plugin.start();
    return () => plugin.stop();
  });

  const tools = ctx.tools;

  tools.register(defineTool({
    name: 'astra_tts',
    description: 'Synthesize speech from text with the extracted Astra voice model. Returns the path to a WAV file — post it to a Discord channel with discord_post_image, which accepts audio attachments.',
    parameters: {
      text: { type: 'string', required: true, description: 'The text to speak.' },
      voiceId: { type: 'string', description: 'Voice id to use; omit for the model default.' },
      speed: { type: 'number', description: 'Speaking rate (for example 0.5 to 2.0); omit for the model default.' },
      pitch: { type: 'number', description: 'Pitch shift; omit for the model default.' },
      out: { type: 'string', description: 'Output .wav path; omit to save under the configured outDir with a generated name.' },
    },
    output: { schema: outSchema, render: renderJson },
    async execute(args) {
      try {
        const text = String(args.text ?? '').trim();
        if (!text) throw new Error('text must not be empty');
        const opts = {};
        if (args.voiceId) opts.voiceId = String(args.voiceId);
        if (args.speed != null) opts.speed = Number(args.speed);
        if (args.pitch != null) opts.pitch = Number(args.pitch);
        const wav = await plugin.synthesize(text, opts);
        const outPath = args.out
          ? resolve(String(args.out))
          : join(plugin.cfg.outDir, `astra-tts-${Date.now()}.wav`);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, wav);
        return { ok: true, wavPath: outPath, bytes: wav.length, text };
      } catch (e) {
        return { ok: false, error: (e && e.message) || String(e) };
      }
    },
  }));
}