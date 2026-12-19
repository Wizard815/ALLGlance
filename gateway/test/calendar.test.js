// The .ics calendar feed (Home Assistant Remote Calendar, ICSx5) and Basic auth for it.
import { describe, it, before, after } from 'node:test';
import { equal, ok, match, doesNotMatch } from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { buildIcs } from '../src/ics.js';
import { Gateway } from '../src/gateway.js';
import { issueToken, TokenStore, authenticate } from '../src/access.js';

const BLOCKS = [
  { id: 'recurring-s1-2026-12-17', series_id: 's1', title: 'Recycling', date: '2026-12-17', start_time: '10:00', duration_minutes: 30, owner_id: null },
  { id: 'recurring-s2-2026-12-17', series_id: 's2', title: 'Family dinner', date: '2026-12-17', start_time: '18:00', duration_minutes: 120, owner_id: null },
  { id: 'late', title: 'Late one; with, commas', date: '2026-12-18', start_time: '23:30', duration_minutes: 60, owner_id: null },
  { id: 'day', title: 'Holiday', date: '2026-12-25', all_day: true, owner_id: null },
  { id: 'mine', title: 'Dentist #private', date: '2026-12-21', start_time: '09:00', duration_minutes: 30, owner_id: '2', assignee_id: '2' },
];

describe('buildIcs', () => {
  const ics = buildIcs(BLOCKS, { timezone: 'America/Detroit', now: Date.UTC(2026, 11, 19, 16, 0) });
  const lines = ics.split('\r\n');

  it('is a calendar with one event per block, CRLF lines of at most 75 octets', () => {
    equal(lines[0], 'BEGIN:VCALENDAR');
    equal(lines.at(-2), 'END:VCALENDAR');
    equal(lines.filter((l) => l === 'BEGIN:VEVENT').length, BLOCKS.length);
    ok(lines.every((l) => Buffer.byteLength(l) <= 75));
    doesNotMatch(ics.replace(/\r\n/g, ''), /\n/);
  });

  it('timed events carry the zone and their length; an evening one ends at 8 PM', () => {
    match(ics, /SUMMARY:Family dinner\r\nDTSTART;TZID=America\/Detroit:20261217T180000\r\nDTEND;TZID=America\/Detroit:20261217T200000/);
    match(ics, /DTSTART;TZID=America\/Detroit:20261218T233000\r\nDTEND;TZID=America\/Detroit:20261219T003000/);
  });

  it('all-day events are dates; text is escaped; a bad zone falls back to UTC', () => {
    match(ics, /DTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261226/);
    match(ics, /SUMMARY:Late one\\; with\\, commas/);
    match(buildIcs(BLOCKS.slice(0, 1), { timezone: 'x;y' }), /TZID=UTC:/);
  });

  it('long titles fold and unfold back to the same text', () => {
    const title = 'Á'.repeat(80);
    const out = buildIcs([{ id: 'l', title, date: '2026-12-20', start_time: '08:00' }]);
    ok(out.split('\r\n').every((l) => Buffer.byteLength(l) <= 75));
    match(out.replace(/\r\n /g, ''), new RegExp(`SUMMARY:${title}`));
  });
});

describe('GET /api/allglance/calendar.ics', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ics-'));
  const file = join(dir, 'tokens.json');
  const { token: sam } = issueToken(file, { kind: 'person', name: 'sam', owner_id: '2' });
  const { token: house } = issueToken(file, { kind: 'household', name: 'kitchen' });
  let srv; let url; let asked;
  before(async () => {
    const gw = new Gateway();
    const day = gw.adapter('dayglance');
    day.readRange = async (from, to) => { asked = { from, to }; return { timezone: 'America/Detroit', blocks: BLOCKS }; };
    const app = express();
    app.use('/api/allglance', authenticate({ adminToken: 'admin-secret-123', store: new TokenStore(file) }));
    gw.registerRoutes(app);
    srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    url = `http://127.0.0.1:${srv.address().port}/api/allglance/calendar.ics`;
  });
  after(() => srv.close());
  const basic = (pw) => `Basic ${Buffer.from(`ha:${pw}`).toString('base64')}`;

  it('without a login it asks for Basic, so Home Assistant shows its username/password step', async () => {
    const res = await fetch(url);
    equal(res.status, 401);
    match(res.headers.get('www-authenticate') ?? '', /^Basic /);
  });

  it('Basic with the token as the password works, as text/calendar, 30 days back and a year ahead', async () => {
    const res = await fetch(url, { headers: { authorization: basic('admin-secret-123') } });
    equal(res.status, 200);
    match(res.headers.get('content-type'), /text\/calendar/);
    const body = await res.text();
    match(body, /SUMMARY:Recycling/);
    const span = (Date.parse(asked.to) - Date.parse(asked.from)) / 86400000;
    equal(span, 395);
  });

  it('a wrong password is refused', async () => {
    equal((await fetch(url, { headers: { authorization: basic('nope') } })).status, 401);
  });

  it('a person token sees their own private item; the household token does not', async () => {
    const mine = await (await fetch(url, { headers: { authorization: basic(sam) } })).text();
    const kitchen = await (await fetch(url, { headers: { authorization: `Bearer ${house}` } })).text();
    match(mine, /Dentist/);
    doesNotMatch(kitchen, /Dentist/);
    match(kitchen, /Family dinner/);
  });

  it('days and past are clamped to at most 400 days in all', async () => {
    await fetch(`${url}?days=5000&past=999`, { headers: { authorization: basic('admin-secret-123') } });
    ok((Date.parse(asked.to) - Date.parse(asked.from)) / 86400000 <= 399);
  });
});

describe('dayGLANCE update answers', () => {
  it('marking done does not call the task "(untitled)"', async () => {
    const gw = new Gateway();
    const day = gw.adapter('dayglance');
    day.setTransport({ read: async () => ({ tasks: [], blocks: [] }), call: async () => ({ task_id: 'x', completed: true }) });
    const { task } = await gw.updateTask('dayglance', 'recurring-s1-2026-12-24', { done: true });
    equal(task.completed, true);
    equal(task.title, null);
  });
});
