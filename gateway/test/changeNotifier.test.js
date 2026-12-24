import { describe, it, beforeEach } from 'node:test';
import { equal, deepEqual, ok, doesNotMatch } from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CalendarStore } from '../src/caldav/store.js';
import { ChangeNotifier, folderFingerprint } from '../src/changeNotifier.js';

const URL_ = 'http://ha.test/api/webhook/very-secret-id';
const todo = (uid, text) => `BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:${uid}\r\nSUMMARY:${text}\r\nEND:VTODO\r\nEND:VCALENDAR\r\n`;

describe('change notifier', () => {
  let dir; let store; let sent; let reply; let logged; let heard; let n;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'notify-'));
    store = new CalendarStore(dir);
    store.upsertCalendar({ id: 'family', name: 'Family' });
    store.upsertCalendar({ id: 'family-groceries', kind: 'todo', name: 'Groceries' });
    sent = []; logged = []; heard = [];
    reply = async () => ({ ok: true, status: 200 });
    const log = { log: (m) => logged.push(m), warn: (m) => logged.push(m) };
    n = new ChangeNotifier({ dir, url: URL_, log, onChange: (ids) => heard.push(ids), fetchImpl: async (url, o) => { sent.push({ url, body: JSON.parse(o.body), o }); return reply(); } });
    await n.tick(0);
  });

  it('says hello once at start-up, then stays quiet while nothing changes', async () => {
    deepEqual(sent.map((s) => s.body), [{ source: 'allglance', changed: ['family', 'family-groceries'], pending: false }]);
    await n.tick(1000);
    equal(sent.length, 1);
    deepEqual(heard, []);
  });

  it('names the list that got an add, an edit and a delete, and nothing from inside it', async () => {
    store.put('family-groceries', 'a.ics', todo('a', 'Paper towels'));
    await n.tick(1000);
    store.put('family-groceries', 'a.ics', todo('a', 'Paper towels and milk'));
    await n.tick(2000);
    store.delete('family-groceries', 'a.ics');
    await n.tick(3000);
    deepEqual(sent.slice(1).map((s) => s.body.changed), [['family-groceries'], ['family-groceries'], ['family-groceries']]);
    doesNotMatch(JSON.stringify(sent.map((s) => s.body)), /Paper/);
    equal(sent[1].o.redirect, 'error');
    deepEqual(heard, [['family-groceries'], ['family-groceries'], ['family-groceries']]);
  });

  it('sees a write from another process and a proposal waiting for a Yes', async () => {
    writeFileSync(join(dir, 'family', 'b.ics'), todo('b', 'x'));
    writeFileSync(join(dir, 'pending.json'), '{"pending":[]}');
    await n.tick(1000);
    deepEqual(sent[1].body, { source: 'allglance', changed: ['family'], pending: true });
  });

  it('keeps a change while Home Assistant is down, waits longer each time, and never logs the address', async () => {
    reply = async () => { throw new Error('fetch failed'); };
    store.put('family', 'a.ics', todo('a', 'x'));
    await n.tick(1000);
    await n.tick(2000); // still backing off
    equal(sent.length, 2);
    store.put('family-groceries', 'b.ics', todo('b', 'y'));
    reply = async () => ({ ok: true, status: 200 });
    await n.tick(5000);
    deepEqual(sent[2].body.changed.sort(), ['family', 'family-groceries']);
    await n.tick(6000);
    equal(sent.length, 3);
    ok(logged.length >= 2);
    doesNotMatch(logged.join('\n'), /very-secret-id/);
  });

  it('probes what is not a file: first read is the baseline, an app that is down is no change', async () => {
    let plan = ['tacos']; let down = false;
    const p = new ChangeNotifier({ dir, url: URL_, log: { log() {}, warn() {} }, fetchImpl: async (_u, o) => { sent.push({ body: JSON.parse(o.body) }); return { ok: true }; },
      probes: [{ id: 'mealie:plan', everyMs: 10000, read: async () => { if (down) throw new Error('down'); return plan; } }] });
    const settle = async (now) => { await p.tick(now); await new Promise((r) => setImmediate(r)); await p.tick(now + 1); };
    await settle(0);
    sent = [];
    plan = ['pizza'];
    await settle(5000); // not due yet
    equal(sent.length, 0);
    await settle(10000);
    deepEqual(sent.map((s) => s.body.changed), [['mealie:plan']]);
    down = true; await settle(20000);
    down = false; await settle(30000);
    equal(sent.length, 1);
    p.mark('mealie:lists');
    await p.tick(31000);
    deepEqual(sent[1].body.changed, ['mealie:lists']);
  });

  it('sees a synced app snapshot change, folders included', () => {
    const f = mkdtempSync(join(tmpdir(), 'sync-'));
    const a = folderFingerprint(f);
    mkdirSync(join(f, 'dayglance'));
    writeFileSync(join(f, 'dayglance', 'dayglance-sync.json'), '{}');
    ok(folderFingerprint(f) !== a);
    equal(folderFingerprint(join(f, 'missing')), '');
  });
});
