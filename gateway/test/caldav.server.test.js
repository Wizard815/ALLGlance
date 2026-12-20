// The /caldav events server: discovery, who sees which calendar, two-way events, and dayGLANCE.
// Home Assistant's own client library is checked by test/caldav_ha_check.py (same harness).
import { describe, it, before, after, beforeEach } from 'node:test';
import { equal, ok, match, doesNotMatch, deepEqual } from 'node:assert/strict';
import { startHarness, ADMIN_TOKEN } from '../test-support/caldavHarness.js';
import { describe as describeIcs, overlaps, repeatFromRrule, refusal, plainEvent } from '../src/caldav/ical.js';
import { parseXml, NS, find } from '../src/caldav/xml.js';
import { termMatches } from '../src/caldav/store.js';

const basic = (pw) => `Basic ${Buffer.from(`any:${pw}`).toString('base64')}`;
const PROPFIND_CALS = `<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop><d:displayname/><d:resourcetype/><cs:getctag/><d:current-user-privilege-set/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
const event = (uid, start = '20261224T180000', end = '20261224T200000', extra = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:test\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20261219T000000Z\r\nDTSTART;TZID=America/Detroit:${start}\r\nDTEND;TZID=America/Detroit:${end}\r\nSUMMARY:Event ${uid}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`;

describe('CalDAV /caldav', () => {
  let h; let req;
  before(async () => {
    h = await startHarness();
    req = (method, path, { token = ADMIN_TOKEN, body, headers = {} } = {}) => fetch(h.base + path, {
      method, body, headers: { ...(token ? { authorization: basic(token) } : {}), ...headers },
    });
  });
  after(() => h.srv.close());
  beforeEach(() => h.reset());

  it('asks for Basic without a login, and refuses a wrong token', async () => {
    const res = await req('PROPFIND', '/caldav/', { token: null });
    equal(res.status, 401);
    match(res.headers.get('www-authenticate'), /^Basic /);
    equal((await req('PROPFIND', '/caldav/', { token: 'alg_nope' })).status, 401);
  });

  it('discovery: root -> principal -> calendar home, as HA and DAVx5 walk it', async () => {
    const body = '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:current-user-principal/><c:calendar-home-set/></d:prop></d:propfind>';
    const res = await req('PROPFIND', '/caldav/', { body, headers: { depth: '0' } });
    equal(res.status, 207);
    const text = await res.text();
    match(text, /<d:current-user-principal><d:href>\/caldav\/principal\/<\/d:href>/);
    match(text, /<cal:calendar-home-set><d:href>\/caldav\/calendars\/<\/d:href>/);
    equal((await req('OPTIONS', '/caldav/')).headers.get('dav'), '1, 3, calendar-access');
  });

  it('each token lists only its calendars, with read-only shown in its privileges', async () => {
    const names = async (token) => [...(await (await req('PROPFIND', '/caldav/calendars/', { token, body: PROPFIND_CALS, headers: { depth: '1' } })).text()).matchAll(/<d:displayname>([^<]*)</g)].map((m) => m[1]);
    deepEqual(await names(ADMIN_TOKEN), ['Calendars', 'dayGLANCE', 'Anderson Household', 'Anderson Family', 'Household groceries', 'Family tasks', 'Family board']);
    deepEqual(await names(h.tokens.ha), ['Calendars', 'Anderson Household', 'Anderson Family', 'Household groceries', 'Family tasks', 'Family board']);
    deepEqual(await names(h.tokens.kiosk2), ['Calendars', 'Anderson Family', 'Family tasks', 'Family board']);
    const k2 = await (await req('PROPFIND', '/caldav/calendars/family/', { token: h.tokens.kiosk2, body: PROPFIND_CALS, headers: { depth: '0' } })).text();
    match(k2, /<d:read\/>/);
    doesNotMatch(k2, /<d:write\/>/);
    equal((await req('PROPFIND', '/caldav/calendars/household/', { token: h.tokens.kiosk2, body: PROPFIND_CALS, headers: { depth: '0' } })).status, 404);
  });

  it('PUT, GET with ETag, If-Match, If-None-Match, DELETE', async () => {
    const put = await req('PUT', '/caldav/calendars/household/a1.ics', { token: h.tokens.madi, body: event('a1'), headers: { 'content-type': 'text/calendar', 'if-none-match': '*' } });
    equal(put.status, 201);
    const etag = put.headers.get('etag');
    ok(etag);
    const got = await req('GET', '/caldav/calendars/household/a1.ics', { token: h.tokens.kiosk1 });
    equal(got.headers.get('etag'), etag);
    match(await got.text(), /SUMMARY:Event a1/);
    equal((await req('PUT', '/caldav/calendars/household/a1.ics', { token: h.tokens.madi, body: event('a1'), headers: { 'content-type': 'text/calendar', 'if-none-match': '*' } })).status, 412);
    equal((await req('PUT', '/caldav/calendars/household/a1.ics', { token: h.tokens.madi, body: event('a1'), headers: { 'content-type': 'text/calendar', 'if-match': '"old"' } })).status, 412);
    equal((await req('PUT', '/caldav/calendars/household/a1.ics', { token: h.tokens.wizard, body: event('a1', '20261224T190000', '20261224T210000'), headers: { 'content-type': 'text/calendar', 'if-match': etag } })).status, 204);
    equal((await req('DELETE', '/caldav/calendars/household/a1.ics', { token: h.tokens.kiosk1 })).status, 403);
    equal((await req('DELETE', '/caldav/calendars/household/a1.ics', { token: h.tokens.wizard })).status, 204);
    equal((await req('GET', '/caldav/calendars/household/a1.ics', { token: h.tokens.wizard })).status, 404);
  });

  it('refuses to-dos, a second copy of a UID, METHOD, and odd names', async () => {
    const todo = 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:t\r\nSUMMARY:x\r\nEND:VTODO\r\nEND:VCALENDAR\r\n';
    const r1 = await req('PUT', '/caldav/calendars/family/t.ics', { body: todo, headers: { 'content-type': 'text/calendar' } });
    equal(r1.status, 403);
    match(await r1.text(), /supported-calendar-component/);
    equal((await req('PUT', '/caldav/calendars/family/u1.ics', { body: event('same'), headers: { 'content-type': 'text/calendar' } })).status, 201);
    const dup = await req('PUT', '/caldav/calendars/family/u2.ics', { body: event('same'), headers: { 'content-type': 'text/calendar' } });
    equal(dup.status, 403);
    match(await dup.text(), /no-uid-conflict/);
    equal((await req('PUT', '/caldav/calendars/family/m.ics', { body: event('m').replace('VERSION:2.0', 'VERSION:2.0\r\nMETHOD:REQUEST'), headers: { 'content-type': 'text/calendar' } })).status, 403);
    equal((await req('PUT', '/caldav/calendars/family/..%2Fx.ics', { body: event('x'), headers: { 'content-type': 'text/calendar' } })).status, 404);
    equal((await req('PUT', '/caldav/calendars/family/.hidden', { body: event('y'), headers: { 'content-type': 'text/calendar' } })).status, 400);
  });

  it('to-do lists: VTODO only, kiosks write their own lists, UID and open-item filters', async () => {
    const todo = (uid, extra = '') => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:test\r\nBEGIN:VTODO\r\nUID:${uid}\r\nDTSTAMP:20261219T000000Z\r\nSUMMARY:Item ${uid}\r\n${extra}END:VTODO\r\nEND:VCALENDAR\r\n`;
    const comps = await (await req('PROPFIND', '/caldav/calendars/household-groceries/', { token: h.tokens.kiosk1, body: PROPFIND_CALS, headers: { depth: '0' } })).text();
    match(comps, /<cal:comp name="VTODO"\/>/);
    match(comps, /<d:write\/>/);
    equal((await req('PUT', '/caldav/calendars/household-groceries/milk.ics', { token: h.tokens.kiosk1, body: todo('milk'), headers: { 'content-type': 'text/calendar' } })).status, 201);
    equal((await req('PUT', '/caldav/calendars/household-groceries/done.ics', { token: h.tokens.kiosk1, body: todo('done', 'STATUS:COMPLETED\r\nCOMPLETED:20261219T100000Z\r\n'), headers: { 'content-type': 'text/calendar' } })).status, 201);
    equal((await req('PUT', '/caldav/calendars/household-groceries/ev.ics', { token: h.tokens.kiosk1, body: event('ev'), headers: { 'content-type': 'text/calendar' } })).status, 403);
    equal((await req('PUT', '/caldav/calendars/household-groceries/k2.ics', { token: h.tokens.kiosk2, body: todo('k2'), headers: { 'content-type': 'text/calendar' } })).status, 404);
    equal((await req('PUT', '/caldav/calendars/family-tasks/k2.ics', { token: h.tokens.kiosk2, body: todo('k2'), headers: { 'content-type': 'text/calendar' } })).status, 201);
    const q = (inner) => `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VTODO">${inner}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const byUid = await (await req('REPORT', '/caldav/calendars/household-groceries/', { token: h.tokens.kiosk1, body: q('<c:prop-filter name="UID"><c:text-match collation="i;octet">milk</c:text-match></c:prop-filter>'), headers: { depth: '1' } })).text();
    match(byUid, /milk\.ics/);
    doesNotMatch(byUid, /done\.ics/);
    const open = await (await req('REPORT', '/caldav/calendars/household-groceries/', { token: h.tokens.kiosk1, body: q('<c:prop-filter name="COMPLETED"><c:is-not-defined/></c:prop-filter><c:prop-filter name="STATUS"><c:text-match negate-condition="yes">COMPLETED</c:text-match></c:prop-filter>'), headers: { depth: '1' } })).text();
    match(open, /milk\.ics/);
    doesNotMatch(open, /done\.ics/);
    const asEvents = await (await req('REPORT', '/caldav/calendars/household-groceries/', { token: h.tokens.kiosk1, body: q('').replace('name="VTODO"', 'name="VEVENT"'), headers: { depth: '1' } })).text();
    doesNotMatch(asEvents, /milk\.ics/);
    match(await (await req('GET', '/caldav/calendars/household-groceries/', { token: h.tokens.kiosk1 })).text(), /BEGIN:VTODO[\s\S]*SUMMARY:Item milk/);
    equal((await req('DELETE', '/caldav/calendars/household-groceries/milk.ics', { token: h.tokens.kiosk1 })).status, 204);
  });

  it('propose: a kiosk change waits, write approves or denies, every change is logged and can be undone', async () => {
    const api = (method, path, { token = h.tokens.ha, body } = {}) => fetch(`${h.base}/api/allglance/caldav${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    }).then(async (r) => ({ status: r.status, json: await r.json() }));
    const ct = { 'content-type': 'text/calendar' };
    // kiosk 2 may only propose on the Family board: the add answers 201 but is not there yet.
    const priv = await (await req('PROPFIND', '/caldav/calendars/family-board/', { token: h.tokens.kiosk2, body: PROPFIND_CALS, headers: { depth: '0' } })).text();
    match(priv, /<d:write\/>/);
    equal((await req('PUT', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.kiosk2, body: event('bbq'), headers: ct })).status, 201);
    equal((await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.kiosk2 })).status, 404);
    // Only tokens with write on that calendar see its queue (kiosk 2 writes only its to-do list).
    equal((await api('GET', '/pending', { token: h.tokens.kiosk2 })).json.count, 0);
    let q = await api('GET', '/pending');
    equal(q.json.count, 1);
    equal(q.json.pending[0].summary, 'Event bbq');
    equal(q.json.pending[0].by, 'kiosk-2');
    equal(q.json.pending[0].kind, 'add');
    equal((await api('POST', `/pending/${q.json.pending[0].id}/approve`, { token: h.tokens.kiosk2 })).status, 403);
    const ok1 = await api('POST', `/pending/${q.json.pending[0].id}/approve`);
    equal(ok1.status, 200);
    equal(ok1.json.change.approved_by, 'ha');
    equal((await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.kiosk2 })).status, 200);
    // A proposed edit, then denied: nothing changes, the deny is logged.
    await req('PUT', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.kiosk2, body: event('bbq').replace('SUMMARY:Event bbq', 'SUMMARY:Moved bbq'), headers: ct });
    q = await api('GET', '/pending');
    equal(q.json.pending[0].kind, 'edit');
    equal((await api('POST', `/pending/${q.json.pending[0].id}/deny`)).status, 200);
    match(await (await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).text(), /SUMMARY:Event bbq/);
    // A direct edit by a write token, then undo, then undo the undo.
    equal((await req('PUT', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.wizard, body: event('bbq').replace('SUMMARY:Event bbq', 'SUMMARY:Wizard bbq'), headers: ct })).status, 204);
    let log = (await api('GET', '/log?calendar=family-board')).json.log;
    deepEqual(log.map((e) => e.kind), ['edit', 'deny', 'add']);
    equal(log[0].by, 'wizard');
    const undo = await api('POST', `/log/${log[0].id}/undo`);
    equal(undo.status, 200);
    match(await (await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).text(), /SUMMARY:Event bbq/);
    equal((await api('POST', `/log/${log[0].id}/undo`)).status, 409); // already undone: the event moved on
    equal((await api('POST', `/log/${undo.json.change.id}/undo`)).status, 200);
    match(await (await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).text(), /SUMMARY:Wizard bbq/);
    // A proposed delete waits too; approving an outdated proposal is refused.
    equal((await req('DELETE', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.kiosk2 })).status, 204);
    equal((await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).status, 200);
    const del = (await api('GET', '/pending')).json.pending[0];
    equal(del.kind, 'delete');
    await req('PUT', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.wizard, body: event('bbq'), headers: ct });
    equal((await api('POST', `/pending/${del.id}/approve`)).status, 409);
    equal((await api('POST', `/pending/${del.id}/deny`)).status, 200);
    // Move to another calendar keeps the UID (one event, no copy), and can be undone.
    const mv = await api('POST', '/events/family-board/bbq/move', { body: { to: 'family' } });
    equal(mv.status, 200);
    equal((await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).status, 404);
    match(await (await req('GET', '/caldav/calendars/family/bbq.ics', { token: h.tokens.ha })).text(), /UID:bbq/);
    equal((await api('POST', '/events/family-board/bbq/move', { body: { to: 'family' } })).status, 404);
    equal((await api('POST', '/events/family/bbq/move', { body: { to: 'household-groceries' } })).status, 400);
    equal((await api('POST', `/log/${mv.json.change.id}/undo`)).status, 200);
    equal((await req('GET', '/caldav/calendars/family-board/bbq.ics', { token: h.tokens.ha })).status, 200);
    equal((await req('GET', '/caldav/calendars/family/bbq.ics', { token: h.tokens.ha })).status, 404);
    // kiosk 2 cannot move or undo.
    equal((await api('POST', '/events/family-board/bbq/move', { token: h.tokens.kiosk2, body: { to: 'family' } })).status, 403);
  });

  it('calendar-query with a time-range, and multiget', async () => {
    await req('PUT', '/caldav/calendars/family/in.ics', { body: event('in', '20261224T180000', '20261224T200000'), headers: { 'content-type': 'text/calendar' } });
    await req('PUT', '/caldav/calendars/family/out.ics', { body: event('out', '20270301T180000', '20270301T200000'), headers: { 'content-type': 'text/calendar' } });
    await req('PUT', '/caldav/calendars/family/rep.ics', { body: event('rep', '20261101T080000', '20261101T090000', 'RRULE:FREQ=WEEKLY\r\n'), headers: { 'content-type': 'text/calendar' } });
    const q = `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="20261220T000000Z" end="20261231T000000Z"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
    const text = await (await req('REPORT', '/caldav/calendars/family/', { body: q, headers: { depth: '1' } })).text();
    match(text, /family\/in\.ics/);
    match(text, /family\/rep\.ics/);
    doesNotMatch(text, /family\/out\.ics/);
    match(text, /SUMMARY:Event in/);
    const mg = `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><d:href>/caldav/calendars/family/out.ics</d:href><d:href>/caldav/calendars/family/gone.ics</d:href></c:calendar-multiget>`;
    const mt = await (await req('REPORT', '/caldav/calendars/family/', { body: mg })).text();
    match(mt, /SUMMARY:Event out/);
    match(mt, /gone\.ics<\/d:href><d:status>HTTP\/1.1 404/);
  });

  it('GET on a calendar is the whole calendar as one .ics (subscriptions, Remote Calendar)', async () => {
    await req('PUT', '/caldav/calendars/family/g1.ics', { body: event('g1'), headers: { 'content-type': 'text/calendar' } });
    const res = await req('GET', '/caldav/calendars/family/', { token: h.tokens.kiosk2 });
    equal(res.status, 200);
    match(res.headers.get('content-type'), /text\/calendar/);
    const text = await res.text();
    match(text, /^BEGIN:VCALENDAR\r\n/);
    match(text, /X-WR-CALNAME:Anderson Family/);
    match(text, /UID:g1\r\n/);
    equal(text.match(/BEGIN:VEVENT/g).length, text.match(/END:VEVENT/g).length);
  });

  it('dayGLANCE: person and admin tokens only; private items stay with their owner', async () => {
    const body = '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>';
    equal((await req('PROPFIND', '/caldav/calendars/dayglance/', { token: h.tokens.kiosk1, body, headers: { depth: '1' } })).status, 404);
    const wiz = await (await req('GET', '/caldav/calendars/dayglance/', { token: h.tokens.wizard })).text();
    const madi = await (await req('GET', '/caldav/calendars/dayglance/', { token: h.tokens.madi })).text();
    match(wiz, /Dentist/);
    doesNotMatch(madi, /Dentist/);
    match(madi, /Lunch with Madi/);
  });

  it('dayGLANCE: a new event is created, an edit becomes rename/move/resize, repeats stay read-only', async () => {
    const created = await req('PUT', '/caldav/calendars/dayglance/client-uuid.ics', { token: h.tokens.wizard, body: event('c1', '20261228T100000', '20261228T104500'), headers: { 'content-type': 'text/calendar', 'if-none-match': '*' } });
    equal(created.status, 201);
    const call = h.calls.find((c) => c.name === 'dayglance_create_task');
    equal(call.args.start, '2026-12-28 10:00');
    equal(call.args.duration_minutes, 45);
    equal(call.args.assignee_id, 'u-wiz');
    // The client's own address keeps working for the new event.
    const got = await req('GET', '/caldav/calendars/dayglance/client-uuid.ics', { token: h.tokens.wizard });
    equal(got.status, 200);
    const etag = got.headers.get('etag');
    const moved = (await got.text()).replace('SUMMARY:Event c1', 'SUMMARY:Renamed').replace(/DTSTART;TZID=America\/Detroit:20261228T100000/, 'DTSTART;TZID=America/Detroit:20261229T110000').replace(/DTEND;TZID=America\/Detroit:20261228T104500/, 'DTEND;TZID=America/Detroit:20261229T123000');
    equal((await req('PUT', '/caldav/calendars/dayglance/client-uuid.ics', { token: h.tokens.wizard, body: moved, headers: { 'content-type': 'text/calendar', 'if-match': etag } })).status, 204);
    const names = h.calls.map((c) => c.name);
    ok(names.includes('dayglance_update_task'));
    deepEqual(h.calls.find((c) => c.name === 'dayglance_move_block').args.new_start, '2026-12-29 11:00');
    equal(h.calls.find((c) => c.name === 'dayglance_resize_block').args.duration_minutes, 90);
    // A day of a repeating series cannot be changed or deleted here.
    const list = await (await req('PROPFIND', '/caldav/calendars/dayglance/', { token: h.tokens.wizard, body: '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>', headers: { depth: '1' } })).text();
    const rec = /dayglance\/(recurring-s1-[^<]+\.ics)/.exec(list)[1];
    equal((await req('PUT', `/caldav/calendars/dayglance/${rec}`, { token: h.tokens.wizard, body: event('x'), headers: { 'content-type': 'text/calendar' } })).status, 403);
    equal((await req('DELETE', '/caldav/calendars/dayglance/client-uuid.ics', { token: h.tokens.wizard })).status, 403);
  });

  it('dayGLANCE: a weekly RRULE becomes a dayGLANCE repeat; an unkeepable rule saves nothing', async () => {
    equal((await req('PUT', '/caldav/calendars/dayglance/r.ics', { token: h.tokens.wizard, body: event('r', '20261228T100000', '20261228T103000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20270301T000000Z\r\n'), headers: { 'content-type': 'text/calendar' } })).status, 201);
    deepEqual(h.calls.at(-1).args.repeat, { frequency: 'weekly', days_of_week: ['mon', 'wed'], until: '2027-03-01' });
    const n = h.calls.length;
    const bad = await req('PUT', '/caldav/calendars/dayglance/r2.ics', { token: h.tokens.wizard, body: event('r2', '20261228T100000', '20261228T103000', 'RRULE:FREQ=WEEKLY;INTERVAL=3\r\n'), headers: { 'content-type': 'text/calendar' } });
    equal(bad.status, 403);
    equal(h.calls.length, n);
  });
});

describe('CalDAV helpers', () => {
  it('reads times across zones and DST, all-day as local days', () => {
    const info = describeIcs(event('z', '20260705T120000', '20260705T130000'));
    equal(new Date(info.events[0].start).toISOString(), '2026-07-05T16:00:00.000Z');
    const winter = describeIcs(event('w', '20261224T120000', '20261224T130000'));
    equal(new Date(winter.events[0].start).toISOString(), '2026-12-24T17:00:00.000Z');
    const allDay = describeIcs('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTART;VALUE=DATE:20261225\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', 'America/Detroit');
    ok(overlaps(allDay, Date.UTC(2026, 11, 25, 12), Date.UTC(2026, 11, 25, 13)));
    ok(!overlaps(allDay, Date.UTC(2026, 11, 26, 12), Date.UTC(2026, 11, 27)));
  });

  it('a series with UNTIL ends; without it, it stays open', () => {
    const until = describeIcs(event('u', '20260101T080000', '20260101T090000', 'RRULE:FREQ=DAILY;UNTIL=20260110T000000Z\r\n'));
    ok(!overlaps(until, Date.UTC(2026, 5, 1), Date.UTC(2026, 5, 2)));
    const open = describeIcs(event('o', '20260101T080000', '20260101T090000', 'RRULE:FREQ=DAILY;COUNT=5\r\n'));
    ok(overlaps(open, Date.UTC(2026, 5, 1), Date.UTC(2026, 5, 2)));
  });

  it('RRULE to dayGLANCE repeat', () => {
    deepEqual(repeatFromRrule('FREQ=WEEKLY;INTERVAL=2;BYDAY=FR'), { repeat: { frequency: 'biweekly', days_of_week: ['fri'] } });
    deepEqual(repeatFromRrule('FREQ=MONTHLY;BYDAY=2TU'), { repeat: { frequency: 'monthly', nth_weekday: { week: 2, day: 'tue' } } });
    deepEqual(repeatFromRrule('FREQ=YEARLY;COUNT=3'), { repeat: { frequency: 'yearly', count: 3 } });
    ok(repeatFromRrule('FREQ=HOURLY').error);
    ok(repeatFromRrule('FREQ=DAILY;BYHOUR=3').error);
  });

  it('plainEvent reads Outlook-style zone names as the gateway zone, and folded text', () => {
    const ev = plainEvent('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nDTSTART;TZID="Eastern Standard Time":20261224T180000\r\nDURATION:PT1H30M\r\nSUMMARY:Long\r\n  title\\, folded\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n', 'America/Detroit');
    equal(ev.title, 'Long title, folded');
    equal(ev.time, '18:00');
    equal(ev.minutes, 90);
    ok(refusal('nonsense'));
  });

  it('XML: prefixes resolve to namespaces', () => {
    const root = parseXml('<?xml version="1.0"?><A:propfind xmlns:A="DAV:"><A:prop><B:getctag xmlns:B="http://calendarserver.org/ns/"/></A:prop></A:propfind>');
    equal(root.ns, NS.DAV);
    ok(find(root, NS.CS, 'getctag'));
  });

  it('access terms', () => {
    const person = { kind: 'person', name: 'madi', ids: ['u-madi'] };
    ok(termMatches('madi', person));
    ok(termMatches('owner:u-madi', person));
    ok(termMatches('person', person));
    ok(!termMatches('household', person));
    ok(!termMatches('kiosk-1', person));
  });
});

describe('scripts/calendars.mjs', async () => {
  const { run, splitIcs } = await import('../scripts/calendars.mjs');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  // The shape of Home Assistant's local calendar file (.storage/local_calendar.<name>.ics).
  const HA_FILE = 'BEGIN:VCALENDAR\r\nPRODID:-//homeassistant.io//local_calendar 1.0//EN\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:America/Detroit\r\nBEGIN:STANDARD\r\nDTSTART:19701101T020000\r\nTZOFFSETFROM:-0400\r\nTZOFFSETTO:-0500\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nDTSTAMP:20261201T000000Z\r\nUID:aaa-1\r\nDTSTART;TZID=America/Detroit:20261224T170000\r\nDTEND;TZID=America/Detroit:20261224T200000\r\nSUMMARY:Christmas Eve dinner\r\nRRULE:FREQ=YEARLY\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTAMP:20261201T000000Z\r\nUID:aaa-1\r\nRECURRENCE-ID;TZID=America/Detroit:20271224T170000\r\nDTSTART;TZID=America/Detroit:20271224T180000\r\nDTEND;TZID=America/Detroit:20271224T210000\r\nSUMMARY:Christmas Eve dinner (late)\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nDTSTAMP:20261201T000000Z\r\nUID:bbb-2\r\nDTSTART;VALUE=DATE:20261231\r\nDTEND;VALUE=DATE:20270101\r\nSUMMARY:New Years Eve\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n';

  it('splits a calendar into one object per UID, keeping overrides and zones together', () => {
    const objs = splitIcs(HA_FILE);
    equal(objs.length, 2);
    const a = objs.find((o) => o.uid === 'aaa-1');
    equal(a.body.match(/BEGIN:VEVENT/g).length, 2);
    match(a.body, /BEGIN:VTIMEZONE/);
    doesNotMatch(objs.find((o) => o.uid === 'bbb-2').body, /VTIMEZONE/);
    ok(objs.every((o) => refusal(o.body) === null));
  });

  it('add, allow, import twice (no duplicates), list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cals-'));
    const file = join(dir, 'ha.ics');
    writeFileSync(file, HA_FILE);
    const out = [];
    const log = (m) => out.push(m);
    equal(await run(['add', 'family', '--name', 'Anderson Family', '--write', 'wizard', '--dir', dir], { log }), 0);
    equal(await run(['allow', 'family', 'read', 'kiosk-2', '--dir', dir], { log }), 0);
    equal(await run(['import', 'family', file, '--dir', dir], { log }), 0);
    equal(await run(['import', 'family', file, '--dir', dir], { log }), 0);
    match(out.join('\n'), /Imported 2 event/);
    match(out.join('\n'), /Imported 0 event\(s\) into family, skipped 2/);
    await run(['list', '--dir', dir], { log });
    match(out.at(-1), /family .*read: kiosk-2 {2}write: wizard {2}\(2 events\)/);
    await assertRejects(() => run(['add', 'dayglance', '--dir', dir], { log }));
    await assertRejects(() => run(['set', 'family', '--kind', 'todo', '--dir', dir], { log }));
    // An HA Local To-do file (.storage/local_todo.<name>.ics) goes into a --kind todo list.
    const todoFile = join(dir, 'todo.ics');
    writeFileSync(todoFile, 'BEGIN:VCALENDAR\r\nPRODID:-//homeassistant.io//local_todo 2.0//EN\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nDTSTAMP:20261201T000000Z\r\nUID:t-1\r\nCREATED:20261201T000000Z\r\nSUMMARY:Bread\r\nSTATUS:NEEDS-ACTION\r\nEND:VTODO\r\nBEGIN:VTODO\r\nDTSTAMP:20261201T000000Z\r\nUID:t-2\r\nSUMMARY:Butter\r\nSTATUS:COMPLETED\r\nEND:VTODO\r\nEND:VCALENDAR\r\n');
    equal(await run(['add', 'groceries', '--kind', 'todo', '--write', 'kiosk-2', '--dir', dir], { log }), 0);
    equal(await run(['import', 'groceries', todoFile, '--dir', dir], { log }), 0);
    match(out.at(-1), /Imported 2 to-do/);
    equal(await run(['import', 'groceries', file, '--dir', dir], { log }), 0);
    match(out.at(-1), /Imported 0 to-do\(s\) into groceries, skipped 2/);
  });
});

async function assertRejects(fn) {
  try { await fn(); } catch { return; }
  throw new Error('expected a refusal');
}

describe('CalDAV start-up', () => {
  it('starting needs no writable data folder (the log and queue are made on the first write)', async () => {
    const { createCaldavServer } = await import('../src/caldav/server.js');
    const { existsSync } = await import('node:fs');
    const dir = `/proc/allglance-no-such-dir-${process.pid}`;
    createCaldavServer({ dir, resolveScope: () => null });
    ok(!existsSync(dir));
  });
});
