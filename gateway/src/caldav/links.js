// One to-do on several lists. A linked to-do has a copy in each list's folder, and the store
// writes every change to one copy into the others, so ticking or editing it anywhere counts
// everywhere. Only that to-do is shared: whoever reads one list learns nothing about the other.
//
//   <dir>/links.json   { "links": [[{ calendar, name }, { calendar, name }], …] }
//
// Deleting a copy only takes it off that list. The others stay, and stop following it.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const at = (p, calendar, name) => p.calendar === calendar && p.name === name;

export class Links {
  #dir; #file;
  constructor(dir) { this.#dir = dir; this.#file = join(dir, 'links.json'); }

  all() {
    let raw;
    try { raw = readFileSync(this.#file, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    const data = JSON.parse(raw);
    return Array.isArray(data?.links) ? data.links : [];
  }

  #save(links) {
    mkdirSync(this.#dir, { recursive: true });
    const tmp = `${this.#file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ links: links.filter((l) => l.length > 1) }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, this.#file);
  }

  /** The other places this to-do is on. */
  others(calendar, name) {
    return (this.all().find((l) => l.some((p) => at(p, calendar, name))) ?? []).filter((p) => !at(p, calendar, name));
  }

  /** Tie two places together (joining whatever either is tied to already). */
  add(a, b) {
    const links = this.all();
    const mine = links.filter((l) => l.some((p) => at(p, a.calendar, a.name) || at(p, b.calendar, b.name)));
    const joined = [];
    for (const p of [a, b, ...mine.flat()]) if (!joined.some((q) => at(q, p.calendar, p.name))) joined.push({ calendar: p.calendar, name: p.name });
    this.#save([...links.filter((l) => !mine.includes(l)), joined]);
  }

  drop(calendar, name) {
    const links = this.all();
    if (!links.some((l) => l.some((p) => at(p, calendar, name)))) return;
    this.#save(links.map((l) => l.filter((p) => !at(p, calendar, name))));
  }

  /** A to-do that moved to another list keeps its ties. */
  rename(calendar, name, to, toName) {
    const links = this.all();
    if (!links.some((l) => l.some((p) => at(p, calendar, name)))) return;
    this.#save(links.map((l) => l.map((p) => (at(p, calendar, name) ? { calendar: to, name: toName } : p))));
  }
}
