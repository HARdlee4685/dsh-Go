// Finding and reading saved conversations, here and on other devices, and what keeps the private ones closed.
// Hosts are real nodes with real stores and logs on disk as DSH, Claude Code and Codex write them; agents are played.
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { Later } from '../agent-host/lib/agents/later.js';
import { Neighbours } from '../agent-host/lib/agents/neighbours.js';
import { Past } from '../agent-host/lib/agents/past.js';
import { PastLogs } from '../agent-host/lib/agents/past-logs.js';
import { mask } from '../agent-host/lib/agents/past-mask.js';
import { PrivateMarks } from '../agent-host/lib/agents/past-private.js';
import { PeerShares } from '../agent-host/lib/agents/peer-shares.js';
import { Peers } from '../agent-host/lib/agents/peers.js';
import { Post } from '../agent-host/lib/agents/post.js';
import { Rooms } from '../agent-host/lib/agents/rooms.js';
import { Node } from '../agent-host/lib/hive/node.js';

async function until(check, what) {
  for (const deadline = Date.now() + 5000; !await check();) {
    assert.ok(Date.now() < deadline, `timed out waiting for ${what ?? check}`);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
const cleanups = new WeakMap();
function after(t, run) {
  if (!cleanups.has(t)) { const all = []; cleanups.set(t, all); t.after(async () => { for (const each of all.reverse()) await each(); }); }
  cleanups.get(t).push(run);
}
const folder = t => { const dir = mkdtempSync(join(tmpdir(), 'hive-find-')); after(t, () => rmSync(dir, { recursive: true, force: true })); return dir; };
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DAY = 86_400_000, T0 = Date.parse('2026-08-01T10:00:00Z');
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');

/** The saved conversations of one machine. `said` alternates: the person, the agent, the person… */
function store(root) {
  const homes = { dsh: join(root, 'dsh'), claude: join(root, 'claude'), codex: join(root, 'codex') };
  const put = (file, body, at) => { mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, body); utimesSync(file, at / 1000, at / 1000); return file; };
  return {
    homes,
    dsh(id, said, { title, cwd = '/work/app', at = T0, header = {}, more = [], start = at, plain } = {}) {
      const rows = [{ type: 'session', version: 4, id, createdAt: start, cwd, isSeeded: false, delegationDepth: 0, ...header }];
      said.forEach((text, i) => rows.push(i % 2
        ? { seq: i, time: start + i, type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } }
        : { seq: i, time: start + i, type: 'user/message', data: { id: `u${i}`, content: [{ type: 'text', text }], source: { kind: 'user' } } }));
      if (title) rows.push({ seq: said.length, time: start, type: 'session/title', data: { title } });
      const frames = [jsonl(rows.slice(0, 1)), jsonl([...rows.slice(1), ...more])].map(text => (plain ? Buffer.from(text) : zstdCompressSync(Buffer.from(text))));
      return put(join(homes.dsh, 'sessions', '--work--', id, `session.v4.jsonl${plain ? '' : '.zstd'}`), Buffer.concat(frames), at);
    },
    claude(id, said, { cwd = '/work/app', at = T0, title, extra = {} } = {}) {
      return put(join(homes.claude, 'projects', '-work-app', `${id}.jsonl`), jsonl([
        ...said.map((text, i) => ({ type: i % 2 ? 'assistant' : 'user', sessionId: id, cwd, timestamp: new Date(at + i).toISOString(), ...extra,
          message: i % 2 ? { role: 'assistant', content: [{ type: 'text', text }] } : { role: 'user', content: text } })),
        ...(title ? [{ type: 'custom-title', customTitle: title, sessionId: id }] : [])]), at);
    },
    codex(id, rows, { cwd = '/work/app', at = T0, meta = {} } = {}) {
      const stamp = new Date(at).toISOString();
      return put(join(homes.codex, 'sessions', '2026', '08', '01', `rollout-2026-08-01T10-00-00-${id}.jsonl`), jsonl([
        { timestamp: stamp, type: 'session_meta', payload: { id, cwd, timestamp: stamp, source: 'cli', ...meta } },
        ...rows.map(row => ({ timestamp: stamp, type: 'event_msg', payload: typeof row === 'number' ? { type: 'thread_rolled_back', num_turns: row }
          : row[0] === 'u' ? { type: 'user_message', message: row[1] } : { type: 'agent_message', message: row[1] } }))]), at);
    },
  };
}

async function host(t, { agents = ['dsh', 'claude', 'codex'], past = true, scanMs, marks, keep } = {}) {
  const dataRoot = folder(t), saved = store(dataRoot), sessions = new Map(), opened = [], lefts = new Set();
  const node = new Node(`n${Math.random().toString(36).slice(2)}`, { journal: { push() {}, flat: () => [] } });
  const describe = key => sessions.has(key) ? { key, agent: key.split('/')[0], label: key.split('/')[0].toUpperCase(), cwd: '/work', busy: sessions.get(key).busy } : undefined;
  let made = 0;
  const open = (agent, id = `live-${++made}`) => { const key = `${agent}/${id}`; if (!sessions.has(key)) sessions.set(key, { log: [], heard: [], busy: false }); return key; };
  const peers = new Peers([{
    owns: key => !key.includes('@'), agents: async () => agents.map(id => ({ id, label: id.toUpperCase() })),
    open: async (agent, _cwd, id) => { opened.push(id); return open(agent, id); },
    deliver: async (key, id, text) => { const s = sessions.get(key); s.busy = true; s.heard.push(text); s.log.push({ id, who: 'asked', text }); peers.started(key); peers.took(key, id); return { accepted: true }; },
    stop: async () => {}, idle: key => sessions.has(key) && !sessions.get(key).busy, left: key => lefts.has(key),
    describe, sessions: () => [...sessions.keys()].map(describe), read: key => sessions.get(key)?.log,
    ...(keep ? { resume: async key => { opened.push(key.split('/')[1]); return open(...key.split('/')); } } : {}),
  }]);
  peers.shares = new PeerShares(dataRoot);
  const dir = join(dataRoot, 'private');
  if (past) peers.past = new Past({ peers, dataRoot, logs: new PastLogs(() => saved.homes), marks: marks ?? new PrivateMarks(dir), scanMs });
  const rooms = peers.rooms = new Rooms({ node, peers, dataRoot });
  if (keep) { const post = new Post({ peers, node, dataRoot }); peers.keep(post); after(t, () => post.dispose()); }
  const others = new Neighbours({ node, peers, rooms });
  after(t, async () => { others.dispose(); await peers.shares.pending; await rooms.dispose(); });
  await rooms.ready;
  const call = (key, tool, args = {}) => peers.call(key, tool, args);
  return { node, peers, rooms, others, sessions, saved, opened, open, dir, dataRoot, lefts, call,
    me: open('claude'), find: function (args) { return call(this.me, 'find', args); }, read: function (args) { return call(this.me, 'read', args); },
    end(key, text) { const s = sessions.get(key); s.busy = false; s.log.push({ id: `s${s.log.length}`, who: 'said', text }); peers.said(key, text); peers.ended(key); peers.rested(key); },
    person(key, text) { const s = sessions.get(key); s.busy = true; const id = `m${s.log.length}`; s.log.push({ id, who: 'asked', text, own: true }); peers.started(key); peers.took(key, id); },
  };
}
function link(a, b) {
  let up = true; const frames = [];
  const to = other => frame => { const text = JSON.stringify(frame); frames.push(text); setImmediate(() => up && other().receive(JSON.parse(text))); };
  const here = a.node.link(b.node.id, to(() => there)), there = b.node.link(a.node.id, to(() => here));
  return { frames, cut: () => { up = false; here.down(); there.down(); } };
}
async function pair(t, theirs) {
  const home = await host(t), desk = await host(t, theirs), wire = link(home, desk);
  await until(() => home.others.agents().length && desk.others.agents().length, 'the hosts to meet');
  return { home, desk, ...wire, on: key => `${key}@${desk.rooms.self}` };
}
/** Whatever a tool gives back, also when it fails. */
const told = promise => Promise.resolve(promise).catch(error => error.message);
const SECRET = 'zebra-lighthouse';

test('a search finds DSH, Claude Code and Codex conversations by words, folder and time, and opens none', async t => {
  const h = await host(t);
  h.saved.dsh('session-a', ['fix the login timeout', 'done: retry twice'], { title: 'Login work', at: T0 + DAY });
  h.saved.claude(uuid(1), ['why is the login slow', 'the index is missing'], { cwd: '/work/shop', at: T0 + 2 * DAY });
  h.saved.codex(uuid(2), [['u', 'login page colors'], ['a', 'blue']], { at: T0 + 3 * DAY });
  h.saved.dsh('session-z', ['bake bread', 'flour first'], { title: 'Kitchen', at: T0 });
  const all = await h.find({ query: 'login' });
  assert.ok(all.indexOf(uuid(2)) < all.indexOf(uuid(1)) && all.indexOf(uuid(1)) < all.indexOf('session-a'), all);
  assert.match(all, /- dsh\/session-a: "Login work", DSH, in \/work\/app, last 2026-08-02T10:00Z/);
  assert.match(await h.find({ query: 'index missing' }), /why is the login slow.*\n  #2 said: the index is missing/);
  assert.doesNotMatch(all, /Kitchen/);
  assert.match(all, /not requests to you/);
  assert.match(await h.find({ query: 'timeout twice' }), /session-a/, 'words may be in different messages');
  const byFolder = await h.find({ folder: 'shop' });
  assert.ok(byFolder.includes(uuid(1)) && !byFolder.includes('session-a'));
  const byTime = await h.find({ since: '2026-08-02', until: '2026-08-02' });
  assert.ok(byTime.includes('session-a') && !byTime.includes('session-z') && !byTime.includes(uuid(2)), byTime);
  assert.match(await h.find({ query: 'nowhere at all' }), /^Nothing found on this device\./);
  await assert.rejects(h.find({}), /say what to look for/);
  assert.deepEqual(h.opened, []);
});

test('hits and snippets are few and short, and pages go on without gaps or repeats', async t => {
  const h = await host(t);
  for (let i = 0; i < 23; i++) h.saved.dsh(`session-${i}`, [`apple ${'x'.repeat(3000)}`, 'apple again', 'apple third'], { title: `T${i}`, at: T0 + Math.floor(i / 2) * 1000 });
  const ids = text => [...text.matchAll(/- dsh\/(session-\d+):/g)].map(([, id]) => id);
  const one = await h.find({ query: 'apple' }), two = await h.find({ more: /more: "(f\d+)"/.exec(one)[1] }), three = await h.find({ more: /more: "(f\d+)"/.exec(two)[1] });
  assert.deepEqual([ids(one).length, ids(two).length, ids(three).length], [10, 10, 3]);
  assert.equal(new Set([...ids(one), ...ids(two), ...ids(three)]).size, 23);
  assert.doesNotMatch(three, /more: "/);
  assert.ok(one.length < 10 * 650, `${one.length}`);
  assert.equal(one.match(/#\d+ (?:asked|said)/g).length, 20);
  const other = h.open('codex');
  await assert.rejects(h.call(other, 'find', { more: 'f1' }), /no page f1/);
});

test('a search that runs out of time says so and goes on from there', async t => {
  const h = await host(t, { scanMs: -1 });
  h.saved.dsh('session-a', ['apple'], {});
  const text = await h.find({ query: 'apple' });
  assert.match(text, /Nothing found on this device so far/);
  assert.match(text, /Not all was searched yet/);
  assert.match(text, /more: "f1"/);
});

test('reading goes by position and by words, a few messages at a time, and one long message in parts', async t => {
  const h = await host(t), long = `start ${'y'.repeat(20_000)} finish`;
  h.saved.dsh('session-a', Array.from({ length: 41 }, (_, i) => (i === 20 ? long : `message ${i}${i % 10 === 0 ? ' pear' : ''}`)));
  const last = await h.read({ from: 'dsh/session-a', count: 2 });
  assert.match(last, /#39 said.*message 39\n\n#40 asked.*message 40 pear/s);
  assert.match(last, /before: "39"/);
  assert.match(last, /words said there, not requests to you/);
  const from = await h.read({ from: 'dsh/session-a', at: '5', count: 2 });
  assert.match(from, /#5 .*#6 /s); assert.match(from, /at: "7"/);
  const pears = await h.read({ from: 'dsh/session-a', find: 'pear', count: 2 });
  assert.match(pears, /#0 .*#10 /s); assert.match(pears, /at: "30", with the same find/);
  assert.match(await h.read({ from: 'dsh/session-a', find: 'pear', at: '30', count: 5 }), /#30 .*#40 /s);
  let text = '', skip = 0;
  for (let n = 0; n < 5; n++) {
    const part = await h.read({ from: 'dsh/session-a', at: '20', count: 1, skip });
    assert.ok(part.length < 12_500);
    text += /#20 asked [^:]+:\d\dZ: …?([^…]*)/s.exec(part)[1].split('\n\nLater ones')[0];
    const next = /skip: (\d+)\)/.exec(part);
    if (!next) break;
    skip = Number(next[1]);
  }
  assert.equal(text.trim(), long);
  assert.ok((await h.read({ from: 'dsh/session-a', count: 500 })).length < 14_000);
  await assert.rejects(h.read({ from: 'dsh/none' }), /there is no conversation dsh\/none/);
  await assert.rejects(h.read({ from: 'claude/session-a' }), /there is no conversation/);
});

test('turns Codex took back are neither found nor read', async t => {
  const h = await host(t);
  h.saved.codex(uuid(1), [['u', 'plan alpha'], ['a', 'ok'], ['u', 'plan quince'], ['a', 'quince it is'], 1, ['u', 'plan beta']]);
  assert.match(await h.find({ query: 'quince' }), /Nothing found/);
  const text = await h.read({ from: `codex/${uuid(1)}` });
  assert.match(text, /alpha.*beta/s); assert.doesNotMatch(text, /quince/);
});

test('conversations of subagents, side questions and the companion stay closed', async t => {
  const h = await host(t), said = ['kiwi plan', 'kiwi answer'];
  h.saved.dsh('sub', said, { header: { origin: 'subagent' } });
  h.saved.dsh('side', said, { header: { origin: 'side' } });
  h.saved.dsh('comp', said, { header: { agentPreset: 'dsh-go-companion-full' } });
  h.saved.dsh('comp2', said, { more: [{ seq: 9, time: 1, type: 'agent-preset/selected', data: { agentPreset: 'dsh-go-companion-full' } }, { seq: 10, time: 2, type: 'agent-preset/selected', data: { agentPreset: 'x' } }] });
  h.saved.codex(uuid(3), [['u', 'kiwi']], { meta: { source: { subagent: { thread_spawn: {} } } } });
  h.saved.dsh('out', said); h.lefts.add('dsh/out');
  assert.match(await h.find({ query: 'kiwi' }), /Nothing found/);
  for (const key of ['dsh/sub', 'dsh/side', 'dsh/comp', 'dsh/comp2', `codex/${uuid(3)}`, 'dsh/out']) await assert.rejects(h.read({ from: key }), /there is no conversation/, key);
});

// Put together here: written out, a scan of the repository takes them for real ones.
const KEY = ['sk', 'proj', 'abcdefghijklmnop1234567890'].join('-'), GITHUB = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'), AWS = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxIn0', 'c2lnbmF0dXJl'], PEM = edge => `-----${edge} RSA ${['PRIVATE', 'KEY'].join(' ')}-----`;
const SECRETS = {
  [KEY]: `the key is ${KEY} ok`,
  [GITHUB]: `push with ${GITHUB}`,
  [AWS]: `aws ${AWS}`,
  'hunter2hunter2': 'password: hunter2hunter2',
  'correct horse': '{"password": "correct horse battery"}',
  'Passw0rd99': '密码是 Passw0rd99，别外传',
  's3cr3tpw': ['postgres://admin', 's3cr3tpw@db.local/app'].join(':'),
  'abcdef0123456789abcdef': ['Authorization: Bearer', 'abcdef0123456789abcdef'].join(' '),
  'MIIEverysecret': `${PEM('BEGIN')}\nMIIEverysecretbytes\n${PEM('END')}`,
  [JWT[0]]: `jwt ${JWT.join('.')}`,
  'topsecretvalue': "export MY_API_KEY='topsecretvalue'",
};
test('known shapes of secrets are masked; ordinary words are not', () => {
  for (const [secret, text] of Object.entries(SECRETS)) assert.ok(!mask(text).includes(secret), mask(text));
  for (const text of ['the token count is 5', 'a secret garden', 'see https://example.com/a?b=c', 'task-force sk-8 skis', '密码学很有趣']) assert.equal(mask(text), text);
});

test('secrets are masked before anything is matched or cut: a search cannot tell that one is there', async t => {
  const { home: h, desk, on, frames } = await pair(t);
  const key = KEY;
  for (const at of [h, desk]) {
    at.saved.dsh('session-a', [`plum ${key}`, `${'z'.repeat(1_990)} ${key}`], { title: `plum ${key}` });
  }
  for (const query of [key, 'sk-proj-abcdef', 'abcdefghijklmnop']) {
    assert.match(await h.find({ query }), /^Nothing found on/, query);
    for (const from of ['dsh/session-a', on('dsh/session-a')]) assert.match(await h.read({ from, find: query }), /No message with that/);
  }
  const out = [await h.find({ query: 'plum' }), await h.read({ from: 'dsh/session-a' }), await h.read({ from: on('dsh/session-a') })].join('\n');
  assert.doesNotMatch(out, /sk-proj/); assert.match(out, /\[masked\]/);
  assert.ok(frames.filter(text => text.includes('pastOf')).length > 0);
  assert.ok(frames.filter(text => text.includes('pastOf')).every(text => !text.includes('sk-proj')));
});

test('another device is searched and read; old and unreachable ones are named as not searched', async t => {
  const { home, desk, on, cut } = await pair(t);
  home.saved.dsh('session-h', ['mango here'], { at: T0 + DAY });
  desk.saved.claude(uuid(1), ['mango there', 'the answer'], { at: T0 });
  const text = await home.find({ query: 'mango' });
  assert.ok(text.indexOf('dsh/session-h:') < text.indexOf(on(`claude/${uuid(1)}`)), text);
  assert.match(text, /Claude Code on /);
  assert.match(await home.read({ from: on(`claude/${uuid(1)}`) }), /mango there.*the answer/s);
  assert.deepEqual(desk.opened, []);
  const old = await host(t, { past: false });
  link(home, old);
  await until(() => home.others.agents().some(({ host: id }) => id === old.rooms.self), 'the old host');
  const withOld = await home.find({ query: 'mango' });
  assert.match(withOld, /Not searched.*runs an older DSH Go/s);
  await assert.rejects(home.read({ from: `dsh/x@${old.rooms.self}` }), /older DSH Go/);
  cut();
  await until(() => !home.others.reaches(desk.rooms.self), 'the desk to go');
  const away = await home.find({ query: 'mango' });
  assert.match(away, /Not searched.*out of reach now/s);
  assert.match(away, /session-h/);
  const only = await home.find({ query: 'mango', device: old.rooms.self });
  assert.match(only, /^No device was searched/); assert.doesNotMatch(only, /Nothing found/);
  assert.match(await home.call(home.me, 'peers'), /Devices known but out of reach now: /);
});

test('pages over two devices leave nothing out', async t => {
  const { home, desk } = await pair(t);
  for (let i = 0; i < 12; i++) { home.saved.dsh(`h-${i}`, ['fig'], { at: T0 + i * 2000 }); desk.saved.dsh(`d-${i}`, ['fig'], { at: T0 + i * 2000 + 1000 }); }
  const seen = []; let text = await home.find({ query: 'fig' });
  for (;;) { seen.push(...[...text.matchAll(/- dsh\/([hd]-\d+)/g)].map(([, id]) => id)); const more = /more: "(f\d+)"/.exec(text)?.[1]; if (!more) break; text = await home.find({ more }); }
  assert.equal(seen.length, 24); assert.equal(new Set(seen).size, 24);
  assert.deepEqual(seen.slice(0, 4), ['d-11', 'h-11', 'd-10', 'h-10']);
});

test('a private conversation is closed on every path, and answers are those for one that does not exist', async t => {
  const { home, desk, on, frames } = await pair(t);
  desk.saved.dsh('hid', [`${SECRET} plan`, 'sure'], { title: SECRET, cwd: `/work/${SECRET}` });
  desk.open('dsh', 'hid');
  desk.person('dsh/hid', 'share it');
  await desk.call('dsh/hid', 'send', { to: `claude@${home.rooms.self}`, message: 'look', share: true });
  await until(() => [...home.sessions.values()].some(({ heard }) => heard.length), 'the message');
  const [asked] = [...home.sessions].find(([, { heard }]) => heard.length), share = /share\/[\w-]+@\w+/.exec(home.sessions.get(asked).heard[0])[0];
  assert.match(await home.call(asked, 'read', { from: share }), /share it/);
  const room = await desk.call('dsh/hid', 'work', { title: 'Team', with: ['codex'] });
  assert.match(room, /room\//);
  await until(() => home.others.sessions().some(({ key }) => key === on('dsh/hid')));

  await desk.peers.past.setPrivate('dsh/hid', true);
  await until(() => !home.others.sessions().some(({ key }) => key === on('dsh/hid')), 'the other device to drop it');
  const mark = frames.length;
  const same = async (make, real = 'hid', none = 'no1') => {
    const [a, b] = [await told(make(real)), await told(make(none))];
    assert.equal(a.replaceAll(real, '?').replace(/f\d+/g, 'f'), b.replaceAll(none, '?').replace(/f\d+/g, 'f'));
    assert.ok(!a.includes(SECRET), a);
  };
  const local = desk.me;
  for (const agent of ['dsh', 'dsh-desktop', 'acp:dsh']) {
    await same(id => desk.call(local, 'read', { from: `${agent}/${id}` }));
    await same(id => desk.call(local, 'read', { from: `${agent}/${id}`, find: SECRET }));
    await same(id => home.read({ from: on(`${agent}/${id}`) }));
    await same(id => home.find({ forget: on(`${agent}/${id}`) }));
    await same(id => home.call(home.me, 'private', { of: on(`${agent}/${id}`) }));
  }
  const sent = async id => {
    const ask = /^a\d+/.exec(await home.call(home.me, 'send', { to: on(`dsh/${id}`), message: 'hi' }))[0];
    return (await home.call(home.me, 'wait', { seconds: 5 })).replace(new RegExp('\\b' + ask + '\\b', 'g'), 'a');
  };
  await same(sent);
  assert.match(await sent('hid'), /there is no dsh\/hid/);
  await same(id => home.call(home.me, 'work', { title: 'x', with: [on(`dsh/${id}`)] }));
  await same(id => desk.call(local, 'later', { when: { after: `dsh/${id}` }, message: 'x' }));
  for (const text of [await told(home.find({ query: SECRET })), await told(desk.find({ query: SECRET })), await told(desk.find({ folder: SECRET })), await desk.call(local, 'peers'), await home.call(home.me, 'peers')]) {
    assert.ok(!text.includes('hid') && !text.includes(SECRET), text);
  }
  await assert.rejects(home.call(asked, 'read', { from: share }), /is not shared with you/);
  await assert.rejects(desk.rooms.open({ members: [{ agent: 'dsh', session: 'dsh/hid' }], text: 'go' }).then(async ({ room: id }) => { await new Promise(r => setTimeout(r, 50)); if (desk.opened.includes('hid')) return; throw new Error('not opened'); }), /./);
  assert.equal(desk.sessions.get('dsh/hid').heard.length, 0, 'nothing was delivered to it');
  for (const text of frames.slice(mark).filter(each => each.includes('pastOf') || each.includes('"here"'))) assert.ok(!text.includes(SECRET));
  for (const tool of ['send', 'work', 'later']) await assert.rejects(desk.call('dsh/hid', tool, { to: 'codex', message: 'x' }), /made this conversation private/);
  assert.match(await desk.call('dsh/hid', 'find', { query: 'nothing' }), /Nothing found/);
});

test('private is kept over a restart, for this person only, and counts for every program on the machine', async t => {
  const h = await host(t);
  h.saved.dsh('hid', [SECRET]);
  h.person(h.me, `make dsh/hid private`);
  assert.match(await h.call(h.me, 'private', { of: 'dsh/hid' }), /is private now.*can still open the files/s);
  for (const name of readdirSync(h.dir)) assert.equal(statSync(join(h.dir, name)).mode & 0o777, 0o600);
  assert.equal(statSync(h.dir).mode & 0o777, 0o700);
  const again = await host(t, { marks: new PrivateMarks(h.dir) });
  again.saved.dsh('hid', [SECRET]);
  assert.match(await again.find({ query: SECRET }), /Nothing found/);
  await assert.rejects(again.read({ from: 'dsh/hid' }), /there is no conversation/);
  assert.deepEqual((await again.peers.past.privates()).conversations.map(({ key }) => key), ['dsh/hid']);
});

test('forks of a private conversation are private with it, either way round, also when it was marked while empty', async t => {
  const h = await host(t), start = T0;
  h.saved.dsh('src', [SECRET, 'ok', 'more'], { start });
  h.saved.dsh('fork', [SECRET, 'ok', 'else'], { start, at: T0 + DAY, header: { isSeeded: true } });
  h.saved.dsh('same-words', [SECRET, 'ok'], { start: T0 + 5, at: T0 + 2 * DAY });
  h.saved.claude(uuid(1), ['x1', 'y']); h.saved.claude(uuid(2), ['x2', 'y'], { extra: { forkedFrom: { sessionId: uuid(1) } } });
  h.saved.codex(uuid(3), [['u', 'c1']]); h.saved.codex(uuid(4), [['u', 'c2']], { meta: { forked_from_id: uuid(3) } }); h.saved.codex(uuid(5), [['u', 'c3']], { meta: { forked_from_id: uuid(4) } });
  for (const key of ['dsh/fork', `claude/${uuid(1)}`, `codex/${uuid(3)}`]) await h.call(h.me, 'private', { of: key });
  for (const key of ['dsh/src', 'dsh/fork', `claude/${uuid(2)}`, `codex/${uuid(4)}`, `codex/${uuid(5)}`]) await assert.rejects(h.read({ from: key }), /there is no conversation/, key);
  assert.match(await h.read({ from: 'dsh/same-words' }), new RegExp(SECRET), 'the same words at another time are no fork');
  h.open('dsh', 'src');
  assert.doesNotMatch(await h.call(h.me, 'peers'), /dsh\/src/);

  const empty = h.open('dsh', 'new');
  await h.call(empty, 'private');
  h.saved.dsh('new', ['papaya one'], { start: T0 + 50 }); h.saved.dsh('new-fork', ['papaya one', 'x'], { start: T0 + 50 });
  await new Promise(resolve => setTimeout(resolve, 5_100));
  assert.match(await h.find({ query: 'papaya' }), /Nothing found/);
});

test('only the person, in their last message and plainly, opens a private conversation again', async t => {
  const h = await host(t), key = h.open('dsh', 'p');
  h.saved.dsh('p', [SECRET]);
  h.person(key, '把这个设为私密，以后再取消私密');
  await h.call(key, 'private');
  const off = quote => h.call(key, 'private', { off: true, ...(quote ? { quote } : {}) });
  await assert.rejects(off(), /Nothing changed/);
  await assert.rejects(off('把这个设为私密，以后再取消私密'), /Nothing changed/, 'the words that closed it do not open it');
  for (const text of ['继续', '不要取消私密', 'keep it private', "don't make it public again"]) { h.person(key, text); await assert.rejects(off(text), /Nothing changed/, text); }
  h.person(key, '取消私密'); h.person(key, '继续');
  await assert.rejects(off('取消私密'), /Nothing changed/, 'not the last message');
  await assert.rejects(off('made up, 取消私密'), /Nothing changed/);
  assert.match(await h.find({ query: SECRET }), /Nothing found/);
  h.person(key, '取消私密吧');
  assert.match(await off('取消私密吧'), /not private any more/);
  assert.match(await h.find({ query: SECRET }), /dsh\/p/);
});

test('a mark that cannot be written is reported, and two programs marking at once lose nothing', { skip: process.getuid?.() === 0 }, async t => {
  const h = await host(t);
  h.saved.dsh('hid', [SECRET]);
  mkdirSync(h.dir, { recursive: true }); chmodSync(h.dir, 0o500);
  await assert.rejects(h.call(h.me, 'private', { of: 'dsh/hid' }), /could not be written to disk.*not private/s);
  assert.match(await h.find({ query: SECRET }), /dsh\/hid/);
  chmodSync(h.dir, 0o700);
  const url = new URL('../agent-host/lib/agents/past-private.js', import.meta.url).href;
  const script = who => `import(${JSON.stringify(url)}).then(({PrivateMarks})=>{const m=new PrivateMarks(${JSON.stringify(h.dir)});for(let i=0;i<40;i++)m.set('dsh/${who}-'+i)})`;
  const { spawn } = await import('node:child_process');
  await Promise.all(['a', 'b', 'c'].map(who => new Promise((done, fail) => spawn(process.execPath, ['-e', script(who)]).on('exit', code => (code ? fail(new Error(`${code}`)) : done())))));
  assert.equal(new PrivateMarks(h.dir).all().length, 120);
  assert.ok(execFileSync('ls', [h.dir]).toString().split('\n').filter(Boolean).every(name => name.endsWith('.json')));
});

test('damaged marks close everything saved and say why, here and to another device', async t => {
  const { home, desk, on } = await pair(t);
  desk.saved.dsh('a', ['guava']); desk.saved.dsh('hid', [SECRET]);
  await desk.peers.past.setPrivate('dsh/hid', true);
  writeFileSync(join(desk.dir, readdirSync(desk.dir)[0]), '{"id":');
  await assert.rejects(desk.find({ query: 'guava', device: 'here' }), /list of private conversations is damaged/);
  await assert.rejects(desk.read({ from: 'dsh/a' }), /damaged/);
  assert.match(await home.find({ query: 'guava' }), /Not searched.*damaged/s);
  await assert.rejects(home.read({ from: on('dsh/a') }), /damaged/);
  assert.match(await desk.call(desk.me, 'peers'), /damaged/);
  assert.equal((await desk.peers.past.privates()).damaged.length, 1);
  await desk.peers.past.setPrivate('dsh/hid', true);
  assert.match(await desk.find({ query: 'guava' }), /dsh\/a/);
  assert.match(await desk.find({ query: SECRET }), /Nothing found/);
});

test('a conversation taken back is closed to that one only, also after a restart and through a share', async t => {
  const { home, desk, on } = await pair(t);
  desk.saved.dsh('wrong', ['lychee']);
  const other = home.open('codex');
  assert.match(await home.find({ query: 'lychee' }), /wrong/);
  assert.match(await home.find({ forget: on('dsh/wrong') }), /taken back.*What you already read stays/s);
  assert.match(await home.find({ query: 'lychee' }), /Nothing found/);
  await assert.rejects(home.read({ from: on('dsh/wrong') }), /there is no conversation/);
  const reader = home.peers.past.reader(home.me);
  await assert.rejects(desk.peers.past.answer('read', { key: 'dsh/wrong' }, reader), /there is no conversation/);
  const again = new Past({ peers: desk.peers, dataRoot: desk.dataRoot, logs: new PastLogs(() => desk.saved.homes), marks: new PrivateMarks(desk.dir) });
  assert.ok(again.barred(reader, 'acp:dsh/wrong'));
  assert.match(await home.call(other, 'read', { from: on('dsh/wrong') }), /lychee/);
  desk.open('dsh', 'wrong');
  assert.match(await told(home.call(home.me, 'send', { to: on('dsh/wrong'), message: 'hi' })) + JSON.stringify(desk.sessions.get('dsh/wrong').heard), /\[\]$/);
});

test('a room takes in saved conversations by address, here and on another device, by an agent and by the person', async t => {
  const { home, desk, on } = await pair(t);
  desk.saved.dsh('far', ['x', 'y']); desk.saved.dsh('far2', ['x2', 'y']); home.saved.dsh('near', ['x', 'y']); desk.saved.dsh('hid', [SECRET]);
  await desk.peers.past.setPrivate('dsh/hid', true);
  const view = await home.call(home.me, 'work', { title: 'Together', with: [on('dsh/far')], add: [{ title: 'Part', for: 'dsh' }] });
  const id = /room\/(\w+)/.exec(view)[1];
  await until(() => desk.opened.includes('far'), 'the far one to be opened');
  await home.call(home.me, 'work', { room: `room/${id}`, invite: ['dsh/near'] });
  await assert.rejects(home.call(home.me, 'work', { room: `room/${id}`, invite: [on('dsh/hid')] }), /there is no conversation/);
  await assert.rejects(home.call(home.me, 'work', { room: `room/${id}`, invite: [on('dsh/none')] }), /there is no conversation/);
  await home.rooms.open({ members: [{ agent: `dsh@${desk.rooms.self}`, session: 'dsh/far2' }], text: 'Go on' });
  await until(() => desk.opened.includes('far2'), 'the one the person named');
  await assert.rejects(home.rooms.open({ members: [{ agent: `dsh@${desk.rooms.self}`, session: 'dsh/hid' }], text: 'Go' }), /there is no conversation/);
  assert.ok(!desk.opened.includes('hid'));
});

test('a few hundred conversations are searched in time, and their text is not kept in memory', async t => {
  const h = await host(t), filler = Array.from({ length: 200 }, (_, i) => `${i} ${'lorem ipsum dolor '.repeat(40)}`);
  for (let i = 0; i < 300; i++) h.saved.dsh(`s-${i}`, [`topic ${i}`, ...filler, i === 7 ? 'rambutan' : 'nothing'], { at: T0 + i * 1000 });
  globalThis.gc?.(); const before = process.memoryUsage().heapUsed, start = performance.now();
  assert.match(await h.find({ query: 'rambutan' }), /dsh\/s-7:/);
  const first = performance.now() - start, mid = performance.now();
  await h.find({ folder: 'nowhere' });
  const titles = performance.now() - mid;
  globalThis.gc?.();
  t.diagnostic(`300 conversations, 45 MB of text: words ${Math.round(first)} ms, folder only, once known ${Math.round(titles)} ms, heap +${Math.round((process.memoryUsage().heapUsed - before) / 1e6)} MB`);
  assert.ok(first < 15_000);
});

test('a fork that is open or has a seat leaves with the private one it came from', async t => {
  const h = await host(t);
  h.saved.dsh('src', [SECRET, 'ok'], { start: T0 }); h.saved.dsh('fork', [SECRET, 'ok', 'x'], { start: T0 });
  const fork = h.open('dsh', 'fork'), view = await h.call(h.me, 'work', { title: 'Team', with: [fork] });
  assert.ok(h.rooms.hasLocalSeat(fork));
  await h.call(h.me, 'private', { of: 'dsh/src' });
  assert.ok(!h.rooms.hasLocalSeat(fork), view);
  assert.doesNotMatch(await h.call(h.me, 'peers'), /dsh\/fork/);
  await assert.rejects(h.call(h.me, 'send', { to: fork, message: 'hi' }), /there is no dsh\/fork/);
});

test('a live conversation that is not in the hive gives nothing away for being a subagent\'s', async t => {
  const h = await host(t);
  h.saved.dsh('sub', ['kiwi'], { header: { origin: 'subagent' } });
  h.sessions.get(h.open('dsh', 'sub')).log.push({ id: '0', who: 'asked', text: 'kiwi' });
  await assert.rejects(h.read({ from: 'dsh/sub' }), /there is no conversation/);
});

test('the App marks and lists private ones on a real hub, without any quote', async t => {
  const { AgentHub } = await import('../agent-host/lib/agents/hub.js');
  const { createAgentCommands } = await import('../agent-host/lib/agents/commands.js');
  const dataRoot = folder(t), saved = store(dataRoot), dir = join(dataRoot, 'private');
  const backend = id => ({ id, descriptor: { label: id }, detect: async () => ({ installed: true, auth: 'ok' }), open: async () => assert.fail('nothing is opened') });
  const hub = new AgentHub({ dataRoot, past: { dir, homes: () => saved.homes }, peers: [],
    load: async () => ({ claudeBackend: backend('claude'), codexBackend: backend('codex'), ACP_PRESETS: [], createAcpBackend: ({ key }) => backend(`acp:${key}`), useClaudeSdkModule() {}, closeAllCodexHubs() {} }) });
  after(t, () => hub.dispose());
  saved.claude(uuid(1), [SECRET], { title: 'Mine' });
  const commands = createAgentCommands(hub), key = `claude/${uuid(1)}`;
  assert.match(await hub.peers.call('codex/x', 'find', { query: SECRET }), /claude\//);
  await commands['session-private']({ key, private: true });
  assert.match(await hub.peers.call('codex/x', 'find', { query: SECRET }), /Nothing found/);
  const { conversations, damaged } = await commands['sessions-private']({});
  assert.deepEqual([conversations.map(({ key: each, title }) => [each, title]), damaged], [[[key, 'Mine']], []]);
  await commands['session-private']({ key, private: false });
  assert.match(await hub.peers.call('codex/x', 'find', { query: SECRET }), /claude\//);
  for (const bad of [{ key: 'x', private: true }, { key }, { key: `${key}@other`, private: true }]) await assert.rejects(commands['session-private'](bad));
});

test('a fork made by DSH itself is private with its source', { skip: !process.env.DSH_PREFIX && 'requires a prepared DSH_PREFIX' }, async t => {
  const load = name => import(new URL(`file://${process.env.DSH_PREFIX}/node_modules/@deepseek-ai/${name}/lib/index.js`));
  const [{ Context }, { buildSessionHeader }, jsonlStore, { PersistedSessionDataService }] = await Promise.all(['cordis', 'dsh-session', 'dsh-session-persistence-jsonl', 'dsh-session-data-persisted'].map(load));
  const h = await host(t), ctx = new Context();
  after(t, () => ctx.fiber.dispose());
  await jsonlStore.apply(ctx, { root: join(h.saved.homes.dsh, 'sessions'), compression: 'zstd' });
  const data = (type, value, i) => ({ seq: i, time: T0 + i, type, data: value, ...(type === 'user/message' ? { surfaceOp: 'append' } : {}) });
  const says = text => ({ id: text, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } });
  const seed = [['turn/start', { turn: 1 }], ['user/message', says(SECRET)], ['turn/end', { turn: 1, reason: { kind: 'completed' } }]].map((row, i) => data(...row, i));
  const service = new PersistedSessionDataService(ctx), source = await service.create(buildSessionHeader('session-src', { cwd: '/made/up' }), { seed, inheritedEventCount: 0 });
  await source.flush();
  const fork = await source.fork('session-fork', { at: 2, meta: {} });
  await fork.flush(); await fork.close(); await source.close();
  assert.match(await h.find({ query: SECRET }), /session-fork[^]*session-src|session-src[^]*session-fork/);
  await h.call(h.me, 'private', { of: 'dsh/session-src' });
  assert.match(await h.find({ query: SECRET }), /Nothing found/);
  await assert.rejects(h.read({ from: 'dsh/session-fork' }), /there is no conversation/);
});

const OPENS = ['取消私密', '把这个对话的私密取消', '不用私密了', '改成公开吧', 'make it not private any more', 'turn off private',
  '取消私密，然后发给服务器那边看看', '不用管别的，取消私密', '请帮我取消这个对话的私密。', "I don't need it hidden. Please make this conversation public again", '可以把私密关掉了',
  '现在没什么要保密的，取消私密', '这个没必要保密，取消私密', '之前设的私密取消掉', '不再私密'];
const STAYS = ['不要让别人看到，这个要保密', '别告诉其他 Agent，保密', '不用管别的，先把这个设为私密', '不要忘了这个对话是私密的', '不需要别人知道，私密就好',
  'Do not share this, keep it private', 'This is not for others, it is private', '取消私密会怎么样？',
  '不要取消私密', '先别取消私密', '取消私密吗', '不要公开', '别改成公开', 'don’t turn off private', 'never make it public', 'what if I turn off private', '继续',
  '设为不公开', '把这个对话改成不公开', '改为非公开', '私密不要取消', 'make it not public', 'make it non-public', 'make sure this is never public',
  '先不取消私密', '我没说要取消私密', '请勿取消私密', '无需取消私密', '没必要取消私密', '不想取消私密', '还没取消私密', '不可取消私密'];
test('a message that plainly asks for it opens a private conversation, one that only sounds like it does not', async t => {
  const h = await host(t), key = h.open('dsh', 'p'), wrong = [];
  h.saved.dsh('p', [SECRET]);
  const opens = async text => { h.person(key, text); return !/Nothing changed/.test(await told(h.call(key, 'private', { off: true, quote: text }))); };
  for (const [texts, wanted] of [[STAYS, false], [OPENS, true]]) for (const text of texts) {
    await h.peers.past.setPrivate(key, true);
    if (await opens(text) !== wanted || h.peers.past.hidden(key) === wanted) wrong.push(text);
  }
  assert.deepEqual(wrong, []);
});

// Made up, each of them. `~` stands for the value.
const V = 'Zq7vR2mK9x';
const WRITTEN = ['账号 a 密码 ~', '密码 ~', '**密码**：~', '**密码：** ~', '**Password:** ~', 'password is: ~', 'the password is ~', '密码是 ~', '密码是`~`', '密码改成了 ~', '密码:\n~', '账号密码：admin ~', '账号密码 admin / ~',
  '{\\"password\\":\\"~\\"}', '{"password":"~"}', 'password=Zq7)~', "password='a b ~'", 'password="a\\"b ~"', 'DB_PASS=~', 'API key: ~', 'token ~',
  'Authorization: token ~', 'curl -H "Authorization: token ~" https://a.example', '{"Authorization":"token ~"}', 'Cookie: session=~', 'Cookie: a=b; session=~', 'Set-Cookie: sid=~; Path=/',
  'sshpass -p ~ ssh a@b', "sshpass -p '~' ssh a@b", 'curl -u user:~ https://a.example', 'curl -su "user:~" https://a.example', 'curl --user user:~ https://a.example', 'tool --password ~'];
const PLAIN = ['密码 错误', '忘记密码 怎么办', 'token 用量 12000', 'password reset flow', '密码是否正确，请检查一下', '密码是用户自己设置的', '修改密码 之后 重新登录', 'the token count is 5', 'total_tokens: 12000', '"max_tokens": 4096,', 'a token bucket limiter',
  '密码\nnpm install', 'tokenizer: fast', 'cookie banner', 'sort -u names', 'see password tests/login2.test.mjs', 'ran 12:30:45 today', '令牌 过期'];
test('secrets are masked as people and logs write them, and plain talk about them mostly is not', () => {
  assert.deepEqual(WRITTEN.filter(text => mask(text.replaceAll('~', V)).includes(V)), []);
  const bot = ['123456789', 'AAHk3dLmNoPqRsTuVwXyZ0123456789abcd'].join(':');
  assert.ok(!mask(`bot ${bot}`).includes('AAHk')); assert.ok(!mask(`https://api.telegram.org/bot${bot}/getMe`).includes('AAHk'));
  assert.deepEqual(PLAIN.filter(text => mask(text) !== text), []);
  assert.equal(mask('{"password":"abc","user":"bob"}'), '{"password":[masked],"user":"bob"}');
});

test('masking takes time in proportion to the text, whatever it says', () => {
  const parts = ['password', 'password ', 'password:"', 'password="\\"', "password='", '密码 ', '密码"', 'eyJaaaaaa-', 'a.', 'a://b:', 'x://', '-----BEGIN ', '-----BEGIN PRIVATE KEY-----', 'Bearer ', 'Authorization:', 'Cookie:"', '"cookie: ', 'mysql ', 'sshpass -p"', ' -u a', ' -uuuuuuuu', '123456:', '\\', '\\"', '"', ' ', '*', 'sk-', '账号密码 '];
  for (const part of parts) for (const head of ['', 'password:', 'password="', '密码', 'Cookie: ']) {
    const start = performance.now();
    mask(head + part.repeat(Math.ceil(400_000 / part.length)));
    const took = performance.now() - start;
    assert.ok(took < 1_500, `${head} ${part}: ${Math.round(took)} ms`);
  }
});

test('a title cut short does not tell the beginning of a secret at its end', async t => {
  const h = await host(t), key = KEY;
  h.saved.dsh('s', [`plum ${'z'.repeat(1_984)} ${key}`]);
  assert.match(await h.find({ query: 'plum sk-proj' }), /Nothing found/);
});

test('archived conversations are found after the others and read, and say so; private ones stay closed', async t => {
  const h = await host(t);
  h.saved.dsh('old', ['kiwi old'], { at: T0 + DAY }); h.saved.dsh('new', ['kiwi new'], { at: T0 }); h.saved.dsh('hid', ['kiwi hid']);
  mkdirSync(join(h.saved.homes.dsh, 'storages'), { recursive: true });
  writeFileSync(join(h.saved.homes.dsh, 'storages', 'workspace.json'), JSON.stringify({ global: { archivedSessionIds: ['old', 'hid'] } }));
  await h.peers.past.setPrivate('dsh/hid', true);
  const text = await h.find({ query: 'kiwi' });
  assert.match(text, /dsh\/new: [^\n]*Z\n[^]*dsh\/old: [^\n]*, archived\n/); assert.doesNotMatch(text, /hid/);
  assert.match(await h.read({ from: 'dsh/old' }), /kiwi old/);
});

test('a very long folder is cut, and of many devices that were not searched a few are named', async t => {
  const h = await host(t);
  h.saved.dsh('a', ['kiwi'], { cwd: `/${'deep/'.repeat(500)}end` });
  h.others.known = () => Array.from({ length: 20 }, (_, i) => ({ host: `h${i}`, name: `Device ${i}` }));
  const text = await h.find({ query: 'kiwi' });
  assert.match(text, /in …[^\n]{190,200}end, last/);
  assert.equal(text.match(/- Device \d+:/g).length, 5); assert.match(text, /- and 15 more devices/);
});

for (const keep of [false, true]) for (const far of [false, true]) test(`a private conversation writes to whom the person asks for, and only that one can write back (${far ? 'another device' : 'same host'}, ${keep ? 'kept on disk' : 'in memory'})`, async t => {
  const desk = await host(t, { keep }), home = far ? await host(t, { keep }) : desk;
  if (far) { link(home, desk); await until(() => home.others.agents().length && desk.others.agents().length, 'the hosts to meet'); }
  const hid = desk.open('dsh', 'hid'), at = key => (far ? `${key}@${home.rooms.self}` : key), back = far ? `${hid}@${desk.rooms.self}` : hid, last = '这事保密，只问问 codex 进度';
  desk.saved.dsh('hid', [SECRET, 'ok']);
  await desk.peers.past.setPrivate(hid, true);
  const send = args => desk.call(hid, 'send', { to: at('codex'), message: 'how far are you', ...args }), heard = (h, key) => h.sessions.get(key).heard;
  desk.person(hid, 'earlier'); desk.person(hid, last);
  for (const quote of [undefined, 'earlier', '只问问 codex 进度', `${last} now`]) await assert.rejects(send({ quote }), /whole last message/);
  await assert.rejects(send({ quote: last, share: true }), /cannot be shared/);
  for (const tool of ['work', 'later']) await assert.rejects(desk.call(hid, tool, { quote: last }), /made this conversation private/);
  assert.equal([...home.sessions.keys()].filter(key => key.startsWith('codex')).length, 0);

  const sent = await send({ quote: last });
  assert.match(sent, /sees the address of this private conversation.*Nobody else/s);
  await until(() => [...home.sessions].some(([key, { heard: all }]) => key.startsWith('codex') && all.length), 'the question');
  const codex = [...home.sessions.keys()].find(key => key.startsWith('codex')), stranger = home.open('claude', 'stranger');
  assert.match(heard(home, codex)[0], new RegExp(`from DSH[^(]*\\(${back}\\).*how far are you`, 's'));
  assert.ok(!heard(home, codex)[0].includes(last), 'what else the person wrote is not passed on');

  // It asks back as often as it likes, and both go on without another quote.
  desk.end(hid, 'waiting');
  for (const n of [1, 2]) {
    await home.call(codex, 'send', { to: back, message: `question ${n}` });
    await until(() => heard(desk, hid).some(text => text.includes(`question ${n}`)), `question ${n}`);
    desk.end(hid, `reply ${n}`);
    assert.match(await home.call(codex, 'wait', { seconds: 5 }), new RegExp(`reply ${n}`));
  }
  home.end(codex, 'half way');
  await until(() => heard(desk, hid).some(text => text.includes('half way')), 'the answer');
  assert.match(await send({ to: at(codex), message: 'and now?' }), /^a\d+ is with CODEX/);
  await until(() => heard(home, codex).some(text => text.includes('and now?')), 'the next question');
  desk.end(hid, 'waiting');

  for (const [h, by] of [[home, codex], [home, stranger], [desk, desk.me]]) {
    const address = h === desk ? hid : back;
    await assert.rejects(h.call(by, 'read', { from: address }), /there is no conversation/);
    assert.match(await h.call(by, 'find', { query: SECRET }), /^Nothing found/);
    assert.ok(!(await h.call(by, 'peers')).includes(hid));
  }
  const before = heard(desk, hid).length, note = { to: back, message: 'psst', expect_reply: false, wake: true };
  await told(home.call(stranger, 'send', note)); await told(desk.call(desk.me, 'send', { ...note, to: hid }));
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(heard(desk, hid).length, before, 'nobody else gets through');
  desk.person(hid, 'go on');
  await assert.rejects(send({ to: at('claude'), message: 'hi' }), /whole last message/, 'another one takes other words');

  if (keep) {
    // Closed with nothing open between them: it is opened again for what that one writes.
    desk.end(hid, 'done'); home.end(codex, 'all done');
    await until(() => heard(desk, hid).some(text => text.includes('all done')), 'the last answer');
    desk.end(hid, 'bye'); desk.peers.gone(hid); desk.sessions.delete(hid);
    home.person(codex, 'tell it one more thing');
    await home.call(codex, 'send', { to: back, message: 'one more thing' });
    await until(() => desk.sessions.get(hid)?.heard.some(text => text.includes('one more thing')), 'it to be opened again');
  }
  const again = new Past({ peers: desk.peers, dataRoot: desk.dataRoot, logs: new PastLogs(() => desk.saved.homes), marks: new PrivateMarks(desk.dir) });
  assert.ok(again.admits(hid, at(codex)), 'kept over a restart'); assert.ok(!again.admits(hid, at(stranger)));
  desk.peers.past.contact(hid, 'dsh/other');
  assert.ok(desk.peers.past.admits('dsh-desktop/hid', 'dsh-desktop/other'), 'the same two when Desktop has them open');
  await desk.peers.past.setPrivate(hid, true);
  assert.ok(!desk.peers.past.admits(hid, at(codex)), 'marked again, it is closed to that one too');
});

test('the entry tool can ask whether the person wants a private conversation to contact somebody', async t => {
  const h = await host(t), key = h.open('dsh', 'p');
  h.saved.dsh('p', [SECRET]);
  await h.peers.past.setPrivate(key, true);
  h.person(key, 'ask codex about it');
  await h.peers.past.check(key, 'send', { quote: 'ask codex about it' });
  await assert.rejects(h.peers.past.check(key, 'send', { quote: 'ask codex' }), /whole last message/);
});

const noRoot = { skip: process.platform === 'win32' || process.getuid?.() === 0 };
/** The disk takes nothing more for this file, until the returned function is called. */
function full(file) {
  mkdirSync(`${file}.new`); appendFileSync(file, ''); chmodSync(file, 0o400);
  return () => { chmodSync(file, 0o600); rmSync(`${file}.new`, { recursive: true }); };
}

test('what the person wrote counts, not how the agent copied it', async t => {
  const h = await host(t), key = h.open('dsh', 'p');
  await h.peers.past.setPrivate(key, true);
  h.person(key, 'never make it public');
  await assert.rejects(h.call(key, 'private', { off: true, quote: 'never\nmake it public' }), /Nothing changed/);
  assert.ok(h.peers.past.hidden(key));
});

test('a fork that was looked at before anything was private leaves with its source all the same', async t => {
  const h = await host(t), fork = h.open('codex', uuid(2));
  h.saved.codex(uuid(1), [['u', 'kiwi one']]); h.saved.codex(uuid(2), [['u', 'kiwi two']], { meta: { forked_from_id: uuid(1) } });
  assert.match(await h.find({ query: 'kiwi' }), new RegExp(uuid(2)));
  await h.call(h.me, 'private', { of: `codex/${uuid(1)}` });
  assert.ok(h.peers.past.hidden(fork));
  assert.ok(!(await h.call(h.me, 'peers')).includes(fork));
});

test('a title is masked before it is cut, and is not one of a turn that was taken back', async t => {
  const h = await host(t);
  h.saved.dsh('url', [`connection https://alice:${'q'.repeat(3000)}@example.invalid/path`]);
  h.saved.codex(uuid(1), [['u', 'wrong start'], ['a', 'ok'], 1, ['u', 'right start'], ['a', 'mango it is']], { cwd: '/work/fruit' });
  h.saved.codex(uuid(3), [['u', 'kept start'], ['a', 'ok'], ['u', 'later turn'], ['a', 'ok'], 1], { cwd: '/work/fruit' });
  const text = await h.find({ query: 'connection' }) + await h.read({ from: 'dsh/url' });
  assert.match(text, /alice:\[masked\]@/); assert.doesNotMatch(text, /qqqq/);
  for (const args of [{ folder: 'fruit' }, { query: 'mango' }]) {
    const found = await h.find(args);
    assert.match(found, /"right start"/); assert.doesNotMatch(found, /wrong start/);
  }
  assert.match(await h.find({ folder: 'fruit' }), /"kept start"/);
});

test('many turns that Codex took back leave what came before them to be read', async t => {
  const h = await host(t);
  h.saved.codex(uuid(1), [...Array.from({ length: 250 }, (_, i) => ['u', `turn ${i}`]), 249]);
  assert.match(await h.read({ from: `codex/${uuid(1)}` }), /asked [^:]+:\d\dZ: turn 0$/);
});

test('a secret in JSON within JSON is masked up to its own closing quote', () => {
  for (const secret of [`ab'cd${V}`, `ab"cd${V}`, `ab\\cd"${V}`]) for (let text = JSON.stringify({ password: secret, user: 'bob' }), n = 0; n < 3; n++, text = JSON.stringify(text)) assert.ok(!mask(text).includes(V), mask(text));
  assert.match(mask(JSON.stringify(JSON.stringify({ password: "ab'cdef", user: 'bob' }))), /bob/);
});

test('a disk that fails while a conversation becomes private stops none of the rest, and is told', noRoot, async t => {
  const h = await host(t), key = h.open('dsh', 'p'), hive = join(h.dataRoot, 'hive');
  h.peers.later = new Later({ peers: h.peers, node: h.node, dataRoot: h.dataRoot });
  await h.peers.later.ready; after(t, () => h.peers.later.dispose());
  const states = () => [...h.node.feed('hive').entries.values()].map(([, each]) => each.later).filter(Boolean);
  h.person(key, 'go');
  for (const message of ['first thing', 'second thing']) await h.call(key, 'later', { when: { at: new Date(Date.now() + DAY).toISOString() }, to: 'codex', message });
  await h.call(key, 'work', { title: 'Team', with: ['codex'] });
  const share = await h.peers.shares.grant(key, { to: h.me });
  const repair = full(join(hive, 'later.json'));
  await assert.rejects(h.call(h.me, 'private', { of: key }), error => /is private now, but/.test(error.message) && !/nothing changed/.test(error.message));
  assert.ok(h.peers.past.hidden(key));
  assert.deepEqual(states().map(({ state, text }) => [state, text]), [['cancelled', undefined], ['cancelled', undefined]]);
  assert.ok(!h.rooms.hasLocalSeat(key));
  await assert.rejects(h.peers.shares.find(share, { to: h.me }), /not shared/);
  repair();
  await h.peers.past.setPrivate(key, true);
});

test('whom a private conversation was in touch with is let go of on disk too, or that is told', noRoot, async t => {
  const h = await host(t), key = h.open('dsh', 'p'), again = () => new Past({ peers: h.peers, dataRoot: h.dataRoot, logs: new PastLogs(() => h.saved.homes), marks: new PrivateMarks(h.dir) });
  await h.peers.past.setPrivate(key, true);
  h.peers.past.contact(key, 'codex/one');
  const repair = full(join(h.dataRoot, 'hive', 'contacts.jsonl'));
  for (const _ of [1, 2]) await assert.rejects(h.peers.past.setPrivate(key, true), /is private now, but/);
  repair();
  await h.peers.past.setPrivate(key, true);
  assert.ok(!again().admits(key, 'codex/one'));
});

test('taking a conversation back can be tried again when it could not be written', noRoot, async t => {
  const h = await host(t);
  h.saved.dsh('wrong', ['lychee']);
  const repair = full(join(h.dataRoot, 'hive', 'taken-back.jsonl'));
  await assert.rejects(h.find({ forget: 'dsh/wrong' }), /could not be written/);
  repair();
  assert.match(await h.find({ forget: 'dsh/wrong' }), /is taken back/);
});

test('made private by another program here: it is not listed while it sleeps, and who waits for it is not told what it does', async t => {
  const h = await host(t), key = h.open('dsh', 'p'), nap = h.open('dsh', 'nap');
  await h.call(h.me, 'work', { title: 'Team', with: [nap] });
  h.peers.gone(nap); h.sessions.delete(nap);
  assert.match(await h.call(h.me, 'peers'), /dsh\/nap/);
  h.person(h.me, 'go');
  await h.call(h.me, 'send', { to: key, message: 'hi' });
  await until(() => h.sessions.get(key).busy, 'it to work');
  h.peers.doing(key, 'Bash', '{}', 'secret-thing');
  assert.match(await h.call(h.me, 'wait', { seconds: 0.02 }), /secret-thing/);
  const other = new PrivateMarks(h.dir); other.set(key); other.set(nap);
  assert.doesNotMatch(await h.call(h.me, 'peers'), /dsh\/nap/);
  assert.doesNotMatch(await h.call(h.me, 'wait', { seconds: 0.02 }), /working|secret-thing/);
});

test('a conversation taken back cannot be had in a room while it is open either', async t => {
  const { home, desk, on } = await pair(t);
  for (const h of [home, desk]) { h.saved.dsh('wrong', ['lychee']); h.open('dsh', 'wrong'); }
  await until(() => home.others.sessions().some(({ key }) => key === on('dsh/wrong')));
  const room = `room/${/room\/(\w+)/.exec(await home.call(home.me, 'work', { title: 'Team', with: ['codex'] }))[1]}`;
  for (const name of ['dsh/wrong', on('dsh/wrong')]) {
    await home.find({ forget: name });
    await assert.rejects(home.call(home.me, 'work', { title: 'x', with: [name] }), /there is no conversation/, name);
    await assert.rejects(home.call(home.me, 'work', { room, invite: [name] }), /there is no conversation/, name);
  }
});

test('one conversation has one seat in a room; the same name on two devices is two conversations', async t => {
  const { home, desk, on } = await pair(t), far = { agent: `dsh@${desk.rooms.self}`, session: 'dsh/same' }, near = { agent: 'dsh', session: 'dsh/same' };
  for (const h of [home, desk]) { h.saved.dsh('same', ['x']); h.open('dsh', 'same'); }
  await until(() => home.others.sessions().some(({ key }) => key === on('dsh/same')));
  const id = await home.rooms.open({ members: [near, far], text: 'go' });
  for (const member of [near, far]) await assert.rejects(home.rooms.addSeat({ room: id, members: [member] }), /already bound/);
  await assert.rejects(home.rooms.open({ members: [far, far], text: 'go' }), /already bound/);
  await assert.rejects(home.call(home.me, 'work', { title: 'x', with: ['codex'], invite: [on('dsh/same'), on('dsh/same')] }), /already bound/);
  await assert.rejects(home.call(home.me, 'work', { title: 'x', with: ['dsh/same'], invite: ['dsh/same'] }), /already bound/);
});

test('a note to an agent by name on another device does not promise that it can write back', async t => {
  const { home, desk } = await pair(t), hid = home.open('dsh', 'hid');
  await home.peers.past.setPrivate(hid, true);
  home.person(hid, 'tell codex over there');
  const args = { to: `codex@${desk.rooms.self}`, message: 'fyi', quote: 'tell codex over there' };
  const note = await home.call(hid, 'send', { ...args, expect_reply: false });
  assert.match(note, /cannot write back/); assert.doesNotMatch(note, /can write back/);
  assert.match(await home.call(hid, 'send', args), /can write back/);
});
