// The hive entry of a phone: its bridge runs inside DSH itself. A real `dsh web` in a temporary home, without any other
// agent on its PATH. Skipped where there is no dsh.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const dsh = (() => { try { return realpathSync(execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim()); } catch { return undefined; } })();
const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

test('phone: a chat costs nothing, gets its tools in the same turn, and has them after a restart', { skip: !dsh && 'no dsh here', timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'hive-entry-phone-dsh-')), home = join(root, 'home'), bin = join(root, 'bin'), work = join(root, 'work'), log = join(root, 'log'), patch = join(root, 'patch.yml');
  for (const dir of [home, bin, work]) mkdirSync(dir);
  symlinkSync(process.execPath, join(bin, 'node'));
  writeFileSync(log, '');
  writeFileSync(patch, JSON.stringify([{ id: 'agent-default-model', config: { provider: 'fake', model: 'm' } },
    { insert: [{ id: 'phone-hive', name: fixture('dsh-phone-hive.mjs') }, { id: 'fake-model', name: fixture('dsh-fake-model.mjs'), config: { dsh, log } }] }]));
  const env = { HOME: home, DSH_HOME: join(home, '.dsh'), PATH: `${bin}:/usr/bin:/bin` };
  const boot = () => spawn(process.execPath, [dsh, 'web', '--patch', patch, '--host', '127.0.0.1', '--port', '0', '--no-open'], { cwd: work, env, stdio: 'ignore' });
  let web = boot();
  const end = async () => {
    const ending = web, gone = new Promise(resolve => ending.once('exit', resolve)), force = setTimeout(() => ending.kill('SIGKILL'), 5000);
    ending.kill();
    await gone;
    clearTimeout(force);
  };
  t.after(async () => { await end(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const facts = () => readFileSync(log, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
  const fact = async (what, check) => {
    for (const stop = Date.now() + 20_000; Date.now() < stop; await pause(20)) { const found = facts().find(check); if (found) return found; }
    throw new Error(`timed out waiting for ${what}: ${JSON.stringify(facts())}`);
  };
  const type = what => writeFileSync(join(root, 'open'), JSON.stringify(what));
  const files = join(env.DSH_HOME, 'dsh-go');

  type({ cwd: work, text: 'hello' });
  await fact('the first chat done', ({ end: how }) => how === 'completed');
  assert.equal(existsSync(files), false, 'no hub, no file');

  type({ cwd: work, text: 'USE HIVE' });
  const { result } = await fact('the entry used', ({ result: text }) => text?.includes('in the hive now'));
  const id = /You are dsh\/([^\s.,]+)/.exec(result)[1];
  await fact('the next tool', ({ call }) => call === 'peers_send');
  assert.equal(facts().filter(({ end: how }) => how).length, 1, 'still the same turn');
  await fact('its end', (_, i, all) => all.slice(0, i + 1).filter(({ end: how }) => how).length === 2);

  await end();
  web = boot();
  type({ id, text: 'LIST PEERS' });
  await fact('the tools again', ({ result: text }, i, all) => text?.startsWith(`You are dsh/${id}`) && all.slice(0, i).some(({ heard }) => heard === 'LIST PEERS'));
});
