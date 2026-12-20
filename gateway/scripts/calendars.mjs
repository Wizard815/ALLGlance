#!/usr/bin/env node
// The gateway's own CalDAV calendars (/caldav/calendars/<id>/). Run it where the data lives:
//
//   docker exec allglance node scripts/calendars.mjs add household --name "Anderson Household" --write wizard,madi,ha --read kiosk-1
//   docker exec allglance node scripts/calendars.mjs add household-groceries --kind todo --name "Household groceries" --write wizard,ha,kiosk-1
//   docker exec allglance node scripts/calendars.mjs set household [--name ..] [--color #c0803a] [--read ..] [--write ..] [--description ..]
//   docker exec allglance node scripts/calendars.mjs allow household read kiosk-1      (or write)
//   docker exec allglance node scripts/calendars.mjs allow family propose kiosk-2      (its changes wait for a Yes)
//   docker exec allglance node scripts/calendars.mjs deny household kiosk-1            (from read, write and propose)
//   docker exec allglance node scripts/calendars.mjs list
//   docker exec allglance node scripts/calendars.mjs import household /data/old.ics   (one object per UID)
//   docker exec allglance node scripts/calendars.mjs remove household                 (events kept aside, not deleted)
//
// --kind event (default) is a calendar of events; --kind todo is a to-do list (VTODO), which
// Home Assistant's CalDAV integration shows as a todo entity and Tasks.org/DAVx5 as a list.
// Access terms for --read/--write (comma-separated): a token name (scripts/tokens.mjs list),
// "household" (every household token), "person" (every person token), "guest" (every guest
// token), "owner:<id>", or "*" (every token except guests: name a guest to let it in).
// The admin token always reads and writes. write includes read. propose: the token reads, and
// what it adds, changes or deletes waits until a token with write approves it
// (/api/allglance/caldav/pending; HA's approval card). Every change is logged and can be undone. Changes apply at once.
// The folder is $ALLGLANCE_CALDAV_DIR (default /data/caldav); --dir <path> overrides it.

import { readFileSync } from 'node:fs';
import { CalendarStore, OBJECT_RE } from '../src/caldav/store.js';
import { unfold, refusal } from '../src/caldav/ical.js';

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--(name|kind|color|read|write|propose|description|dir)$/.exec(a);
    if (m) out[m[1]] = argv[++i] ?? '';
    else if (a === '-h' || a === '--help') out.help = true;
    else out._.push(a);
  }
  return out;
}

const list = (v) => (v === undefined ? undefined : String(v).split(',').map((s) => s.trim()).filter(Boolean));

/** Split one .ics (an HA local calendar, an export) into stored objects: one per UID, with its zones. */
export function splitIcs(text) {
  const lines = unfold(text);
  const zones = [];
  const byUid = new Map();
  let cur = null; let depth = 0; let kind = null;
  for (const line of lines) {
    if (/^BEGIN:(VEVENT|VTODO|VTIMEZONE)$/i.test(line) && depth === 1) { cur = [line]; kind = line.slice(6).toUpperCase(); depth++; continue; }
    if (/^BEGIN:/i.test(line)) { depth++; if (cur) cur.push(line); continue; }
    if (/^END:/i.test(line)) {
      depth--;
      if (cur) cur.push(line);
      if (cur && depth === 1) {
        if (kind === 'VTIMEZONE') zones.push(cur);
        else {
          const uid = (cur.find((l) => /^UID[:;]/i.test(l)) ?? '').replace(/^UID[^:]*:/i, '').trim();
          if (uid) { if (!byUid.has(uid)) byUid.set(uid, []); byUid.get(uid).push(cur); }
        }
        cur = null; kind = null;
      }
      continue;
    }
    if (cur) cur.push(line);
  }
  const fold = (l) => { const parts = []; let s = l; while (Buffer.byteLength(s) > 75) { let n = 75; while (Buffer.byteLength(s.slice(0, n)) > 74) n--; parts.push(s.slice(0, n)); s = s.slice(n); } parts.push(s); return parts.join('\r\n '); };
  const out = [];
  for (const [uid, events] of byUid) {
    const used = zones.filter((z) => { const id = (z.find((l) => /^TZID[:;]/i.test(l)) ?? '').replace(/^TZID[^:]*:/i, ''); return events.flat().some((l) => l.includes(`TZID=${id}`) || l.includes(`TZID="${id}"`)); });
    const body = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//import//EN', ...used.flat(), ...events.flat(), 'END:VCALENDAR'].map(fold).join('\r\n') + '\r\n';
    let name = `${uid.replace(/[^A-Za-z0-9@_~+=-]/g, '_').slice(0, 190)}.ics`;
    if (!OBJECT_RE.test(name)) name = `imp-${Buffer.from(uid).toString('base64url').slice(0, 180)}.ics`;
    out.push({ uid, name, body });
  }
  return out;
}

export async function run(argv, { env = process.env, log = console.log } = {}) {
  const args = parseArgs(argv);
  const [cmd, id, ...rest] = args._;
  const store = new CalendarStore(args.dir || env.ALLGLANCE_CALDAV_DIR || '/data/caldav', { timeZone: env.TZ || 'UTC' });
  const show = (c) => `${c.id.padEnd(18)} ${(c.kind === 'todo' ? 'to-do' : 'event').padEnd(6)} ${String(c.name ?? '').padEnd(24)} read: ${(c.read ?? []).join(',') || '-'}  write: ${(c.write ?? []).join(',') || '-'}${(c.propose ?? []).length ? `  propose: ${c.propose.join(',')}` : ''}  (${store.list(c.id).length} ${c.kind === 'todo' ? 'items' : 'events'})`;
  switch (cmd) {
    case 'add':
    case 'set': {
      if (!id) throw new Error(`usage: calendars.mjs ${cmd} <id> [--name ..] [--read ..] [--write ..]`);
      if (cmd === 'add' && store.calendar(id)) throw new Error(`calendar "${id}" exists; use set`);
      if (cmd === 'set' && !store.calendar(id)) throw new Error(`no calendar "${id}"; use add`);
      const c = store.upsertCalendar({ id, name: args.name, kind: args.kind, color: args.color, description: args.description, read: list(args.read), write: list(args.write), propose: list(args.propose) });
      log(show(c));
      log(`Address: /caldav/calendars/${c.id}/ (${c.kind === 'todo' ? 'to-do list' : 'calendar'})  (CalDAV apps: add /caldav/ with any username and a token as the password)`);
      return 0;
    }
    case 'allow': {
      const [right, term] = rest;
      const c = store.calendar(id);
      if (!c || !['read', 'write', 'propose'].includes(right) || !term) throw new Error('usage: calendars.mjs allow <id> read|write|propose <term>');
      log(show(store.upsertCalendar({ id, [right]: [...(c[right] ?? []), term] })));
      return 0;
    }
    case 'deny': {
      const [term] = rest;
      const c = store.calendar(id);
      if (!c || !term) throw new Error('usage: calendars.mjs deny <id> <term>');
      log(show(store.upsertCalendar({ id, read: (c.read ?? []).filter((t) => t !== term), write: (c.write ?? []).filter((t) => t !== term), propose: (c.propose ?? []).filter((t) => t !== term) })));
      return 0;
    }
    case 'list': {
      const cals = store.calendars();
      if (!cals.length) log('No calendars yet. Add one: calendars.mjs add household --name "Anderson Household" --write <token>');
      for (const c of cals) log(show(c));
      return 0;
    }
    case 'import': {
      const [file] = rest;
      if (!store.calendar(id) || !file) throw new Error('usage: calendars.mjs import <id> <file.ics> (the calendar must exist)');
      let added = 0; let skipped = 0;
      for (const o of splitIcs(readFileSync(file, 'utf8'))) {
        const bad = refusal(o.body, [store.calendar(id).kind === 'todo' ? 'VTODO' : 'VEVENT']);
        if (bad) { log(`skip ${o.uid}: ${bad.message}`); skipped++; continue; }
        if (store.findUid(id, o.uid)) { skipped++; continue; }
        store.put(id, o.name, o.body); added++;
      }
      const what = store.calendar(id).kind === 'todo' ? 'to-do' : 'event';
      log(`Imported ${added} ${what}(s) into ${id}${skipped ? `, skipped ${skipped} (already there or not a ${what})` : ''}.`);
      return 0;
    }
    case 'remove': {
      if (!store.removeCalendar(id)) throw new Error(`no calendar "${id}"`);
      log(`Removed ${id}. Its events were moved aside in ${store.dir}, not deleted.`);
      return 0;
    }
    default:
      log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
      return cmd ? 1 : 0;
  }
}

if (process.argv[1]?.endsWith('calendars.mjs')) {
  run(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err.message); process.exit(1); });
}
