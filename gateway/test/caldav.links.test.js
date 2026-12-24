// One to-do on both the Family and the Household list: ticking or editing either changes both,
// and the Family screen never learns about the Household list. Also the MCP list tools.
import { describe, it, before, after, beforeEach } from 'node:test';
import { equal, ok, match, doesNotMatch, deepEqual, rejects } from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCaldavServer } from '../src/caldav/server.js';
import { CalendarStore } from '../src/caldav/store.js';
import { patchTodo, plainTodo, newTodo } from '../src/caldav/ical.js';
import { ADMIN } from '../src/access.js';
import { Gateway } from '../src/gateway.js';
import express from 'express';

const wizard = { kind: 'person', name: 'wizard', owner_id: 'w', ids: ['w'] };
const kiosk1 = { kind: 'household', name: 'kiosk-1', ids: [] };
const kiosk2 = { kind: 'guest', name: 'kiosk-2', ids: [] };
const famOnly = { kind: 'household', name: 'kids-tablet', ids: [] };
const SCOPES = { wizard, kiosk1, kiosk2, famOnly };

describe('one to-do on several lists', () => {
  let store, dav, gw, srv, base, dir;
  const call = async (scope, name, args) => JSON.parse((await gw.registerMcpTools(scope).find((t) => t.name === name).handler(args)).content[0].text);
  const items = async (scope, list, status = 'open') => (await call(scope, 'allglance_list_items', { list, status })).lists[0].items;
  const http = (who, method, path, body) => fetch(base + path, { method, body, headers: { 'x-who': who, ...(body ? { 'content-type': path.startsWith('/api') ? 'application/json' : 'text/calendar' } : {}) } });
  const file = (list) => store.list(list)[0];
  before(async () => {
    const app = express();
    app.use((req, _res, next) => { req.scope = SCOPES[req.headers['x-who']]; next(); });
    app.use((req, res, next) => dav(req, res, next));
    app.use(express.json());
    app.use((req, res, next) => { const r = express.Router(); dav.routes(r); r(req, res, next); });
    srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${srv.address().port}`;
  });
  after(() => srv.close());
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'links-'));
    store = new CalendarStore(dir);
    store.upsertCalendar({ id: 'family-tasks', kind: 'todo', name: 'Family tasks', write: ['wizard', 'kiosk-1', 'kiosk-2', 'kids-tablet'] });
    store.upsertCalendar({ id: 'household-tasks', kind: 'todo', name: 'Household tasks', write: ['wizard', 'kiosk-1'] });
    store.upsertCalendar({ id: 'errands', kind: 'todo', name: 'Errands', read: ['wizard'] });
    store.upsertCalendar({ id: 'family', name: 'Family', write: ['wizard'] });
    dav = createCaldavServer({ dir, resolveScope: (req) => req.scope });
    gw = new Gateway(); gw.lists = dav.lists;
  });
  const shared = () => call(wizard, 'allglance_add_item', { list: 'Family tasks', title: 'Shovel the drive', due_date: '2026-12-24', also_on: ['Household tasks'] });

  it('is added once, on both lists', async () => {
    const r = await shared();
    deepEqual([r.added.list, r.added.item.title, r.added.item.due_date, r.added.item.also_on], ['family-tasks', 'Shovel the drive', '2026-12-24', ['household-tasks']]);
    equal(store.list('family-tasks').length, 1);
    equal(store.list('household-tasks').length, 1);
  });

  it('ticked on the Family screen (over CalDAV), it is ticked for Household, and back', async () => {
    await shared();
    const f = file('family-tasks');
    equal((await http('kiosk2', 'PUT', `/caldav/calendars/family-tasks/${f.name}`, patchTodo(f.text, { done: true }))).status, 204);
    ok(plainTodo(file('household-tasks').text).done);
    await call(kiosk1, 'allglance_update_item', { list: 'household-tasks', item: 'shovel the drive', done: false, title: 'Shovel the drive and steps' });
    deepEqual(plainTodo(file('family-tasks').text), { title: 'Shovel the drive and steps', done: false, due_date: '2026-12-24' });
  });

  it('shares only that item: the Family screen cannot see the Household list or that it is shared', async () => {
    await shared();
    await call(wizard, 'allglance_add_item', { list: 'household-tasks', title: 'Book the ring fitting' });
    equal((await http('kiosk2', 'GET', '/caldav/calendars/household-tasks/')).status, 404);
    const all = await (await http('kiosk2', 'GET', '/caldav/calendars/family-tasks/')).text();
    match(all, /Shovel the drive/); doesNotMatch(all, /ring|household/i);
    const seen = JSON.stringify(await call(famOnly, 'allglance_list_items', {}));
    doesNotMatch(seen, /household|ring/i);
    // Its log shows the change on its own list only.
    await call(kiosk1, 'allglance_update_item', { list: 'household-tasks', item: 'Shovel the drive', done: true });
    const log = await (await http('kiosk2', 'GET', '/api/allglance/caldav/log')).text();
    match(log, /"linked":true/); doesNotMatch(log, /household|ring/i);
    // Changing the item from there does not untie or reveal the other list either.
    await call(famOnly, 'allglance_update_item', { list: 'family-tasks', item: 'Shovel the drive', also_on: [] });
    equal(store.links.others('family-tasks', file('family-tasks').name).length, 1);
    await rejects(call(famOnly, 'allglance_update_item', { list: 'family-tasks', item: 'Shovel the drive', also_on: ['household-tasks'] }), /No list "household-tasks"\. Lists: family-tasks \(Family tasks\)\./);
  });

  it('shares an existing item, and stops sharing it', async () => {
    await call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'Wrap gifts' });
    const r = await call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'wrap', also_on: ['household-tasks'] });
    deepEqual(r.updated.item.also_on, ['household-tasks']);
    equal((await items(kiosk1, 'household-tasks'))[0].title, 'Wrap gifts');
    await call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'wrap', also_on: [] });
    equal(store.list('household-tasks').length, 0);
    equal(store.list('family-tasks').length, 1);
    deepEqual(store.links.all(), []);
  });

  it('deleted on one list, it stays on the other as its own item', async () => {
    await shared();
    equal((await http('kiosk2', 'DELETE', `/caldav/calendars/family-tasks/${file('family-tasks').name}`)).status, 204);
    equal(store.list('household-tasks').length, 1);
    deepEqual(store.links.all(), []);
  });

  it('undo, approval and move keep the copies the same', async () => {
    await shared();
    await call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'shovel', done: true });
    const log = (await (await http('wizard', 'GET', '/api/allglance/caldav/log?calendar=family-tasks')).json()).log;
    equal((await http('wizard', 'POST', `/api/allglance/caldav/log/${log[0].id}/undo`)).status, 200);
    equal(plainTodo(file('household-tasks').text).done, false);
    // Propose only on Family: nothing changes anywhere until the Yes, then both do.
    store.upsertCalendar({ id: 'family-tasks', write: ['wizard'], propose: ['kiosk-2'] });
    const f = file('family-tasks');
    await http('kiosk2', 'PUT', `/caldav/calendars/family-tasks/${f.name}`, patchTodo(f.text, { done: true }));
    equal(plainTodo(file('household-tasks').text).done, false);
    const p = (await (await http('wizard', 'GET', '/api/allglance/caldav/pending')).json()).pending[0];
    equal((await http('wizard', 'POST', `/api/allglance/caldav/pending/${p.id}/approve`)).status, 200);
    ok(plainTodo(file('household-tasks').text).done);
    // Moved to a third list, it stays tied.
    store.upsertCalendar({ id: 'errands', write: ['wizard'] });
    equal((await http('wizard', 'POST', `/api/allglance/caldav/events/household-tasks/${f.info.uid}/move`, JSON.stringify({ to: 'errands' }))).status, 200);
    await call(wizard, 'allglance_update_item', { list: 'errands', item: 'shovel', done: false });
    equal(plainTodo(file('family-tasks').text).done, false);
  });

  it('a copy that vanished from the disk is let go, not brought back', async () => {
    await shared();
    const h = file('household-tasks').name;
    const { unlinkSync } = await import('node:fs');
    unlinkSync(join(dir, 'household-tasks', h));
    await call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'shovel', done: true });
    equal(store.list('household-tasks').length, 0);
    deepEqual(store.links.all(), []);
  });

  it('refuses without changing anything', async () => {
    await rejects(call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'X', also_on: ['errands'] }), /may read Errands but not change it\. Nothing was changed/);
    await rejects(call(wizard, 'allglance_add_item', { list: 'family', title: 'X' }), /No list "family"/);
    equal(store.list('family-tasks').length, 0);
    await rejects(call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'X', due_date: 'tomorrow' }), /due_date must be a real date/);
    await call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'Call Ann' });
    await call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'Call Bob' });
    await rejects(call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'call', done: true }), /Several on Family tasks/);
    await rejects(call(wizard, 'allglance_update_item', { list: 'family-tasks', item: 'call ann' }), /at least one change/);
  });

  it('words an edit before it is made, and has nothing to ask for a tick', async () => {
    await call(wizard, 'allglance_add_item', { list: 'family-tasks', title: 'Wrap gifts' });
    const ask = (args) => call(wizard, 'preview_change', { tool: 'allglance_update_item', arguments: { list: 'family-tasks', item: 'wrap', ...args } });
    deepEqual(await ask({ due_date: '2026-12-24', also_on: ['Household tasks'] }), { what: 'change "Wrap gifts" on Family tasks: due date none to 2026-12-24, also on Household tasks' });
    deepEqual(await ask({ done: true }), { what: null });
    match((await ask({ also_on: ['errands'] })).error, /not change it/);
    equal(store.list('household-tasks').length, 0);
  });

  it('a guest token gets no list tools; admin sees every list', async () => {
    ok(!gw.registerMcpTools(kiosk2).some((t) => /item/.test(t.name)));
    equal((await call(ADMIN, 'allglance_list_items', {})).lists.length, 3);
    for (const t of gw.registerMcpTools(wizard).filter((x) => /item/.test(x.name))) ok(t.description.length > 80 && t.description.length < 700, t.name);
  });

  it('changes only what was asked in the stored to-do', () => {
    const src = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:a\r\nSUMMARY:Old\r\nX-KEEP:1\r\nDESCRIPTION:one\\, two\r\nBEGIN:VALARM\r\nDESCRIPTION:Ring\r\nEND:VALARM\r\nEND:VTODO\r\nEND:VCALENDAR\r\n';
    const out = patchTodo(src, { title: 'A; b, c', done: true, due_date: '2026-12-31' });
    match(out, /X-KEEP:1/); match(out, /BEGIN:VALARM\r\nDESCRIPTION:Ring\r\nEND:VALARM/);
    deepEqual(plainTodo(out), { title: 'A; b, c', done: true, due_date: '2026-12-31', notes: 'one, two' });
    const again = patchTodo(out, { done: false, due_date: null });
    doesNotMatch(again, /COMPLETED|DUE/);
    equal(plainTodo(newTodo({ uid: 'x', title: 'Two\nlines\r\nBEGIN:VTODO' })).title, 'Two\nlines\nBEGIN:VTODO');
  });
});
