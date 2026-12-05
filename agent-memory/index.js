// agent-memory tools row: registers the model-facing memory tools on top of the
// `agentMemoryEngine` service provided by the engine row of this bundle.
// Tool names follow the harness convention (`domain_verb`), so an agent that has
// used another memory plugin finds the same three verbs here.
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = 'agent-memory';
export const inject = ['tools', 'agentMemoryEngine'];

const KINDS = ['detail', 'experience', 'dialogue', 'code'];

function renderMemory(_args, v) {
  if (!v || v.ok !== true) return [{ type: 'text', text: 'memory error: ' + String(v && v.error || 'unknown') }];
  const d = v.data || {};
  if (Array.isArray(d.results)) {
    if (d.results.length === 0) return [{ type: 'text', text: 'No memories matched the query.' }];
    const lines = d.results.map((r, i) => {
      const meta = '[' + (r.kind || '?') + (r.project ? ' · project=' + r.project : '') + '] score=' + r.score + ' id=' + r.id;
      let t = String(r.text || '');
      if (t.length > 1200) t = t.slice(0, 1200) + '…[truncated]';
      return (i + 1) + '. ' + meta + '\n' + t;
    });
    return [{ type: 'text', text: 'Memory matches (ranking: ' + (d.mode || 'lexical') + '):\n\n' + lines.join('\n\n') }];
  }
  if (d.id !== undefined) {
    let text = 'Stored memory with id ' + d.id + ' (total ' + d.total + ').';
    if (d.vector === 'failed') text += ' Vector mirror failed: ' + d.mirrorError;
    else if (d.vector === 'ok') text += ' Mirrored to the vector store.';
    return [{ type: 'text', text }];
  }
  if (d.deleted === true) return [{ type: 'text', text: 'Forgot memory ' + d.id + ' (total ' + d.total + ').' }];
  if (d.deleted === false) return [{ type: 'text', text: 'Nothing stored under id ' + d.id + '; nothing removed.' }];
  if (Array.isArray(d.records)) {
    const lines = d.records.map((r) => '- id=' + r.id + ' [' + r.kind + '] ' + r.ts + (r.project ? ' project=' + r.project : '') + ' — ' + r.head.replace(/\s+/g, ' '));
    return [{ type: 'text', text: 'Latest ' + d.records.length + ' of ' + d.total + ' memories:\n' + lines.join('\n') }];
  }
  return [{ type: 'text', text: JSON.stringify(d).slice(0, 2000) }];
}

const outSchema = {
  type: 'object',
  // The dsh-tools author DSL requires an explicit openness flag on every
  // object node (it is compiled synchronously inside defineTool). `data`
  // carries heterogeneous results (records, stats, counts, ...), so both
  // this object and `data` stay open.
  additionalProperties: true,
  properties: {
    ok: { type: 'boolean' },
    error: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
};

async function call(fn) {
  try {
    const data = await fn();
    const result = { ok: true, data };
    return result;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function apply(ctx, config) {
  const engine = ctx.agentMemoryEngine;

  ctx.tools.register(defineTool({
    name: 'memory_store',
    description:
      'Store one durable memory that survives across chats and restarts (the plugin keeps it in the profile storage; ' +
      'when a vector store is configured, the same text is mirrored there and used for ranking). ' +
      'Use after significant decisions, when learning user preferences or facts about projects and people, hard-won lessons, or important dialogue details. ' +
      'Keep text self-contained — name things explicitly instead of "this" or "that"; 1-5 sentences is ideal. ' +
      'kind: detail (facts/preferences/paths), experience (lessons/how-to), dialogue (conversation context), code (codebase notes). ' +
      'Storing the same text again replaces the earlier copy (same id), so it is idempotent.',
    parameters: {
      text: { type: 'string', required: true, description: 'The self-contained memory text to store.' },
      kind: { type: 'string', enum: KINDS, description: 'Memory kind (default detail).' },
      project: { type: 'string', description: 'Optional project tag for filtering.' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Optional short tags (max 16).' },
    },
    output: { schema: outSchema, render: renderMemory },
    async execute(args) {
      return call(() => engine.store({ text: args.text, kind: args.kind || 'detail', project: args.project, tags: args.tags }));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'memory_recall',
    description:
      'Search the durable memory. Use it at the start of a task when the user references past work, projects, preferences, decisions, or details, ' +
      'and before answering questions like "what did we decide / where is X / what was that project". ' +
      'Phrase the query with concrete nouns and synonyms for best recall; ranking is lexical unless a vector store is configured and reachable. ' +
      'Returns matches with text, kind, optional project/tags, score, and id (the id is what memory_forget takes).',
    parameters: {
      query: { type: 'string', required: true, description: 'What to remember — a short natural-language query.' },
      limit: { type: 'integer', description: 'Max matches to return (default 5, max 20).' },
      kind: { type: 'string', enum: KINDS, description: 'Optional filter by memory kind.' },
      project: { type: 'string', description: 'Optional filter by project tag.' },
    },
    output: { schema: outSchema, render: renderMemory },
    async execute(args) {
      return call(() => engine.recall({
        query: args.query,
        limit: typeof args.limit === 'number' ? args.limit : 5,
        kind: args.kind,
        project: args.project,
      }));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'memory_forget',
    description:
      'Delete one memory by its id (ids come from memory_recall results or memory_store responses). ' +
      'Use when a stored fact is obsolete, wrong, or the user asks to forget something. Reports whether anything was removed.',
    parameters: {
      id: { type: 'string', required: true, description: 'The id of the memory to delete.' },
    },
    output: { schema: outSchema, render: renderMemory },
    async execute(args) {
      return call(() => engine.forget({ id: args.id }));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'memory_list',
    description:
      'List the most recently stored memories without a query (newest first), as id, kind, timestamp, project, tags, length, and a 200-character head. ' +
      'Use it to audit what is stored, to find stale entries, or when a keyword search keeps missing the record you remember.',
    parameters: {
      kind: { type: 'string', enum: KINDS, description: 'Optional filter by memory kind.' },
      project: { type: 'string', description: 'Optional filter by project tag.' },
      limit: { type: 'integer', description: 'How many newest records to return (default 50, max 500).' },
    },
    output: { schema: outSchema, render: renderMemory },
    async execute(args) {
      return call(() => Promise.resolve(engine.list({ kind: args.kind, project: args.project, limit: typeof args.limit === 'number' ? args.limit : 50 })));
    },
  }));

  ctx.tools.register(defineTool({
    name: 'memory_stats',
    description:
      'Report memory state: engine readiness, total and visible records, counts by kind, capacity, the namespace this plugin filters to, ' +
      'and whether the optional vector mirror is off, working, or degraded. Call it when recall behaves oddly or before trusting a zero-match answer.',
    parameters: {},
    output: { schema: outSchema, render: renderMemory },
    async execute() {
      return call(() => Promise.resolve(engine.stats()));
    },
  }));
}
