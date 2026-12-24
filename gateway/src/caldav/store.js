// The gateway's own calendars (Household, Family, …) for CalDAV: one folder per calendar,
// one .ics file per event, exactly as the client sent it. Which tokens may read or write a
// calendar is in calendars.json next to them (scripts/calendars.mjs edits it).
//
//   <dir>/calendars.json   { "calendars": [{ id, name, kind: event|todo, color, description, read: [], write: [] }] }
//   <dir>/<id>/<name>.ics  one event (or a repeating event with its exceptions)
//   <dir>/links.json       to-dos that are on more than one list (links.js)
//
// Access terms in read/write: "*" any valid token except guests, "household" any household
// token, "person" any person token, "guest" any guest (calendars-only) token, "owner:<id>" a person token for that roster id, or a token's
// exact name (scripts/tokens.mjs list). The admin token always reads and writes everything.
// write implies read. propose: the token reads, and its changes wait for approval (changes.js).

import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, unlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { describe } from './ical.js';
import { Links } from './links.js';

export const CAL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const OBJECT_RE = /^[A-Za-z0-9@_~+=-][A-Za-z0-9@._~+=-]{0,199}$/;
export const RESERVED = new Set(['dayglance']);
export const MAX_OBJECT = 512 * 1024;

const sha = (s) => createHash('sha256').update(s).digest('hex');

/** Does scope match one access term? */
export function termMatches(term, scope) {
  const t = String(term ?? '').trim();
  if (!t) return false;
  if (scope.kind === 'admin') return true;
  if (t === '*') return scope.kind !== 'guest'; // a guest is let in by name or "guest" only
  if (t === 'guest') return scope.kind === 'guest';
  if (t === 'household') return scope.kind === 'household';
  if (t === 'person') return scope.kind === 'person';
  if (t.startsWith('owner:')) return scope.kind === 'person' && scope.ids.includes(t.slice(6));
  return scope.name === t;
}

/** read, write and propose rights. propose: changes wait for someone with write to approve. */
export function access(cal, scope) {
  if (scope.kind === 'admin') return { read: true, write: true, propose: false };
  const write = (cal.write ?? []).some((t) => termMatches(t, scope));
  const propose = !write && (cal.propose ?? []).some((t) => termMatches(t, scope));
  const read = write || propose || (cal.read ?? []).some((t) => termMatches(t, scope));
  return { read, write, propose };
}

function atomicWrite(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}

export class CalendarStore {
  #dir;
  #zone;
  #info = new Map(); // file -> { key, info }

  constructor(dir, { timeZone = 'UTC' } = {}) {
    this.#dir = dir;
    this.#zone = timeZone;
    this.links = new Links(dir);
  }

  get dir() { return this.#dir; }

  #configFile() { return join(this.#dir, 'calendars.json'); }

  /** Every calendar's settings. A missing file is no calendars. */
  calendars() {
    let raw;
    try { raw = readFileSync(this.#configFile(), 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const data = JSON.parse(raw);
    return (Array.isArray(data?.calendars) ? data.calendars : []).filter((c) => CAL_ID_RE.test(String(c?.id ?? '')));
  }

  calendar(id) {
    return this.calendars().find((c) => c.id === id) ?? null;
  }

  saveCalendars(list) {
    mkdirSync(this.#dir, { recursive: true });
    atomicWrite(this.#configFile(), JSON.stringify({ calendars: list }, null, 2) + '\n');
    try { chmodSync(this.#configFile(), 0o600); } catch { /* not ours */ }
  }

  /** Add or change a calendar's settings; makes its folder. */
  upsertCalendar(spec) {
    const id = String(spec.id ?? '');
    if (!CAL_ID_RE.test(id)) throw new Error(`a calendar id is lower-case letters, digits, - and _ (e.g. household); got "${id}"`);
    if (RESERVED.has(id)) throw new Error(`"${id}" is the built-in dayGLANCE calendar; pick another id`);
    for (const f of ['name', 'description', 'color']) {
      if (spec[f] !== undefined && /[\r\n]/.test(String(spec[f]))) throw new Error(`${f} must be one line`);
    }
    if (spec.kind !== undefined && !['event', 'todo'].includes(spec.kind)) throw new Error('kind is event (a calendar) or todo (a to-do list)');
    if (spec.color !== undefined && spec.color !== '' && !/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(spec.color)) throw new Error('color is #rrggbb');
    const list = this.calendars();
    const i = list.findIndex((c) => c.id === id);
    const before = i >= 0 ? list[i] : { id, name: id, kind: 'event', color: '', description: '', read: [], write: [], propose: [] };
    if (i >= 0 && spec.kind !== undefined && spec.kind !== (before.kind ?? 'event') && this.list(id).length) {
      throw new Error(`"${id}" already holds ${before.kind === 'todo' ? 'to-dos' : 'events'}; make a new list instead of changing its kind`);
    }
    const next = { ...before, ...Object.fromEntries(Object.entries(spec).filter(([, v]) => v !== undefined)) };
    next.read = [...new Set((next.read ?? []).map(String).filter(Boolean))];
    next.write = [...new Set((next.write ?? []).map(String).filter(Boolean))];
    next.propose = [...new Set((next.propose ?? []).map(String).filter(Boolean))];
    if (i >= 0) list[i] = next; else list.push(next);
    mkdirSync(join(this.#dir, id), { recursive: true });
    this.saveCalendars(list);
    return next;
  }

  /** Remove a calendar's settings. Its events stay on disk (moved aside), never deleted. */
  removeCalendar(id) {
    const list = this.calendars();
    const after = list.filter((c) => c.id !== id);
    if (after.length === list.length) return false;
    this.saveCalendars(after);
    try { renameSync(join(this.#dir, id), join(this.#dir, `.removed-${id}-${Date.now()}`)); } catch { /* no folder */ }
    return true;
  }

  #folder(id) { return join(this.#dir, id); }

  /** The calendar's objects: [{ name, etag, size, mtime, info }]. */
  list(id) {
    let names;
    try { names = readdirSync(this.#folder(id)); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const out = [];
    for (const name of names) {
      if (!OBJECT_RE.test(name) || name.endsWith('.tmp')) continue;
      const obj = this.get(id, name);
      if (obj) out.push(obj);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** One object with its text, or null. */
  get(id, name) {
    if (!OBJECT_RE.test(name)) return null;
    const file = join(this.#folder(id), name);
    let st;
    try { st = statSync(file); } catch { return null; }
    if (!st.isFile()) return null;
    const key = `${st.mtimeMs}:${st.size}`;
    const cached = this.#info.get(file);
    if (cached?.key === key) return { name, ...cached.value };
    const text = readFileSync(file, 'utf8');
    const value = { text, etag: `"${sha(text).slice(0, 32)}"`, size: Buffer.byteLength(text), mtime: st.mtime, info: describe(text, this.#zone) };
    this.#info.set(file, { key, value });
    return { name, ...value };
  }

  /**
   * Store an object, and the same text in its linked copies on other lists. Returns
   * { created, etag, mirrored: [{ calendar, name, before, after }] }. The caller checks preconditions.
   */
  put(id, name, text) {
    if (!OBJECT_RE.test(name)) throw new Error('bad object name');
    mkdirSync(this.#folder(id), { recursive: true });
    const file = join(this.#folder(id), name);
    let created = true;
    try { statSync(file); created = false; } catch { /* new */ }
    atomicWrite(file, text, 0o644);
    return { created, etag: this.get(id, name).etag, mirrored: this.#mirror(id, name, text) };
  }

  #mirror(id, name, text) {
    const out = [];
    for (const p of this.links.others(id, name)) {
      const cur = this.get(p.calendar, p.name);
      if (!cur) { this.links.drop(p.calendar, p.name); continue; } // that list lost its copy
      if (cur.text === text) continue;
      atomicWrite(join(this.#folder(p.calendar), p.name), text, 0o644);
      out.push({ calendar: p.calendar, name: p.name, before: cur.text, after: text });
    }
    return out;
  }

  delete(id, name) {
    if (!OBJECT_RE.test(name)) return false;
    try { unlinkSync(join(this.#folder(id), name)); } catch { return false; }
    this.links.drop(id, name); // only this list loses it
    return true;
  }

  /** The object in this calendar holding `uid`, other than `except`. */
  findUid(id, uid, except = null) {
    return this.list(id).find((o) => o.name !== except && o.info.uids.includes(uid)) ?? null;
  }

  /** A tag that changes whenever any object in the calendar changes. */
  ctag(id) {
    const list = this.list(id);
    return sha(list.map((o) => `${o.name}${o.etag}`).join('|') + `#${list.length}`).slice(0, 32);
  }
}

/** The dayGLANCE calendar's own file: href name -> dayGLANCE id, for events made over CalDAV. */
export class HrefMap {
  #file;
  constructor(file) { this.#file = file; }
  #read() {
    try { return JSON.parse(readFileSync(this.#file, 'utf8')) ?? {}; } catch { return {}; }
  }
  all() { return this.#read(); }
  get(name) { return this.#read()[name] ?? null; }
  nameFor(id) { return Object.entries(this.#read()).find(([, v]) => v === id)?.[0] ?? null; }
  set(name, id) {
    const m = this.#read();
    m[name] = id;
    mkdirSync(join(this.#file, '..'), { recursive: true });
    atomicWrite(this.#file, JSON.stringify(m, null, 2) + '\n');
  }
}
