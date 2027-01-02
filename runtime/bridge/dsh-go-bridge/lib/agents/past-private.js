// Which conversations the person keeps to themselves. All programs of this person on this machine see the same
// saved conversations, so the marks are in one place for all of them and not in a host's own folder. One file
// each, put in place whole: two programs that mark at the same time cannot lose each other's. Its name alone
// says for which conversation it is, so that one that cannot be read still counts.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const PRIVATE_DIR = join(homedir(), '.dsh-go', 'private');
const SETTLED = 1_000;
const nameOf = id => `${createHash('sha256').update(id).digest('hex').slice(0, 40)}.json`;
/** The same conversation behind `dsh/`, `dsh-desktop/` and `acp:dsh/`. */
export const idOf = key => key.slice(key.indexOf('/') + 1).split('@')[0];

export class PrivateMarks {
  #dir;
  #read; // { at, marks, damaged }

  constructor(dir = PRIVATE_DIR) {
    this.#dir = dir;
  }

  /** As they are on disk now, whoever wrote them: `marks` by file name, and the files that cannot be read. */
  #now() {
    let at;
    try { at = statSync(this.#dir).mtimeMs; } catch (error) {
      return error.code === 'ENOENT' ? { marks: new Map(), damaged: [] } : { marks: new Map(), damaged: [this.#dir], shut: true };
    }
    // Two changes may bear the same time: only an old one tells that nothing happened since.
    if (this.#read?.at === at && Date.now() - at > SETTLED) return this.#read;
    const marks = new Map(), damaged = [];
    try {
      for (const name of readdirSync(this.#dir).filter(each => each.endsWith('.json'))) {
        try {
          const mark = JSON.parse(readFileSync(join(this.#dir, name), 'utf8'));
          if (typeof mark?.id !== 'string' || nameOf(mark.id) !== name) throw new Error('not a mark');
          marks.set(name, mark);
        } catch (error) {
          if (error.code !== 'ENOENT') { marks.set(name, {}); damaged.push(join(this.#dir, name)); }
        }
      }
    } catch { return { marks, damaged: [this.#dir], shut: true }; }
    return this.#read = { at, marks, damaged };
  }

  get any() {
    const { marks, shut } = this.#now();
    return marks.size > 0 || shut === true;
  }

  /** Files that cannot be read: which forks belong to them is not known, so nothing saved may be read meanwhile. */
  get damaged() {
    return this.#now().damaged;
  }

  /** Nothing can be told about any conversation. */
  get shut() {
    return this.#now().shut === true;
  }

  /** `info`: whose fork it is, `{parents, head}`. */
  has(id, info) {
    const { marks, shut } = this.#now(), own = marks.get(nameOf(id));
    if (shut) return true;
    if (own) return !own.open;
    return (info?.parents ?? []).some(parent => { const source = marks.get(nameOf(parent)); return source && !source.open; }) || (info?.head !== undefined && [...marks.values()].some(mark => !mark.open && mark.head === info.head));
  }

  get(key) {
    return this.#now().marks.get(nameOf(idOf(key)));
  }

  all() {
    return [...this.#now().marks.values()].filter(mark => mark.id && !mark.open);
  }

  /** Throws when it is not on disk. `open`: a fork that is not private though its source is. */
  #put(id, mark) {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const file = join(this.#dir, nameOf(id)), temp = `${file}.${randomBytes(6).toString('hex')}`;
    try {
      writeFileSync(temp, JSON.stringify({ id, ...mark }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    this.#read = undefined;
  }

  /** `head`: how it begins, which its forks share. `after`: the last words of the person before that, as `<key> <message id>`. */
  set(key, head, after) {
    this.#put(idOf(key), { key, at: Date.now(), ...(head ? { head } : {}), ...(after ? { after } : {}) });
  }

  clear(key, info) {
    const id = idOf(key);
    rmSync(join(this.#dir, nameOf(id)), { force: true });
    this.#read = undefined;
    if (this.has(id, info)) this.#put(id, { key, at: Date.now(), open: true });
  }
}
