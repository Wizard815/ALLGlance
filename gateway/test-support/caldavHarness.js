// A CalDAV server on a fake dayGLANCE and a temp folder, for test/caldav.server.test.js and
// for checking real clients by hand: `node test-support/caldavHarness.js` prints the address and
// tokens (Home Assistant's own python caldav library: test/caldav_ha_check.py).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createCaldavServer } from '../src/caldav/server.js';
import { CalendarStore } from '../src/caldav/store.js';
import { issueToken, TokenStore, scopeOf, ADMIN, credentialOf } from '../src/access.js';
import { Gateway } from '../src/gateway.js';

export const ADMIN_TOKEN = 'admin-secret-123';

const today = new Date().toISOString().slice(0, 10);
const plus = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

export function fakeBlocks() {
  return [
    { id: 'blk-dentist', type: 'task', title: 'Dentist #private', date: plus(2), start_time: '09:00', duration_minutes: 30, assignee_id: 'u-wiz' },
    { id: 'blk-lunch', type: 'task', title: 'Lunch with Madi', date: plus(1), start_time: '12:00', duration_minutes: 60 },
    { id: 'recurring-s1-' + plus(3), series_id: 's1', type: 'recurring_task', title: 'Recycling', date: plus(3), start_time: '07:00', duration_minutes: 15 },
    { id: 'blk-today', type: 'task', title: 'Today thing', date: today, all_day: true },
  ];
}

export async function startHarness({ port = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'caldav-'));
  const tokensFile = join(dir, 'tokens.json');
  const tokens = new TokenStore(tokensFile);
  const t = {
    wizard: issueToken(tokensFile, { kind: 'person', name: 'wizard', owner_id: 'u-wiz' }).token,
    madi: issueToken(tokensFile, { kind: 'person', name: 'madi', owner_id: 'u-madi' }).token,
    kiosk1: issueToken(tokensFile, { kind: 'household', name: 'kiosk-1' }).token,
    kiosk2: issueToken(tokensFile, { kind: 'household', name: 'kiosk-2' }).token,
    ha: issueToken(tokensFile, { kind: 'household', name: 'ha' }).token,
  };
  const store = new CalendarStore(join(dir, 'caldav'));
  store.upsertCalendar({ id: 'household', name: 'Anderson Household', color: '#c0803a', read: ['kiosk-1'], write: ['wizard', 'madi', 'ha'] });
  store.upsertCalendar({ id: 'family', name: 'Anderson Family', color: '#4f8a5b', read: ['kiosk-2', 'kiosk-1'], write: ['wizard', 'madi', 'ha'] });
  store.upsertCalendar({ id: 'household-groceries', kind: 'todo', name: 'Household groceries', write: ['wizard', 'ha', 'kiosk-1'] });
  store.upsertCalendar({ id: 'family-tasks', kind: 'todo', name: 'Family tasks', write: ['wizard', 'ha', 'kiosk-1', 'kiosk-2'] });
  store.upsertCalendar({ id: 'family-board', name: 'Family board', write: ['wizard', 'ha'], propose: ['kiosk-2'] });

  // A gateway whose dayGLANCE is a fake that keeps blocks in memory.
  const gw = new Gateway();
  const day = gw.adapter('dayglance');
  let blocks = fakeBlocks();
  const calls = [];
  day.readRange = async () => ({ timezone: 'America/Detroit', blocks: blocks.map((b) => ({ ...b, owner_id: b.assignee_id ?? null })) });
  day.readTasks = async () => ({ tasks: blocks.map((b) => ({ source: 'dayglance', id: b.id, title: b.title, owner_id: b.assignee_id ?? null })) });
  day.setTransport({
    read: async () => ({ tasks: [], blocks: [] }),
    call: async (name, args) => {
      calls.push({ name, args });
      if (name === 'dayglance_create_task') {
        const id = `new-${calls.length}`;
        const [date, time] = String(args.start).split(' ');
        blocks.push({ id, type: 'task', title: args.title, date, start_time: args.all_day ? null : time, all_day: Boolean(args.all_day), duration_minutes: args.duration_minutes ?? 30, notes: args.notes, assignee_id: args.assignee_id });
        return { task: { id, title: args.title } };
      }
      const b = blocks.find((x) => x.id === (args.task_id ?? args.block_id));
      if (!b) throw new Error('not found');
      if (name === 'dayglance_update_task') { if (args.title !== undefined) b.title = args.title; if (args.notes !== undefined) b.notes = args.notes; }
      if (name === 'dayglance_move_block') { const [d, tm] = args.new_start.split(' '); b.date = d; b.start_time = tm; }
      if (name === 'dayglance_resize_block') b.duration_minutes = args.duration_minutes;
      return { block: { ...b } };
    },
  });

  const app = express();
  let caldav;
  app.use(caldav = createCaldavServer({
    dir: join(dir, 'caldav'),
    gateway: gw,
    timeZone: () => 'America/Detroit',
    cacheMs: 0,
    resolveScope: (req) => {
      const s = credentialOf(req);
      if (!s) return null;
      if (s === ADMIN_TOKEN) return ADMIN;
      const r = tokens.lookup(s);
      return r ? scopeOf(r) : null;
    },
  }));
  app.use(express.json());
  app.use('/api/allglance', (req, res, next) => {
    const s = credentialOf(req);
    req.scope = s === ADMIN_TOKEN ? ADMIN : (tokens.lookup(s) ? scopeOf(tokens.lookup(s)) : null);
    return req.scope ? next() : res.status(401).json({ error: 'token' });
  });
  caldav.routes(app);
  const srv = await new Promise((r) => { const s = app.listen(port, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { srv, base, dir, store, tokens: t, calls, blocks: () => blocks, reset: () => { blocks = fakeBlocks(); calls.length = 0; } };
}

if (process.argv[1]?.endsWith('caldavHarness.js')) {
  const h = await startHarness({ port: Number(process.env.PORT || 0) });
  console.log(JSON.stringify({ base: h.base, admin: ADMIN_TOKEN, ...h.tokens }));
}
