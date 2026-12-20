// Guest (calendars-only) tokens: the Family tablet and the family Authentik login. They get
// only the /caldav calendars and lists that name them, never Household's tasks, days, chores,
// milestones, Omi, dayGLANCE, MCP tools or Vikunja's /dav.
import { describe, it, before, after } from 'node:test';
import { equal, ok, deepEqual, match, rejects, throws } from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { issueToken, TokenStore, authenticate, scopeOf, canSee, toolRefusal, whoami, policyFrom, davScope } from '../src/access.js';
import { termMatches } from '../src/caldav/store.js';
import { run as cli } from '../scripts/tokens.mjs';
import { Gateway } from '../src/gateway.js';
import { startHarness, ADMIN_TOKEN } from '../test-support/caldavHarness.js';

const dir = mkdtempSync(join(tmpdir(), 'alg-guest-'));
const file = join(dir, 'tokens.json');
const { token: guest, record } = issueToken(file, { kind: 'guest', name: 'kiosk-2', authentik: 'Family' });
const { token: house } = issueToken(file, { kind: 'household', name: 'kiosk-1' });
issueToken(file, { kind: 'person', name: 'wizard', owner_id: '1', authentik: 'blake' });
const store = new TokenStore(file);
const GATE = 'gate-secret-0123456789abcdef';
const policy = policyFrom({});

// Run the middleware against a fake request the way Express mounts it on /api/allglance or /mcp.
function hit(path, headers, baseUrl = '/api/allglance') {
  let status = 200; let body; let passed = false;
  const req = { headers, baseUrl, path };
  authenticate({ adminToken: 'admin-secret', store, authentikSecret: GATE })(req, { status: (c) => { status = c; return { json: (b) => { body = b; } }; } }, () => { passed = true; });
  return { status, body, passed, scope: req.scope };
}
const bearer = (t) => ({ authorization: `Bearer ${t}` });

describe('guest tokens', () => {
  it('are their own kind, keep an Authentik name, and see no private or shared items', () => {
    equal(record.kind, 'guest');
    equal(record.authentik, 'family');
    const s = scopeOf(record);
    deepEqual([s.kind, s.owner_id, s.ids], ['guest', null, []]);
    equal(canSee(s, { title: 'Shared chore' }, 'lastglance', policy), false);
    equal(canSee(s, { title: 'Dentist', extra: { labels: [] } }, 'vikunja', policy), false);
    deepEqual(whoami(s, policy), { scope: 'guest', owner_id: null, name: 'kiosk-2', sees_private: 'none', calendars_only: true, omi: false });
  });

  it('household tokens cannot take an Authentik name; guests and people can', () => {
    equal(issueToken(file, { kind: 'household', name: 'h2', authentik: 'x' }).record.authentik, undefined);
  });

  it('reach only whoami and the calendar approvals on /api/allglance, and nothing on /mcp', () => {
    ok(hit('/whoami', bearer(guest)).passed);
    ok(hit('/caldav/pending', bearer(guest)).passed);
    for (const p of ['/tasks', '/days/2026-12-20', '/calendar.ics', '/chores', '/milestones', '/users', '/caldavx']) {
      const r = hit(p, bearer(guest));
      equal(r.status, 403, p);
      match(r.body.error, /calendars-only/);
    }
    equal(hit('/', bearer(guest), '/mcp').status, 403);
    // Household is not fenced.
    ok(hit('/tasks', bearer(house)).passed);
  });

  it('the family Authentik login maps to the guest token, fenced the same way', () => {
    const h = { 'x-authentik-gate': GATE, 'x-authentik-username': 'family' };
    const ok1 = hit('/whoami', h);
    deepEqual([ok1.passed, ok1.scope.kind], [true, 'guest']);
    equal(hit('/tasks', h).status, 403);
    equal(hit('/tasks', { 'x-authentik-gate': GATE, 'x-authentik-username': 'blake' }).scope.kind, 'person');
  });

  it('get no MCP tools but whoami', () => {
    const s = scopeOf(record);
    match(toolRefusal(s, 'allglance_list_tasks', policy), /calendars-only/);
    equal(toolRefusal(s, 'allglance_whoami', policy), null);
  });

  it('cannot make or change tasks, even in-process', async () => {
    const gw = new Gateway();
    await rejects(gw.as(scopeOf(record)).createTask({ title: 'x' }), /cannot make tasks/);
    await rejects(gw.updateTask('vikunja', '1', { title: 'x' }, scopeOf(record)), /cannot change tasks/);
  });

  it('never sign in to Vikunja\'s /dav', () => {
    const tokens = store;
    const isAdmin = (s) => s === 'admin-secret';
    equal(davScope(guest, { isAdmin, tokens }), null);
    equal(davScope(house, { isAdmin, tokens }).kind, 'household');
    equal(davScope('admin-secret', { isAdmin, tokens }).kind, 'admin');
  });

  it('match calendar access by name or "guest", never by "*" or "household"', () => {
    const s = scopeOf(record);
    equal(termMatches('kiosk-2', s), true);
    equal(termMatches('guest', s), true);
    equal(termMatches('*', s), false);
    equal(termMatches('household', s), false);
    equal(termMatches('*', scopeOf({ kind: 'household', name: 'h' })), true);
    equal(termMatches('guest', scopeOf({ kind: 'household', name: 'h' })), false);
  });

  it('tokens.mjs add-guest prints the token once and lists it as calendars only', async () => {
    const f = join(dir, 'cli.json');
    const out = [];
    const { token } = await cli(['add-guest', 'family', '--authentik', 'family', '--file', f], { env: {}, log: (l) => out.push(l) });
    ok(out.join('\n').includes(token));
    const lines = [];
    await cli(['list', '--file', f], { env: {}, log: (l) => lines.push(l) });
    match(lines.join('\n'), /family\s+guest \(calendars only\)/);
    throws(() => issueToken(f, { kind: 'guest', name: 'family' }), /already exists/);
  });
});

describe('guest tokens over /caldav', () => {
  let h; let names;
  const basic = (pw) => `Basic ${Buffer.from(`any:${pw}`).toString('base64')}`;
  const PROPFIND = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:displayname/></d:prop></d:propfind>';
  before(async () => {
    h = await startHarness();
    names = async (token) => [...(await (await fetch(`${h.base}/caldav/calendars/`, { method: 'PROPFIND', body: PROPFIND, headers: { authorization: basic(token), depth: '1' } })).text()).matchAll(/<d:displayname>([^<]*)</g)].map((m) => m[1]);
  });
  after(() => h.srv.close());

  it('the Family tablet (a guest) lists only the Family calendars, never dayGLANCE, even when "*" may read', async () => {
    h.store.upsertCalendar({ id: 'open-to-all', name: 'Open to all', read: ['*'] });
    deepEqual(await names(h.tokens.kiosk2), ['Calendars', 'Anderson Family', 'Family tasks', 'Family board']);
    ok((await names(ADMIN_TOKEN)).includes('dayGLANCE'));
    ok((await names(h.tokens.kiosk1)).includes('Open to all'));
    const dg = await fetch(`${h.base}/caldav/calendars/dayglance/`, { method: 'PROPFIND', body: PROPFIND, headers: { authorization: basic(h.tokens.kiosk2), depth: '0' } });
    equal(dg.status, 404);
  });
});
