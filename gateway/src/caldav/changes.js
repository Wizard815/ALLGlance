// The change log and the approval queue for the gateway's own calendars (not dayGLANCE).
//
//   <dir>/changes.jsonl  one line per change: { id, at, calendar, name, uid, kind, by,
//                        approved_by?, before, after, to?, undo_of? }  (before/after = ICS or null)
//   <dir>/pending.json   changes from propose-only tokens waiting for a Yes:
//                        { id, at, calendar, name, uid, kind, by, before, after, base_etag }
//
// Every write to a gateway calendar is logged: a direct write, an approved proposal, an undo
// and a move. An undo puts `before` back and is logged itself, so it can be undone too.

import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, renameSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const newId = () => randomUUID().replace(/-/g, '').slice(0, 16);

export class ChangeLog {
  #file;
  #dir;
  // Folders are made on the first write, so starting up never needs a writable data volume.
  constructor(dir) { this.#dir = dir; this.#file = join(dir, 'changes.jsonl'); }

  /** Every entry, oldest first. A torn last line (a crash mid-write) is skipped. */
  all() {
    let raw = '';
    try { raw = readFileSync(this.#file, 'utf8'); } catch { return []; }
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { out.push(JSON.parse(line)); } catch { /* torn line */ }
    }
    return out;
  }

  add(entry) {
    const e = { id: newId(), at: new Date().toISOString(), ...entry };
    mkdirSync(this.#dir, { recursive: true });
    appendFileSync(this.#file, JSON.stringify(e) + '\n', { mode: 0o600 });
    return e;
  }

  get(id) { return this.all().find((e) => e.id === id) ?? null; }

  /** Newest first, optionally for some calendars only. */
  list({ calendars = null, limit = 50 } = {}) {
    const all = this.all().filter((e) => !calendars || calendars.includes(e.calendar) || (e.to && calendars.includes(e.to)));
    return all.reverse().slice(0, Math.max(1, Math.min(500, limit)));
  }
}

export class Pending {
  #file;
  #dir;
  constructor(dir) { this.#dir = dir; this.#file = join(dir, 'pending.json'); }

  all() {
    try { return JSON.parse(readFileSync(this.#file, 'utf8')).pending ?? []; } catch { return []; }
  }

  #save(list) {
    mkdirSync(this.#dir, { recursive: true });
    const tmp = `${this.#file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ pending: list }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.#file);
  }

  add(change) {
    const list = this.all();
    // A second proposal for the same event replaces the first: the newest one is what they meant.
    const kept = list.filter((p) => !(p.calendar === change.calendar && p.name === change.name && p.by === change.by));
    const p = { id: newId(), at: new Date().toISOString(), ...change };
    kept.push(p);
    this.#save(kept);
    return p;
  }

  get(id) { return this.all().find((p) => p.id === id) ?? null; }

  remove(id) {
    const list = this.all();
    const after = list.filter((p) => p.id !== id);
    if (after.length !== list.length) this.#save(after);
    return after.length !== list.length;
  }

  /** The pending add for (calendar, name), if any: a proposer reads back what they proposed. */
  forName(calendar, name, by) {
    return this.all().find((p) => p.calendar === calendar && p.name === name && p.by === by) ?? null;
  }
}
