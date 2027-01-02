// Saved conversations as their programs keep them on disk: DSH, Claude Code and Codex. Files are
// streamed line by line; nothing is opened in its program and no agent starts, which the
// catalogs of Codex and ACP agents do. What is kept in memory of each is its title, not its text.
import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dshStoreHome } from './catalog-filter.js';
import { linesOf } from './dsh-history.js';
import { mask } from './past-mask.js';

const COMPANION = 'dsh-go-companion-full';
const FRESH = 1_000;
const dirents = dir => readdir(dir, { withFileTypes: true }).catch(() => []);
const textOf = content => (typeof content === 'string' ? content
  : (Array.isArray(content) ? content : []).filter(part => /^text$/i.test(part?.type)).map(part => part.text).join(''));

export const pastHomes = (env = {}) => ({
  dsh: dshStoreHome(env.DSH_HOME),
  claude: env.CLAUDE_CONFIG_DIR || process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  codex: env.CODEX_HOME || process.env.CODEX_HOME || join(homedir(), '.codex'),
});

/** A fork starts with the messages of its source, as they were; DSH does not write down which that was. */
const headOf = (time, text) => createHash('sha256').update(JSON.stringify([time, text])).digest('hex');

// Each tells what a line is: {meta} about the conversation, {who, text} said in it, {back: n} the last n turns are undone.
const FORMATS = {
  dsh: {
    about: line => /"type":"(?:session|session\/title|agent-preset\/selected)"/.test(line.slice(0, 400)),
    said: line => /"type":"(?:user|assistant)\/message"/.test(line.slice(0, 400)),
    parse(record) {
      const { type, data: d, seq, time } = record;
      if (type === 'session') {
        const closed = record.origin === 'subagent' || record.origin === 'side' || record.agentPreset === COMPANION;
        return { meta: { id: record.id, cwd: record.cwd, createdAt: record.createdAt, parent: record.parentSession, ...(closed ? { closed } : {}) } };
      }
      if (type === 'session/title') return { meta: { title: d.title } };
      if (type === 'agent-preset/selected') return { meta: d.agentPreset === COMPANION ? { closed: true } : {} };
      if (type === 'user/message') return d.source?.kind && d.source.kind !== 'user' ? undefined : { id: String(seq), time, who: 'asked', text: textOf(d.content) };
      if (type === 'assistant/message') return { id: String(seq), time, who: 'said', text: textOf(d.message?.content) };
    },
  },
  claude: {
    about: line => /"type":"(?:custom-title|ai-title)"/.test(line),
    said: line => /"type":"(?:user|assistant)"/.test(line),
    parse(record) {
      if (record.type === 'custom-title') return { meta: { named: record.customTitle } };
      if (record.type === 'ai-title') return { meta: { title: record.aiTitle } };
      if (record.type !== 'user' && record.type !== 'assistant') return;
      if (record.isSidechain) return; // a subagent's, in the file of its caller
      const time = Date.parse(record.timestamp), meta = { cwd: record.cwd, createdAt: time, parent: record.forkedFrom?.sessionId };
      const text = textOf(record.message?.content);
      if (record.isMeta || record.isCompactSummary || /^\s*<(?:command-|local-command|system-reminder|task-notification)/.test(text)) return { meta };
      return { meta, time, who: record.type === 'user' ? 'asked' : 'said', text };
    },
  },
  codex: {
    about: line => /"type":"(?:session_meta|thread_rolled_back)"/.test(line.slice(0, 400)),
    said: line => /"type":"(?:user_message|agent_message|item_completed)"/.test(line.slice(0, 400)),
    parse({ type, timestamp, payload: p }, known) {
      if (type === 'session_meta') {
        // A fork repeats the line of its source after its own.
        if (known.id) return;
        const closed = typeof p.source === 'object' && p.source !== null && (p.source.subagent ?? p.source.subAgent) !== undefined;
        return { meta: { id: p.id, cwd: p.cwd, createdAt: Date.parse(p.timestamp ?? timestamp), parent: p.forked_from_id ?? p.parent_thread_id, paged: p.history_mode === 'paginated', ...(closed ? { closed } : {}) } };
      }
      if (type !== 'event_msg') return;
      if (p.type === 'thread_rolled_back') return { back: p.num_turns };
      const time = Date.parse(timestamp), item = known.paged && p.type === 'item_completed' ? p.item : undefined;
      if (item) return { UserMessage: { time, who: 'asked', text: textOf(item.content) }, AgentMessage: { time, who: 'said', text: textOf(item.content) } }[item.type];
      if (!known.paged && p.type === 'user_message') return { time, who: 'asked', text: p.message };
      if (!known.paged && p.type === 'agent_message') return { time, who: 'said', text: p.message };
    },
  },
};

export class PastLogs {
  #homes;
  #infos = new Map(); // file -> { mtime, size, info }
  #rows;

  constructor(homes = pastHomes) {
    this.#homes = homes;
  }

  /** Every saved conversation, newest first: `{id, kind, file, mtime, size, archived?}`. */
  rows() {
    if (this.#rows && Date.now() - this.#rows.at < FRESH) return this.#rows.list;
    const list = this.#list();
    this.#rows = { at: Date.now(), list };
    return list;
  }

  async #list() {
    const homes = this.#homes(), rows = [];
    const add = (kind, id, file, archived) => rows.push({ kind, id, file, ...(archived ? { archived } : {}) });
    const workspace = await readFile(join(homes.dsh, 'storages', 'workspace.json'), 'utf8').then(JSON.parse).catch(() => undefined);
    const gone = new Set(workspace?.global?.archivedSessionIds ?? []);
    await Promise.all([
      ...(await dirents(join(homes.dsh, 'sessions'))).map(async project => {
        for (const { name: id } of await dirents(join(homes.dsh, 'sessions', project.name))) {
          const dir = join(homes.dsh, 'sessions', project.name, id), log = (await dirents(dir)).find(({ name }) => /^session\.v4\.jsonl(?:\.zstd)?$/.test(name));
          if (log) add('dsh', id, join(dir, log.name), gone.has(id));
        }
      }),
      ...(await dirents(join(homes.claude, 'projects'))).map(async project => {
        for (const { name } of await dirents(join(homes.claude, 'projects', project.name))) {
          const id = /^([\da-f]{8}-[\da-f-]{27})\.jsonl$/i.exec(name)?.[1];
          if (id) add('claude', id, join(homes.claude, 'projects', project.name, name));
        }
      }),
      ...['sessions', 'archived_sessions'].map(async folder => {
        for (const entry of await readdir(join(homes.codex, folder), { withFileTypes: true, recursive: true }).catch(() => [])) {
          const id = /^rollout-.*?([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})\.jsonl(?:\.zst)?$/i.exec(entry.name)?.[1];
          if (id) add('codex', id, join(entry.parentPath, entry.name), folder !== 'sessions');
        }
      }),
    ]);
    await Promise.all(rows.map(async row => {
      const info = await stat(row.file).catch(() => undefined);
      Object.assign(row, { mtime: info?.mtimeMs, size: info?.size });
    }));
    return rows.filter(({ mtime }) => mtime !== undefined).sort((a, b) => b.mtime - a.mtime || (a.id < b.id ? 1 : -1));
  }

  async row(id) {
    return (await this.rows()).find(row => row.id === id);
  }

  /** `{title, cwd, createdAt, parent, head, closed}`; undefined when this is no conversation that can be read. */
  async info(row, signal) {
    const had = this.#infos.get(row.file);
    return had?.mtime === row.mtime && had.size === row.size ? had.info : this.scan(row, { signal });
  }

  /**
   * Reads it through once and gives its info. `heard({id, time, who, text, turn})` gets each message, only those with
   * one of `words` when there are any; true stops there. `undone(turn)`: what came from this turn on does not count.
   */
  async scan(row, { words, heard, undone, signal } = {}) {
    const { about, said, parse } = FORMATS[row.kind], known = row.kind === 'claude' ? { id: row.id } : {}; // a resumed one may begin with lines under another id
    let count = 0, turn = 0, stopped = false, whole = true;
    try {
      for await (const line of linesOf(row.file, /\.zstd?$/.test(row.file))) {
        signal?.throwIfAborted();
        const talk = said(line);
        if (!talk && !about(line)) continue;
        if (talk) count += 1;
        if (talk && known.head && known.first) {
          const low = heard && words && line.toLowerCase();
          if (!heard || (words && !words.some(word => low.includes(word)))) {
            // Only Codex takes turns back, by their number.
            if (row.kind === 'codex' && line.slice(0, 400).includes(known.paged ? '"type":"UserMessage"' : '"type":"user_message"')) turn += 1;
            continue;
          }
        }
        let record;
        try { record = JSON.parse(line); } catch { continue; } // being written just now
        const item = parse(record, known);
        if (!item) continue;
        for (const [name, value] of Object.entries(item.meta ?? {})) {
          if (name === 'title' || name === 'named' || name === 'closed') known[name] = value;
          else known[name] ??= value;
        }
        if (item.back) { turn = Math.max(0, turn - item.back); if (known.first?.turn > turn) known.first = undefined; undone?.(turn + 1); continue; }
        if (!item.text?.trim()) continue;
        if (item.who === 'asked') { turn += 1; known.first ??= { turn, text: mask(item.text).trim().slice(0, 2_000) }; }
        known.head ??= headOf(item.time, item.text);
        if (heard?.({ id: item.id ?? String(count), time: item.time, who: item.who, text: item.text, turn })) { stopped = true; break; }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      whole = false; // cut off, or replaced while it was read: what came before counts
    }
    if (known.id !== row.id) return undefined;
    const info = { title: known.named || known.title || known.first?.text.split('\n')[0], cwd: known.cwd, createdAt: known.createdAt, parent: known.parent, head: known.head, closed: known.closed === true };
    if (!stopped && whole) this.#infos.set(row.file, { mtime: row.mtime, size: row.size, info });
    return info;
  }
}
