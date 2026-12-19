// Repeating series: one dayGLANCE series per ask, through REST and MCP alike.
import { ok, equal, deepEqual, match } from 'node:assert/strict';
import { describe, it } from 'node:test';
import Gateway from '../src/gateway.js';

const SERIES = {
  series: { id: 's1', title: 'Recycling', repeat: { frequency: 'biweekly', days_of_week: ['thu'], until: '2027-12-17' }, start_date: '2026-12-17' },
  next_occurrences: ['2026-12-17', '2026-12-31'],
  first_occurrence: { id: 'recurring-s1-2026-12-17', title: 'Recycling', date: '2026-12-17', start_time: '10:00', duration_minutes: 30, all_day: false, completed: false },
  replayed: false,
};

// A gateway whose dayGLANCE adapter talks to a fake MCP transport; Vikunja writes are recorded.
function gateway() {
  const gw = new Gateway();
  const calls = [];
  const vikunja = [];
  for (const a of gw.adapters()) {
    if (a.source === 'dayglance') {
      a.setTransport({
        read: async () => ({ tasks: [], blocks: [], users: [] }),
        call: async (name, args) => { calls.push({ name, args }); return args.repeat ? SERIES : { task: { id: 't1', title: args.title } }; },
      });
    }
    if (a.source === 'vikunja') a.writeTask = async (d) => { vikunja.push(d); return { source: 'vikunja', id: '1', title: d.title }; };
  }
  return { gw, calls, vikunja };
}

function fakeApp() {
  const routes = [];
  const app = {};
  for (const m of ['get', 'post', 'put', 'delete', 'patch']) app[m] = (path, handler) => routes.push({ m, path, handler });
  app.find = (m, path) => routes.find((r) => r.m === m && r.path === path).handler;
  return app;
}
async function rest(handler, body, params = {}) {
  let status = 200, payload;
  const res = { json: (d) => { payload = d; }, status: (c) => { status = c; return res; } };
  await handler({ params, query: {}, body }, res);
  return { status, payload };
}
const tool = (gw, name) => gw.registerMcpTools().find((t) => t.name === name);

const RECYCLING = { title: 'Recycling', source: 'dayglance', start: '2026-12-17 10:00', repeat: { frequency: 'biweekly', days_of_week: ['thu'], until: '2027-12-17' } };

describe('repeating series', () => {
  it('REST POST /tasks makes ONE series and says how it repeats', async () => {
    const { gw, calls } = gateway();
    const app = fakeApp(); gw.registerRoutes(app);
    const { status, payload } = await rest(app.find('post', '/api/allglance/tasks'), { ...RECYCLING });
    equal(status, 201);
    equal(calls.length, 1, 'one create, not one per week');
    equal(calls[0].name, 'dayglance_create_task');
    deepEqual(calls[0].args.repeat, RECYCLING.repeat);
    equal(payload.task.id, 's1', 'the id is the series, not one occurrence');
    equal(payload.task.start_time, '10:00');
    deepEqual(payload.task.repeat, RECYCLING.repeat);
    deepEqual(payload.task.next_occurrences, ['2026-12-17', '2026-12-31']);
  });

  it('MCP allglance_create_task shows the repeat and the next days', async () => {
    const { gw } = gateway();
    const out = JSON.parse((await tool(gw, 'allglance_create_task').handler({ ...RECYCLING })).content[0].text);
    equal(out.created.id, 's1');
    equal(out.created.repeat.until, '2027-12-17');
    deepEqual(out.created.next, ['2026-12-17', '2026-12-31']);
  });

  it('REST refuses repeat for Vikunja, without a start, or without a frequency; nothing is written', async () => {
    const { gw, calls, vikunja } = gateway();
    const app = fakeApp(); gw.registerRoutes(app);
    const post = app.find('post', '/api/allglance/tasks');
    for (const body of [
      { title: 'A', repeat: { frequency: 'weekly' } },
      { title: 'B', source: 'dayglance', repeat: { frequency: 'weekly' } },
      { title: 'C', source: 'dayglance', start: '2026-12-16 10:00', repeat: 'weekly' },
      { title: 'D', source: 'dayglance', start: '2026-12-16 10:00', repeat: { days_of_week: ['wed'] } },
    ]) {
      const { status, payload } = await rest(post, body);
      equal(status, 400, JSON.stringify(body));
      match(payload.error, /Nothing was changed/);
    }
    equal(calls.length, 0);
    equal(vikunja.length, 0);
  });

  it('a task without repeat is still a one-off', async () => {
    const { gw, calls } = gateway();
    const app = fakeApp(); gw.registerRoutes(app);
    const { status, payload } = await rest(app.find('post', '/api/allglance/tasks'), { title: 'Dentist', source: 'dayglance', start: '2026-12-21 09:00' });
    equal(status, 201);
    equal(calls[0].args.repeat, undefined);
    equal(payload.task.id, 't1');
    equal(payload.task.repeat, undefined);
  });

  it('update refuses to change a repeat (REST and MCP) instead of ignoring it', async () => {
    const { gw, calls } = gateway();
    const app = fakeApp(); gw.registerRoutes(app);
    const { status, payload } = await rest(app.find('patch', '/api/allglance/tasks/:source/:id'), { repeat: { frequency: 'weekly' } }, { source: 'dayglance', id: 's1' });
    equal(status, 400);
    match(payload.error, /repeat can't be changed/);
    let threw = false;
    try { await tool(gw, 'allglance_update_task').handler({ source: 'dayglance', id: 's1', repeat: { frequency: 'weekly' } }); } catch (e) { threw = /repeat|Nothing was changed|unknown/i.test(e.message); }
    ok(threw, 'MCP update with repeat is refused');
    equal(calls.length, 0);
  });
});
