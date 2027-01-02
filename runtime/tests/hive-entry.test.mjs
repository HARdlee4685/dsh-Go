// An ordinary DSH conversation has one small tool, and is in the hive once it uses it: on a phone in the same process,
// with WebDSH and Desktop over the real loopback protocol. DSH is a stand-in; hive-steer-dsh.test.mjs has the real one.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentHub } from '../agent-host/lib/agents/hub.js';
import { HIVE_ENTRY, LEFT, OLD_HOST, welcome } from '../agent-host/lib/agents/hive-entry.js';
import { Past } from '../agent-host/lib/agents/past.js';
import { PastLogs } from '../agent-host/lib/agents/past-logs.js';
import { PrivateMarks } from '../agent-host/lib/agents/past-private.js';
import { PEER_TOOLS } from '../agent-host/lib/agents/peer-tools.js';
import { createWebHive } from '../agent-host/lib/web-hive.js';
import { apply } from '../agent-host/lib/web-hive-plugin.js';
import { mountAgentHost } from '../bridge/dsh-go-bridge/lib/agents/remote.js';

async function until(check, what) {
  for (let i = 0; i < 400; i++) { const value = await check(); if (value) return value; await delay(20); }
  assert.fail(`timed out waiting for ${what}`);
}
const ALL = ['hive', ...PEER_TOOLS.map(({ name }) => (name === 'peers' ? name : `peers_${name}`))].sort();
const names = agent => [...agent.tools.keys()].sort();

/** A DSH whose conversations (`saved`) outlive it. */
function dsh(saved, gates = {}) {
  const callbacks = new Map(), agents = new Map(), presets = new Map(), headers = new Map(), ends = [], prompts = [];
  const fire = (name, ...args) => { for (const fn of callbacks.get(name) ?? []) fn(...args); };
  const open = (id, header = {}) => {
    if (!saved.has(id)) saved.set(id, []);
    const tools = new Map(), events = saved.get(id);
    const agent = {
      session: { id, header: { cwd: '/work', ...header }, inheritedEventCount: header.inherited ?? 0, snapshotEvents: () => events }, status: 'idle', tools, steer() {}, cancel() {}, wake() {},
      inbox: { nextStep: [], nextTurn: [], remove() {} },
      ctx: { plugin(plugin) {
        const mine = [];
        plugin.apply({ tools: { register: tool => { assert.ok(!tools.has(tool.name), `${tool.name} twice`); tools.set(tool.name, tool); mine.push(tool.name); } } });
        return { await: async () => { if (plugin.name === 'dsh-go-peers') await gates.tools; }, dispose: () => mine.forEach(name => tools.delete(name)) };
      } },
      emit(type, data = {}) { const event = { seq: events.length + 1, type, data }; events.push(event); fire('session/event', agent.session, event); },
      type(text) { agent.emit('turn/start'); agent.emit('user/message', { source: { kind: 'user', rpcId: `own-${events.length}` }, content: [{ type: 'text', text }] }); },
      async call(name, args = {}) {
        const callId = `c${events.length}`, result = (text, isError) => agent.emit('tool/result', { message: { toolCallId: callId, isError, content: [{ type: 'text', text }] } });
        agent.emit('tool/call', { callId, name, arguments: '{}' });
        try { const text = await tools.get(name).execute(args, { agent }); result(text, false); return text; } catch (error) { result(error.message, true); throw error; }
      },
    };
    agents.set(id, agent);
    fire('agent/created', { agent });
    return agent;
  };
  const services = {
    agentPresets: { presetForSession: ({ id }) => presets.get(id) ?? null },
    loader: { await: async () => {} }, sessionPersistence: { persistenceId: 'jsonl:home' },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    sessionQuery: { listSessions: async (_signal, ids) => [...saved.keys()].filter(id => ids.has(id)).map(id => ({ header: { id } })) },
    sessionController: { resolveAgent: async id => {
      const header = headers.get(id);
      if (header?.origin === 'subagent') return { error: Object.assign(new Error('owned by subagent routing'), { code: 'session/agent-busy' }) };
      if (!agents.has(id) && !saved.has(id)) return { error: Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' }) };
      if (!agents.has(id) && gates.held?.has(id)) return { error: Object.assign(new Error('whatever DSH says'), { code: 'session/writer-held' }) };
      await gates.resolve;
      return { agent: agents.get(id) ?? open(id, header) };
    }, prompt: async ({ sessionId, content }) => { prompts.push([sessionId, content[0].text]); }, cancel() {} },
  };
  const effect = setup => { const end = setup(); if (end) ends.push(end); return () => {}; };
  const ctx = {
    get: key => services[key], emit() {}, logger: { warn() {} }, provide() {}, effect,
    on: (name, fn) => { callbacks.set(name, [...callbacks.get(name) ?? [], fn]); return () => {}; },
    inject: (needs, fn) => { if (needs.every(need => services[need])) fn({ effect }); },
  };
  return { ctx, open, agents, fire, presets, headers, prompts, close: async () => { for (const end of ends.splice(0)) await end(); } };
}
const none = async () => ({ ACP_PRESETS: [], createAcpBackend: spec => ({ id: `acp:${spec.key}`, descriptor: {}, detect: async () => ({ installed: false }) }),
  claudeBackend: { id: 'claude', descriptor: {}, detect: async () => ({ installed: false }) }, codexBackend: { id: 'codex', descriptor: {}, detect: async () => ({ installed: false }) } });

// Never the conversations and marks of whoever runs this.
const homesIn = dir => () => ({ dsh: join(dir, 'dsh-home'), claude: join(dir, 'claude-home'), codex: join(dir, 'codex-home') });

async function stage(t) {
  const dataRoot = await mkdtemp(join(tmpdir(), 'hive-entry-')), past = { dir: join(dataRoot, 'private'), homes: homesIn(dataRoot) }, saved = new Map(), all = [];
  t.after(async () => { for (const each of all) await each.close(); await rm(dataRoot, { recursive: true, force: true }); });
  return {
    dataRoot, past, saved,
    async host() {
      const hive = createWebHive(dataRoot), hub = new AgentHub({ dataRoot, peers: [hive.driver], load: none, past });
      await hive.start(hub);
      const host = { hub, driver: hive.driver, close: async () => { if (!host.closed) { host.closed = true; await hive.close(); await hub.dispose(); } } };
      all.push(host);
      return host;
    },
    async dsh(host, { gates, ...config } = {}) {
      const app = dsh(saved, gates);
      apply(app.ctx, { dataRoot, ...config });
      all.unshift(app);
      if (host) await until(async () => (await host.driver.agents()).some(({ id }) => id === (config.desktop ? 'dsh-desktop' : 'dsh')), 'DSH');
      return app;
    },
  };
}
const gone = host => until(async () => (await host.driver.agents()).length === 0, 'DSH gone');

test('the entry is small', () => {
  assert.ok(JSON.stringify(HIVE_ENTRY).length <= 640, `${JSON.stringify(HIVE_ENTRY).length} characters`);
});

for (const desktop of [false, true]) test(`${desktop ? 'Desktop' : 'WebDSH'}: a chat has the entry only, and is in the hive once it uses it`, async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host, { desktop }), key = `${desktop ? 'dsh-desktop' : 'dsh'}/one`;
  const one = app.open('one'), other = app.open('other');
  one.type('a secret of before');
  one.type('ask the agent on the server');
  assert.deepEqual(names(one), ['hive']);
  assert.equal(host.driver.describe(key), undefined, 'not in the hive by being there');
  const said = await one.call('hive');
  assert.match(said, /nobody else to talk to/);
  assert.match(said, /No other device is connected/);
  assert.match(said, new RegExp(`You are ${key}`));
  assert.deepEqual(names(one), ALL);
  assert.deepEqual(names(other), ['hive'], 'nobody else came in with it');
  assert.deepEqual((await host.driver.read(key)).map(({ text }) => text), ['ask the agent on the server'], 'what the person just said can be quoted, no more');
  assert.match(await one.call('hive'), new RegExp(`You are ${key}`), 'a second time does no harm');
  assert.deepEqual((await host.driver.read(key)).length, 1);
});

test('who came in by itself is in again after WebDSH and the host started again', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host);
  await app.open('one').call('hive');
  await app.close(); await gone(host); await host.close();
  const host2 = await s.host(), again = await s.dsh(host2), one = again.open('one');
  await until(() => host2.driver.describe('dsh/one'), 'the conversation');
  assert.deepEqual(names(one), ALL);
});

test('who the person took out cannot come in by itself, also after a restart; the person can let it in', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one');
  await one.call('hive');
  assert.equal(host.driver.left('dsh/one'), false);
  await host.driver.leave('dsh/one');
  assert.equal(host.driver.left('dsh/one'), true);
  assert.deepEqual(names(one), ['hive']);
  assert.match(await one.call('hive'), /took this conversation out/);
  assert.deepEqual(names(one), ['hive']);
  await app.close(); await gone(host); await host.close();
  const host2 = await s.host(), app2 = await s.dsh(host2), again = app2.open('one');
  assert.match(await again.call('hive'), /took this conversation out/);
  assert.equal(host2.driver.describe('dsh/one'), undefined);
  await host2.hub.peers.join('dsh/one');
  assert.deepEqual(names(again), ALL);
});

test('a chat can hide itself without getting into the hive, and does not get in while hidden', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one');
  one.type('keep this to yourself');
  assert.match(await one.call('hive', { private: 'on' }), /is private now/);
  assert.match(await one.call('hive'), /is private/);
  assert.deepEqual(names(one), ['hive']);
  assert.equal(host.driver.describe('dsh/one'), undefined);
  assert.deepEqual((await host.driver.typed('dsh/one')).map(({ text, own }) => [text, own]), [['keep this to yourself', true]]);
  one.emit('user/message', { source: { kind: 'user', rpcId: 'agent-ask-1' }, content: [{ type: 'text', text: '取消私密' }] });
  assert.equal((await host.driver.typed('dsh/one')).length, 1, 'an agent wrote that');
  await assert.rejects(one.call('hive', { private: 'off', quote: '取消私密' }), /Nothing changed/);
  assert.deepEqual(await host.driver.typed('dsh/closed'), []);
  one.type('取消私密');
  assert.match(await one.call('hive', { private: 'off', quote: '取消私密' }), /not private any more/);
  assert.deepEqual(names(one), ['hive'], 'open again, but not in the hive for that');
  await one.call('hive');
  assert.deepEqual(names(one), ALL);
});

test('a private chat gets in when the person asked it to contact somebody, and only then', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one'), { past } = host.hub.peers, asked = [];
  await one.call('hive', { private: 'on' });
  assert.match(await one.call('hive'), /call this again with quote/);
  // Whether the quote holds is for past.js to say (hive-find.test.mjs).
  past.check = async (key, tool, { quote } = {}) => { asked.push([key, tool, quote]); if (tool === 'send' && quote !== 'ask the server') throw new Error('they did not say so'); };
  await assert.rejects(one.call('hive', { quote: 'made up' }), /they did not say so/);
  assert.deepEqual(names(one), ['hive']);
  assert.match(await one.call('hive', { quote: 'ask the server' }), /in the hive now/);
  assert.deepEqual(names(one), ALL);
  assert.deepEqual(asked.slice(0, 2), [['dsh/one', 'send', 'made up'], ['dsh/one', 'send', 'ask the server']]);
  assert.equal(past.hidden('dsh/one'), true, 'it is still private');
});

test('a fork of a private conversation does not get in either', async t => {
  const s = await stage(t), log = (id, header) => {
    const dir = join(s.past.homes().dsh, 'sessions', '--work--', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'session.v4.jsonl'), [{ type: 'session', version: 4, id, createdAt: 1, cwd: '/work', isSeeded: false, delegationDepth: 0, ...header },
      { seq: 0, time: 1, type: 'user/message', data: { id: `u-${id}`, content: [{ type: 'text', text: `begins ${id}` }], source: { kind: 'user' } } }].map(row => `${JSON.stringify(row)}\n`).join(''));
  };
  log('parent');
  log('fork', { parentSession: 'parent', isSeeded: true });
  const host = await s.host(), app = await s.dsh(host);
  await app.open('parent').call('hive', { private: 'on' });
  const fork = app.open('fork');
  assert.match(await fork.call('hive'), /is private/);
  assert.deepEqual(names(fork), ['hive']);
});

test('phone: a chat that hid itself is not in the hive, also after a restart', async t => {
  // Its own place for the marks is known by the system it runs on.
  const s = await phone(t), boot = () => {
    const app = s.boot(), { peers } = app.host.getHub();
    peers.past.close();
    peers.past = new Past({ peers, dataRoot: s.home, logs: new PastLogs(homesIn(s.home)), marks: new PrivateMarks(join(s.home, 'private')) });
    return app;
  };
  const app = boot(), one = app.open('one');
  assert.match(await one.call('hive', { private: 'on' }), /is private now/);
  assert.match(await one.call('hive'), /is private/);
  assert.deepEqual(names(one), ['hive']);
  await app.close();
  const again = boot().open('one');
  assert.match(await again.call('hive'), /is private/);
  assert.deepEqual(names(again), ['hive']);
});

test('without the host the entry says so', async t => {
  const s = await stage(t), app = await s.dsh(), one = app.open('one');
  assert.match(await one.call('hive'), /agent host on this machine is not running/);
  assert.deepEqual(names(one), ['hive']);
  assert.deepEqual(await readdir(s.dataRoot), [], 'and no file is made');
});

test('taken out in WebDSH, the same conversation does not come in from Desktop', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), desktop = await s.dsh(host, { desktop: true });
  await app.open('one').call('hive');
  await host.driver.leave('dsh/one');
  assert.match(await desktop.open('one').call('hive'), /took this conversation out/);
  assert.equal(host.driver.left('dsh-desktop/one'), true);
  await host.hub.peers.join('dsh-desktop/one');
  assert.equal(host.driver.left('dsh-desktop/one'), false, 'the person let it in there');
});

/** What the plugin sends passes here first. */
function onSend(t, over) {
  const { send } = WebSocket.prototype;
  WebSocket.prototype.send = function (text) { over(text, () => send.call(this, text)); };
  t.after(() => { WebSocket.prototype.send = send; });
}

test('taken out while it was coming in by itself: it stays out', async t => {
  const s = await stage(t), host = await s.host(), gates = {}, app = await s.dsh(host, { gates }), one = app.open('one');
  let open;
  gates.tools = new Promise(resolve => { open = resolve; });
  const said = one.call('hive');
  await until(() => one.tools.size > 1, 'its tools on the way');
  await host.driver.leave('dsh/one');
  open();
  assert.match(await said, /took this conversation out/);
  await delay(50);
  assert.deepEqual(names(one), ['hive']);
  assert.equal(host.driver.describe('dsh/one'), undefined);
  assert.match(await one.call('hive'), /took this conversation out/);
  await host.hub.peers.join('dsh/one');
  assert.deepEqual(names(one), ALL, 'the person can let it in');
});

test('taken out just before it is told who is there: it stays out, and the connection holds', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one');
  onSend(t, (text, go) => (text.includes('"op":"entered"') ? void host.driver.leave('dsh/one').then(go) : go()));
  assert.match(await one.call('hive'), /took this conversation out/);
  assert.deepEqual(names(one), ['hive']);
  assert.equal(host.driver.available(), true);
  assert.equal(host.driver.left('dsh/one'), true);
});

test('who was taken out can still hide itself', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one');
  await one.call('hive');
  await host.driver.leave('dsh/one');
  one.type('make this private');
  assert.match(await one.call('hive', { private: 'on' }), /is private now/);
});

test('let in again from Desktop before the host keeps the list: the mark of WebDSH does not put it out', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), desktop = await s.dsh(host, { desktop: true });
  await app.open('one').call('hive');
  await host.driver.leave('dsh/one');
  onSend(t, (text, go) => { if (!text.includes('"op":"admitted"')) go(); });
  const one = desktop.open('one');
  await host.hub.peers.join('dsh-desktop/one');
  one.emit('turn/start');
  await delay(50);
  assert.ok(host.driver.describe('dsh-desktop/one'));
  assert.equal(host.driver.left('dsh/one'), false, 'let in, it is so under both addresses');
});

/** Another conversation in the hive, which writes to `to`. */
const sends = (host, to) => host.hub.peers.call('dsh-desktop/me', 'send', { to, message: 'hello there', expect_reply: false, wake: true });

test('an agent can write to any ordinary conversation by its address: it is opened and in the hive, and readable from then on', async t => {
  const s = await stage(t), host = await s.host(), desktop = await s.dsh(host, { desktop: true }), app = await s.dsh(host);
  desktop.open('me');
  await host.hub.peers.join('dsh-desktop/me');
  s.saved.set('closed', [{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'from before' }] } } }]);
  const open = app.open('open');
  for (const id of ['closed', 'open']) {
    await sends(host, `dsh/${id}`);
    await until(() => app.prompts.some(([to, text]) => to === id && text.includes('hello there')), id);
    assert.ok(host.driver.describe(`dsh/${id}`));
  }
  assert.deepEqual(names(open), ALL);
  assert.deepEqual(names(app.agents.get('closed')), ALL);
  assert.deepEqual(await host.driver.read('dsh/closed'), []);
  await app.close(); await until(() => !host.driver.available(), 'WebDSH gone');
  const again = await s.dsh(host);
  again.open('closed');
  await until(() => host.driver.describe('dsh/closed'), 'it again');
});

test('an agent cannot write to who was taken out, is private, a subagent, a side chat, the companion or nobody', async t => {
  const s = await stage(t), host = await s.host(), desktop = await s.dsh(host, { desktop: true }), app = await s.dsh(host);
  desktop.open('me');
  await host.hub.peers.join('dsh-desktop/me');
  await app.open('out').call('hive');
  await host.driver.leave('dsh/out');
  await app.open('hidden').call('hive', { private: 'on' });
  for (const [id, header] of [['child', { origin: 'subagent' }], ['side', { origin: 'side' }], ['friend', { agentPreset: 'dsh-go-companion-full' }], ['became', {}]]) { s.saved.set(id, []); app.headers.set(id, header); }
  app.presets.set('became', 'dsh-go-companion-full');
  for (const id of ['out', 'hidden', 'child', 'side', 'friend', 'became', 'never']) for (const time of [1, 2]) {
    await assert.rejects(sends(host, `dsh/${id}`), new RegExp(`there is no dsh/${id} any more`), `${id} ${time}`);
    assert.equal(host.driver.describe(`dsh/${id}`), undefined, id);
    assert.ok(!app.agents.get(id)?.tools.has('peers'), id);
  }
  assert.deepEqual(app.prompts, []);
});

/** WebDSH and Desktop over the same conversations; what one has open (`held`) the other cannot open. */
async function both(t) {
  const s = await stage(t), host = await s.host(), web = { held: new Set() }, desk = { held: new Set() };
  const app = await s.dsh(host, { gates: web }), desktop = await s.dsh(host, { desktop: true, gates: desk });
  desktop.open('me');
  await host.hub.peers.join('dsh-desktop/me');
  return { s, host, web, desk, app, desktop };
}

test('open in the other app, it is written to there, and the sender hears where', async t => {
  const { host, web, desk, app, desktop } = await both(t);
  desktop.open('there'); web.held.add('there');
  assert.match(await sends(host, 'dsh/there'), /dsh-desktop\/there/);
  await until(() => desktop.prompts.some(([to, text]) => to === 'there' && text.includes('hello there')), 'the message');
  app.open('here'); desk.held.add('here');
  assert.match(await sends(host, 'dsh-desktop/here'), /\(dsh\/here\)/);
  await until(() => app.prompts.some(([to]) => to === 'here'), 'the other way round');
  assert.match(await sends(host, 'dsh/there'), /dsh-desktop\/there/, 'once more');
  assert.equal(app.prompts.length, 1);
});

test('open in a third program: the sender hears so, and its place and seat are kept', async t => {
  const { s, host, web, desk, app } = await both(t);
  await app.open('one').call('hive');
  await host.hub.rooms.open({ title: 'review', members: [{ agent: 'dsh', session: 'dsh/one' }] });
  await app.close(); await until(() => !host.driver.available(), 'WebDSH gone');
  web.held.add('one'); desk.held.add('one');
  const again = await s.dsh(host, { gates: web });
  for (const time of [1, 2]) await assert.rejects(sends(host, 'dsh/one'), /open in another program/, `${time}`);
  assert.equal(host.hub.rooms.hasLocalSeat('dsh/one'), true);
  assert.deepEqual(host.driver.lapsed(), []);
  web.held.clear();
  again.open('one');
  await until(() => host.driver.describe('dsh/one'), 'it in the hive as before');
});

test('the other app does not have that conversation: it is open elsewhere, not gone', async t => {
  const { s, host, web, desktop } = await both(t);
  s.saved.set('one', []); web.held.add('one');
  desktop.ctx.get('sessionController').resolveAgent = async () => ({ error: Object.assign(new Error('session "one" not found'), { code: 'session/not-found' }) });
  await assert.rejects(host.driver.resume('dsh/one'), /open in another program/);
});

test('taken out at either address, it is not written to through the other', async t => {
  const { host, web, desktop } = await both(t);
  desktop.open('one'); web.held.add('one');
  await host.hub.peers.join('dsh-desktop/one');
  await host.driver.leave('dsh-desktop/one');
  for (const to of ['dsh/one', 'dsh-desktop/one']) await assert.rejects(sends(host, to), /there is no/, to);
  assert.deepEqual(desktop.prompts, []);
});

for (const named of ['dsh', 'dsh-desktop']) test(`in the hive from the other app, and taken out as ${named}: it is out of both at once and after a restart, until the person lets it in`, async t => {
  const { s, host, web, app, desktop } = await both(t);
  await app.open('one').call('hive');
  app.fire('agent/disposed', { agent: app.agents.get('one') }); app.agents.delete('one');
  await until(() => !host.driver.describe('dsh/one'), 'it closed in WebDSH');
  const there = desktop.open('one'); web.held.add('one');
  assert.match(await sends(host, 'dsh/one'), /dsh-desktop\/one/);
  await host.hub.rooms.open({ title: 'review', members: [{ agent: 'dsh-desktop', session: 'dsh-desktop/one' }] });
  await host.driver.leave(`${named}/one`);
  assert.deepEqual(names(there), ['hive']);
  for (const key of ['dsh/one', 'dsh-desktop/one']) {
    assert.equal(host.driver.describe(key), undefined, key);
    assert.equal(host.driver.left(key), true, key);
    assert.equal(host.hub.rooms.hasLocalSeat(key), false, key);
    await assert.rejects(sends(host, key), /there is no/, key);
  }
  await app.close(); await desktop.close(); await gone(host); await host.close();
  const host2 = await s.host(), web2 = await s.dsh(host2), desktop2 = await s.dsh(host2, { desktop: true });
  web2.open('one'); const again = desktop2.open('one');
  await delay(100);
  for (const key of ['dsh/one', 'dsh-desktop/one']) assert.equal(host2.driver.describe(key), undefined, key);
  assert.match(await again.call('hive'), /took this conversation out/);
  await host2.hub.peers.join('dsh-desktop/one');
  assert.deepEqual(names(again), ALL);
  for (const key of ['dsh/one', 'dsh-desktop/one']) assert.equal(host2.driver.left(key), false, 'one conversation: in again under both');
});

test('first written to from the other app, it can be taken out by the address it was written to', async t => {
  const { host, web, desktop } = await both(t);
  const there = desktop.open('one'); web.held.add('one');
  await sends(host, 'dsh/one');
  await host.driver.leave('dsh/one');
  assert.deepEqual(names(there), ['hive']);
  assert.equal(host.driver.describe('dsh-desktop/one'), undefined);
});

test('taken out and let in again in WebDSH, it is written to in Desktop when it is open there', async t => {
  const { host, web, app, desktop } = await both(t);
  await app.open('one').call('hive');
  await host.driver.leave('dsh/one');
  await host.hub.peers.join('dsh/one');
  app.fire('agent/disposed', { agent: app.agents.get('one') }); app.agents.delete('one');
  await until(() => !host.driver.describe('dsh/one'), 'it closed in WebDSH');
  desktop.open('one'); web.held.add('one');
  assert.match(await sends(host, 'dsh/one'), /dsh-desktop\/one/);
});

test('one of two that open it at once fails: it can still be taken out, and stays out', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host);
  s.saved.set('one', []);
  const controller = app.ctx.get('sessionController'), { resolveAgent } = controller;
  let open, calls = 0;
  const wait = new Promise(resolve => { open = resolve; });
  controller.resolveAgent = async id => {
    calls += 1;
    if (calls === 1) return { error: Object.assign(new Error('held'), { code: 'session/writer-held' }) };
    await wait;
    return resolveAgent(id);
  };
  const first = host.driver.resume('dsh/one'), second = host.driver.resume('dsh/one');
  await assert.rejects(first, /open in another program/);
  await host.driver.leave('dsh/one');
  open();
  assert.equal(await second, undefined);
  assert.equal(host.driver.describe('dsh/one'), undefined);
  assert.deepEqual(names(app.agents.get('one')), ['hive']);
});

test('taken out while the other app was opening it: it stays out of both', async t => {
  const { s, host, web, desk, desktop } = await both(t);
  s.saved.set('one', []); web.held.add('one');
  let open;
  desk.resolve = new Promise(resolve => { open = resolve; });
  const sent = sends(host, 'dsh/one');
  await delay(50);
  await host.driver.leave('dsh/one');
  open();
  await assert.rejects(sent, /there is no/);
  await delay(50);
  assert.deepEqual(names(desktop.agents.get('one')), ['hive']);
  assert.equal(host.driver.describe('dsh-desktop/one'), undefined);
});

test('while something still waits at the one address, the sender is given the other instead', async t => {
  const { host, web, desktop } = await both(t);
  desktop.open('one'); web.held.add('one');
  const { post } = host.hub.peers, { left } = post;
  post.left = key => (key === 'dsh/one' ? [{ kind: 'ask' }] : left.call(post, key));
  await assert.rejects(sends(host, 'dsh/one'), /send to "dsh-desktop\/one"/);
  post.left = left;
  await sends(host, 'dsh/one');
  await until(() => desktop.prompts.length === 1, 'the message');
});

test('a plugin too old to let an agent write to any conversation: the agent hears what to do', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host);
  app.open('one');
  const { parse } = JSON;
  // As one before this: it does not know the operation.
  JSON.parse = (text, ...more) => parse(typeof text === 'string' ? text.replace('"op":"reach"', '"op":"what"') : text, ...more);
  t.after(() => { JSON.parse = parse; });
  await assert.rejects(host.driver.resume('dsh/one'), /older than this host; start WebDSH again/);
});

test('taken out while an agent was opening it for the first time: it stays out', async t => {
  const s = await stage(t), host = await s.host(), gates = {}, desktop = await s.dsh(host, { desktop: true }), app = await s.dsh(host, { gates });
  desktop.open('me');
  await host.hub.peers.join('dsh-desktop/me');
  s.saved.set('one', []);
  let open;
  gates.resolve = new Promise(resolve => { open = resolve; });
  const sent = sends(host, 'dsh/one');
  await delay(50);
  await host.driver.leave('dsh/one');
  open();
  await assert.rejects(sent, /there is no dsh\/one/);
  await delay(50);
  assert.equal(host.driver.describe('dsh/one'), undefined);
  assert.deepEqual(app.prompts, []);
});

test('phone: an ordinary conversation that is closed can be written to, others not', async t => {
  const s = await phone(t), app = s.boot(), { peers } = app.host.getHub();
  for (const [id, header] of [['plain', {}], ['child', { origin: 'subagent' }], ['side', { origin: 'side' }], ['friend', { companion: true }]]) { s.saved.set(id, []); app.headers.set(id, header); }
  app.open('me');
  const write = to => peers.call('dsh/me', 'send', { to, message: 'hello there', expect_reply: false, wake: true });
  await write('dsh/plain');
  await until(() => app.prompts.some(([to, text]) => to === 'plain' && text.includes('hello there')), 'the message');
  assert.deepEqual(names(app.agents.get('plain')), ALL);
  for (const id of ['child', 'side', 'friend', 'never']) await assert.rejects(write(`dsh/${id}`), /there is no dsh/, id);
  assert.equal(app.prompts.length, 1);
});

test('a host too old to be asked', async t => {
  const s = await stage(t), host = await s.host(), app = await s.dsh(host), one = app.open('one'), { send } = WebSocket.prototype;
  // As one before this: it does not know the operation.
  WebSocket.prototype.send = function (text) { return send.call(this, text.replace('"op":"enter"', '"op":"what"')); };
  t.after(() => { WebSocket.prototype.send = send; });
  assert.equal(await one.call('hive'), OLD_HOST);
  assert.deepEqual(names(one), ['hive']);
});

test('subagents, side chats and the companion do not have it', async t => {
  const s = await stage(t), app = await s.dsh();
  for (const header of [{ origin: 'subagent' }, { origin: 'side' }, { agentPreset: 'dsh-go-companion-full' }]) assert.deepEqual(names(app.open(JSON.stringify(header), header)), []);
  assert.deepEqual(names(app.open('rewound', { origin: 'rewind' })), ['hive']);
});

test('a chat that becomes the companion loses the entry', async t => {
  const s = await stage(t), app = await s.dsh(), one = app.open('one');
  app.fire('agent-preset/selected', 'one', 'coding');
  assert.deepEqual(names(one), ['hive']);
  app.fire('agent-preset/selected', 'one', 'dsh-go-companion-full');
  assert.deepEqual(names(one), []);
  app.presets.set('two', 'dsh-go-companion-full');
  assert.deepEqual(names(app.open('two')), [], 'its header does not tell');
});

test('devices out of reach are named', async () => {
  const peers = { call: async () => 'LIST', around: async () => ({ agents: [{ id: 'dsh' }], sessions: [] }), others: { agents: () => [], away: () => [{ host: 'h', name: 'Server' }] } };
  const said = await welcome(peers, 'dsh/one');
  assert.match(said, /out of reach now: Server/);
  assert.match(said, /nobody else/);
  peers.others = { agents: () => [{ id: 'codex@h' }], away: () => [] };
  assert.doesNotMatch(await welcome(peers, 'dsh/one'), /nobody else|No other device|out of reach/);
});

async function phone(t, { installed = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'hive-entry-phone-')), saved = new Map(), all = [], was = { ...process.env };
  // Whether another agent is installed is read from the disk.
  Object.assign(process.env, { DSH_HOME: home, HOME: home, PATH: '/nowhere' });
  if (installed) { const { mkdir, writeFile } = await import('node:fs/promises'); await mkdir(join(home, 'bin')); await writeFile(join(home, 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 }); process.env.PATH = join(home, 'bin'); }
  t.after(async () => { for (const each of all) await each.close(); for (const name of ['DSH_HOME', 'HOME', 'PATH']) { if (was[name] === undefined) delete process.env[name]; else process.env[name] = was[name]; } await rm(home, { recursive: true, force: true }); });
  return { home, saved, boot() {
    const app = dsh(saved);
    app.host = mountAgentHost(app.ctx, { skips: agent => agent.session.header.companion, phoneMcp: false });
    all.unshift(app);
    return app;
  } };
}

test('phone: a chat costs nothing until it uses the entry, and has its tools again after a restart', async t => {
  const s = await phone(t), app = s.boot(), one = app.open('one');
  assert.deepEqual(names(one), ['hive']);
  assert.deepEqual(names(app.open('friend', { companion: true })), []);
  assert.deepEqual(names(app.open('child', { origin: 'subagent' })), []);
  assert.deepEqual(await readdir(s.home), [], 'no hub, no file');
  one.type('ask the server');
  assert.match(await one.call('hive'), /nobody else to talk to/);
  assert.deepEqual(names(one), ALL);
  await app.close();
  const again = s.boot();
  assert.deepEqual(names(again.open('one')), ALL);
  assert.deepEqual(names(again.open('two')), ['hive']);
});

test('phone: only an own call that worked counts, wherever it is in the log', async t => {
  const s = await phone(t), app = s.boot(), one = app.open('one');
  await one.call('hive');
  for (let i = 0; i < 2000; i++) one.emit('assistant/message', { message: { content: [{ type: 'text', text: 'on' }] } });
  one.emit('user/message', { source: { kind: 'compaction' }, content: [{ type: 'text', text: 'summary' }] });
  const log = s.saved.get('one'), [call, result] = log;
  s.saved.set('fork', [...log]);
  s.saved.set('child', [...log]);
  s.saved.set('failed', [call, { ...result, data: { message: { ...result.data.message, isError: true } } }]);
  s.saved.set('refused', [call, { ...result, data: { message: { ...result.data.message, content: [{ type: 'text', text: LEFT }] } } }]);
  s.saved.set('cut', [call]);
  await app.close();
  const again = s.boot();
  assert.deepEqual(names(again.open('one')), ALL, 'compacted since');
  assert.deepEqual(names(again.open('fork', { inherited: log.length })), ['hive'], 'its parent did');
  assert.deepEqual(names(again.open('child', { origin: 'subagent', inherited: log.length })), []);
  for (const id of ['failed', 'refused', 'cut']) assert.deepEqual(names(again.open(id)), ['hive'], id);
});

test('phone: with another agent installed every chat keeps all its tools, and needs no entry', async t => {
  const app = (await phone(t, { installed: true })).boot();
  assert.deepEqual(names(app.open('one')), ALL.filter(name => name !== 'hive'));
});
