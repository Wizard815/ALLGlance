// The gateway's own CalDAV server for EVENTS, at /caldav (RFC 4791). /dav stays Vikunja's
// CalDAV for to-dos; this one holds calendars:
//
//   /caldav/calendars/dayglance/   the dayGLANCE planner (repeats expanded into their days).
//                                  New events and edits go into dayGLANCE through its MCP;
//                                  repeating occurrences and imported events are read-only here.
//   /caldav/calendars/<id>/        the gateway's own calendars (Household, Family …), kept as
//                                  .ics files on the data volume (store.js), fully two-way.
//
// Sign in with HTTP Basic: any username, a gateway token as the password (the admin token, or a
// household, person or guest alg_ token). Which calendars a token sees and may change is set per
// calendar (scripts/calendars.mjs). Inside dayGLANCE the usual private rules hold (#private).
//
// Home Assistant's CalDAV integration (python caldav), DAVx5, Thunderbird and Apple Calendar
// discover it from the /caldav/ address: current-user-principal -> calendar-home-set ->
// the calendars. GET on a calendar returns the whole calendar as one .ics, for subscriptions.

import { createHash } from 'node:crypto';
import { NS, parseXml, kid, kids, find, tag, esc, multistatus, response, statusResponse, errorBody } from './xml.js';
import { CalendarStore, HrefMap, access, termMatches, OBJECT_RE, MAX_OBJECT } from './store.js';
import { describe, overlaps, parseUtc, refusal, plainEvent, repeatFromRrule, components, unfold, propsMatch } from './ical.js';
import { blockObject } from '../ics.js';
import { ChangeLog, Pending } from './changes.js';
import { todoLists } from './lists.js';

export const DAYGLANCE_ID = 'dayglance';
const DAY_MS = 86400000;

const ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, REPORT';

/** The one component a calendar keeps: VEVENT for event calendars, VTODO for to-do lists. */
export const compOf = (cal) => (cal?.kind === 'todo' ? 'VTODO' : 'VEVENT');

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined && typeof req.body === 'string') return resolve(req.body);
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function send(res, status, body = '', type = 'text/plain; charset=utf-8', extra = {}) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) res.setHeader(k, v);
  if (body !== null && body !== '') res.setHeader('content-type', type);
  res.end(body);
}

const xml = (res, status, body, extra) => send(res, status, body, 'application/xml; charset=utf-8', extra);

/** Matches an ETag list from If-Match / If-None-Match. */
const etagIn = (header, etag) => String(header ?? '').split(',').map((s) => s.trim().replace(/^W\//, '')).some((t) => t === '*' || t === etag);

/** The props a PROPFIND asks for: { all: true } or [[ns, name], ...]. */
function requested(body) {
  if (!body.trim()) return { all: true };
  const root = parseXml(body);
  if (!root || root.ns !== NS.DAV || root.name !== 'propfind') throw Object.assign(new Error('not a propfind'), { status: 400 });
  if (kid(root, NS.DAV, 'allprop')) return { all: true };
  if (kid(root, NS.DAV, 'propname')) return { all: true, names: true };
  const prop = kid(root, NS.DAV, 'prop');
  return { list: kids(prop).map((p) => [p.ns, p.name]) };
}

const PRIV_READ = '<d:privilege><d:read/></d:privilege><d:privilege><d:read-current-user-privilege-set/></d:privilege>';
const PRIV_WRITE = '<d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege><d:privilege><d:write-properties/></d:privilege><d:privilege><d:bind/></d:privilege><d:privilege><d:unbind/></d:privilege>';

export function createCaldavServer({
  dir,
  gateway = null,
  resolveScope,
  timeZone = () => process.env.TZ || 'UTC',
  dayglanceAccess = { read: ['person'], write: ['person'] },
  prefix = '/caldav',
  cacheMs = 60000,
  pastDays = 30,
  aheadDays = 365,
} = {}) {
  const store = new CalendarStore(dir, { timeZone: timeZone() });
  const hrefs = new HrefMap(`${dir}/dayglance-hrefs.json`);
  const cache = new Map(); // scope key -> { at, objects }
  const log = new ChangeLog(dir);
  const pending = new Pending(dir);
  const who = (scope) => (scope.kind === 'admin' ? 'admin' : String(scope.name ?? scope.kind));

  const zone = () => timeZone();
  const dayglanceOn = () => Boolean(gateway?.has?.('dayglance'));
  const dayCal = () => ({ id: DAYGLANCE_ID, name: 'dayGLANCE', description: 'Wizard\'s dayGLANCE planner (repeats shown as their days).', color: '#3a7bd5', read: dayglanceAccess.read ?? [], write: dayglanceAccess.write ?? [] });

  /** Calendars this scope may read, with its rights. */
  function visible(scope) {
    const out = [];
    // dayGLANCE is Wizard's own planner: never a guest's, whatever its access terms say.
    if (dayglanceOn() && scope.kind !== 'guest') { const a = access(dayCal(), scope); if (a.read) out.push({ cal: dayCal(), ...a, builtin: true }); }
    for (const c of store.calendars()) { const a = access(c, scope); if (a.read) out.push({ cal: c, ...a, builtin: false }); }
    return out;
  }

  const scopeKey = (s) => `${s.kind}:${s.name ?? ''}`;
  const nameForBlock = (id) => {
    const mapped = hrefs.nameFor(String(id));
    if (mapped) return mapped;
    const plain = `${String(id)}.ics`;
    return OBJECT_RE.test(plain) ? plain : `b64-${Buffer.from(String(id)).toString('base64url')}.ics`;
  };

  /** dayGLANCE blocks as CalDAV objects for this scope (cached briefly). */
  async function dayObjects(scope) {
    const key = scopeKey(scope);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.objects;
    const now = Date.now();
    const from = new Date(now - pastDays * DAY_MS).toISOString().slice(0, 10);
    const to = new Date(now + aheadDays * DAY_MS).toISOString().slice(0, 10);
    const { timezone, blocks } = await gateway.as(scope).readRange(from, to);
    const tz = timezone || zone();
    const objects = [];
    const seen = new Set();
    for (const b of blocks) {
      const id = String(b.id ?? '');
      if (!id || seen.has(id)) continue; // a block past midnight shows on two days: once is enough
      seen.add(id);
      const text = blockObject(b, { timezone: tz });
      if (!text) continue;
      objects.push({
        name: nameForBlock(id), id, block: b, text,
        etag: `"${createHash('sha256').update(text).digest('hex').slice(0, 32)}"`,
        size: Buffer.byteLength(text), mtime: null, info: describe(text, tz),
        readOnly: Boolean(b.read_only || b.series_id || b.type === 'calendar_event' || b.type === 'device_calendar_event'),
      });
    }
    cache.set(key, { at: Date.now(), objects });
    return objects;
  }

  const forget = () => cache.clear();

  async function objectsOf(entry, scope) {
    return entry.builtin ? dayObjects(scope) : store.list(entry.cal.id);
  }

  async function objectOf(entry, scope, name) {
    if (entry.builtin) return (await dayObjects(scope)).find((o) => o.name === name) ?? null;
    return store.get(entry.cal.id, name);
  }

  async function ctagOf(entry, scope) {
    if (!entry.builtin) return store.ctag(entry.cal.id);
    return createHash('sha256').update((await dayObjects(scope)).map((o) => o.name + o.etag).join('|')).digest('hex').slice(0, 32);
  }

  const href = (...parts) => `${prefix}/${parts.map((p) => encodeURIComponent(p)).join('/')}${parts.length && !String(parts.at(-1)).endsWith('.ics') ? '/' : ''}`;
  const principalHref = () => `${prefix}/principal/`;
  const homeHref = () => `${prefix}/calendars/`;

  /** Props for a resource kind. Returns [found xml[], missing [ns,name][]]. */
  async function props(kind, want, ctx) {
    const all = {};
    const set = (ns, name, inner) => { all[`${ns}|${name}`] = tag(ns, name, inner); };
    set(NS.DAV, 'current-user-principal', `<d:href>${esc(principalHref())}</d:href>`);
    set(NS.DAV, 'principal-collection-set', `<d:href>${esc(prefix + '/')}</d:href>`);
    if (kind === 'root') {
      set(NS.DAV, 'resourcetype', '<d:collection/>');
      set(NS.DAV, 'displayname', 'ALLGlance');
      set(NS.CAL, 'calendar-home-set', `<d:href>${esc(homeHref())}</d:href>`);
    } else if (kind === 'principal') {
      set(NS.DAV, 'resourcetype', '<d:collection/><d:principal/>');
      set(NS.DAV, 'displayname', ctx.scope.name ?? (ctx.scope.kind === 'admin' ? 'admin' : ctx.scope.kind));
      set(NS.DAV, 'principal-URL', `<d:href>${esc(principalHref())}</d:href>`);
      set(NS.CAL, 'calendar-home-set', `<d:href>${esc(homeHref())}</d:href>`);
      set(NS.CAL, 'calendar-user-address-set', '');
    } else if (kind === 'home') {
      set(NS.DAV, 'resourcetype', '<d:collection/>');
      set(NS.DAV, 'displayname', 'Calendars');
      set(NS.DAV, 'owner', `<d:href>${esc(principalHref())}</d:href>`);
      set(NS.DAV, 'current-user-privilege-set', PRIV_READ);
    } else if (kind === 'calendar') {
      const { entry } = ctx;
      const ctag = await ctagOf(entry, ctx.scope);
      set(NS.DAV, 'resourcetype', '<d:collection/><cal:calendar/>');
      set(NS.DAV, 'displayname', esc(entry.cal.name || entry.cal.id));
      set(NS.DAV, 'owner', `<d:href>${esc(principalHref())}</d:href>`);
      set(NS.CAL, 'calendar-description', esc(entry.cal.description ?? ''));
      set(NS.CAL, 'supported-calendar-component-set', `<cal:comp name="${compOf(entry.cal)}"/>`);
      set(NS.CAL, 'supported-calendar-data', '<cal:calendar-data content-type="text/calendar" version="2.0"/>');
      set(NS.CAL, 'max-resource-size', String(MAX_OBJECT));
      if (entry.cal.color) set(NS.APPLE, 'calendar-color', esc(entry.cal.color));
      set(NS.CS, 'getctag', ctag);
      set(NS.DAV, 'getetag', `"${ctag}"`);
      // A propose token may send changes (they wait for approval), so apps must not grey it out.
      set(NS.DAV, 'current-user-privilege-set', PRIV_READ + (entry.write || entry.propose ? PRIV_WRITE : ''));
      set(NS.DAV, 'supported-report-set', ['calendar-query', 'calendar-multiget'].map((r) => `<d:supported-report><d:report><cal:${r}/></d:report></d:supported-report>`).join(''));
    } else if (kind === 'object') {
      const { obj, withData } = ctx;
      set(NS.DAV, 'resourcetype', '');
      set(NS.DAV, 'getetag', esc(obj.etag));
      set(NS.DAV, 'getcontenttype', `text/calendar; charset=utf-8; component=${obj.info?.types?.includes('VTODO') ? 'vtodo' : 'vevent'}`);
      set(NS.DAV, 'getcontentlength', String(obj.size));
      if (obj.mtime) set(NS.DAV, 'getlastmodified', obj.mtime.toUTCString());
      if (withData) set(NS.CAL, 'calendar-data', esc(obj.text));
    }
    if (want.all) {
      // allprop: everything except calendar-data (RFC 4791 9.6), which must be asked for.
      return [Object.entries(all).filter(([k]) => !k.endsWith('|calendar-data')).map(([, v]) => v), []];
    }
    const found = []; const missing = [];
    for (const [ns, name] of want.list) {
      const v = all[`${ns}|${name}`];
      if (v !== undefined) found.push(v);
      else if (kind === 'object' && ns === NS.CAL && name === 'calendar-data') found.push(tag(NS.CAL, 'calendar-data', esc(ctx.obj.text)));
      else missing.push([ns, name]);
    }
    return [found, missing];
  }

  /** Path -> { kind, id?, name? } or null. */
  function route(pathname) {
    const rest = pathname.slice(prefix.length).split('/').filter(Boolean).map((p) => { try { return decodeURIComponent(p); } catch { return '\u0000'; } });
    if (rest.some((p) => p === '\u0000' || p === '.' || p === '..' || p.includes('/') || p.includes('\\'))) return null;
    if (rest.length === 0) return { kind: 'root' };
    if (rest[0] === 'principal' && rest.length === 1) return { kind: 'principal' };
    if (rest[0] !== 'calendars') return null;
    if (rest.length === 1) return { kind: 'home' };
    if (rest.length === 2) return { kind: 'calendar', id: rest[1] };
    if (rest.length === 3) return { kind: 'object', id: rest[1], name: rest[2] };
    return null;
  }

  async function propfind(req, res, r, scope, body) {
    let want;
    try { want = requested(body); } catch { return send(res, 400, 'The PROPFIND body is not valid XML.'); }
    const depth = String(req.headers.depth ?? '1').trim() === '0' ? 0 : 1;
    const out = [];
    const add = async (h, kind, ctx = {}) => { const [f, m] = await props(kind, want, { scope, ...ctx }); out.push(response(h, f, m)); };
    if (r.kind === 'root') {
      await add(prefix + '/', 'root');
      if (depth) { await add(principalHref(), 'principal'); await add(homeHref(), 'home'); }
    } else if (r.kind === 'principal') {
      await add(principalHref(), 'principal');
    } else if (r.kind === 'home') {
      await add(homeHref(), 'home');
      if (depth) for (const entry of visible(scope)) await add(href('calendars', entry.cal.id), 'calendar', { entry });
    } else if (r.kind === 'calendar') {
      const entry = visible(scope).find((e) => e.cal.id === r.id);
      if (!entry) return send(res, 404, 'No such calendar (or this token may not read it).');
      await add(href('calendars', entry.cal.id), 'calendar', { entry });
      if (depth) for (const obj of await objectsOf(entry, scope)) await add(href('calendars', entry.cal.id, obj.name), 'object', { obj, withData: false });
    } else if (r.kind === 'object') {
      const entry = visible(scope).find((e) => e.cal.id === r.id);
      const obj = entry && await objectOf(entry, scope, r.name);
      if (!obj) return send(res, 404, 'Not found.');
      await add(href('calendars', entry.cal.id, obj.name), 'object', { obj, withData: false });
    }
    return xml(res, 207, multistatus(out), { DAV: '1, 3, calendar-access' });
  }

  /** A calendar-query filter as { ok, none, from, to, props, anyOf } for a calendar keeping `comp`. */
  function queryFilter(filter, comp) {
    const vcal = kid(filter, NS.CAL, 'comp-filter');
    if (!vcal) return { ok: true, props: [] };
    const inner = kids(vcal, NS.CAL, 'comp-filter');
    if (inner.some((c) => c.attrs.name && c.attrs.name.toUpperCase() !== comp)) return { ok: true, none: true, props: [] }; // asks for a kind this calendar has none of
    const ev = inner[0];
    const out = { ok: true, props: [], anyOf: ev?.attrs?.test === 'anyof' };
    if (!ev) return out;
    const tr = kid(ev, NS.CAL, 'time-range');
    if (tr) {
      out.from = tr.attrs.start ? parseUtc(tr.attrs.start) : null;
      out.to = tr.attrs.end ? parseUtc(tr.attrs.end) : null;
      if ((tr.attrs.start && out.from === null) || (tr.attrs.end && out.to === null)) return { ok: false };
    }
    for (const pf of kids(ev, NS.CAL, 'prop-filter')) {
      const tm = kid(pf, NS.CAL, 'text-match');
      out.props.push({
        name: String(pf.attrs.name ?? '').toUpperCase(),
        notDefined: Boolean(kid(pf, NS.CAL, 'is-not-defined')),
        text: tm ? tm.text : undefined,
        matchType: tm?.attrs['match-type'] ?? 'contains',
        negate: tm?.attrs['negate-condition'] === 'yes',
        caseSensitive: tm?.attrs.collation === 'i;octet',
      });
    }
    return out;
  }

  async function report(req, res, r, scope, body) {
    let root;
    try { root = parseXml(body); } catch { return send(res, 400, 'The REPORT body is not valid XML.'); }
    if (!root || root.ns !== NS.CAL || !['calendar-query', 'calendar-multiget'].includes(root.name)) {
      return xml(res, 403, errorBody(NS.DAV, 'supported-report', 'Only calendar-query and calendar-multiget are supported here.'));
    }
    const entry = (r.kind === 'calendar' || r.kind === 'object') && visible(scope).find((e) => e.cal.id === r.id);
    if (!entry) return send(res, 404, 'No such calendar (or this token may not read it).');
    const propEl = kid(root, NS.DAV, 'prop');
    const want = kid(root, NS.DAV, 'allprop') || !propEl ? { all: true } : { list: kids(propEl).map((p) => [p.ns, p.name]) };
    const withData = Boolean(find(root, NS.CAL, 'calendar-data'));
    const out = [];
    const add = async (obj) => { const [f, m] = await props('object', want, { scope, obj, withData }); out.push(response(href('calendars', entry.cal.id, obj.name), f, m)); };
    if (root.name === 'calendar-multiget') {
      const all = await objectsOf(entry, scope);
      for (const h of kids(root, NS.DAV, 'href')) {
        const raw = h.text.trim();
        let path;
        try { path = decodeURIComponent(new URL(raw, 'http://x').pathname); } catch { path = raw; }
        const name = path.split('/').filter(Boolean).at(-1);
        const obj = all.find((o) => o.name === name);
        if (obj) await add(obj); else out.push(statusResponse(raw, '404 Not Found'));
      }
    } else {
      const filter = kid(root, NS.CAL, 'filter');
      const range = filter ? queryFilter(filter, compOf(entry.cal)) : { ok: true, props: [] };
      if (!range.ok) return xml(res, 403, errorBody(NS.CAL, 'valid-filter', 'time-range start/end must be UTC like 20261219T000000Z.'));
      const list = r.kind === 'object' ? [await objectOf(entry, scope, r.name)].filter(Boolean) : await objectsOf(entry, scope);
      for (const obj of list) {
        if (range.none) break;
        if ((range.from != null || range.to != null) && !overlaps(obj.info, range.from, range.to)) continue;
        if (!propsMatch(obj.info, range.props, range.anyOf)) continue;
        await add(obj);
      }
    }
    return xml(res, 207, multistatus(out), { DAV: '1, 3, calendar-access' });
  }

  /** The whole calendar as one .ics (subscriptions: ICSx5, HA Remote Calendar, Fossify). */
  async function getCalendar(res, entry, scope, head) {
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//gateway//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${String(entry.cal.name || entry.cal.id).replace(/[\r\n]/g, ' ')}`, `X-WR-TIMEZONE:${zone()}`];
    const zones = new Set();
    for (const obj of await objectsOf(entry, scope)) {
      // Copy every component raw (unfolded lines are re-joined as they were sent).
      const raw = String(obj.text).replace(/\r?\n/g, '\r\n');
      const blocks = raw.split(/\r\n(?=BEGIN:(?:VEVENT|VTODO|VTIMEZONE)\r\n)|(?<=END:(?:VEVENT|VTODO|VTIMEZONE))\r\n/);
      for (const b of blocks) {
        if (/^BEGIN:VTIMEZONE/.test(b)) {
          const id = /\r\nTZID:([^\r\n]+)/.exec(b)?.[1];
          if (id && !zones.has(id)) { zones.add(id); lines.push(b); }
        } else if (/^BEGIN:(VEVENT|VTODO)/.test(b)) lines.push(b);
      }
    }
    lines.push('END:VCALENDAR');
    const body = lines.join('\r\n') + '\r\n';
    return send(res, 200, head ? '' : body, 'text/calendar; charset=utf-8', { 'cache-control': 'private, max-age=60', 'content-length': head ? Buffer.byteLength(body) : undefined });
  }

  async function putDayglance(req, res, entry, scope, name, body) {
    const tz = zone();
    const existing = await objectOf(entry, scope, name);
    if (req.headers['if-none-match'] && existing && etagIn(req.headers['if-none-match'], existing.etag)) return send(res, 412, 'An event already lives at this address.');
    if (req.headers['if-match'] && (!existing || !etagIn(req.headers['if-match'], existing.etag))) return send(res, 412, 'The event changed since you read it (ETag mismatch). Fetch it again.');
    const ev = plainEvent(body, tz);
    if (!ev) return xml(res, 403, errorBody(NS.CAL, 'valid-calendar-data', 'No event with a DTSTART in the body.'));
    const g = gateway.as(scope);
    if (existing) {
      if (existing.readOnly) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'This is one day of a repeating series or an imported event: change it in dayGLANCE.'));
      const b = existing.block;
      const wasAllDay = Boolean(b.all_day || !b.start_time);
      if (ev.allDay !== wasAllDay) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE cannot switch an event between all-day and timed over CalDAV; change it in dayGLANCE.'));
      if (ev.rrule) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'A one-off dayGLANCE event cannot become a repeating one here; make a new repeating event instead.'));
      if (ev.allDay && ev.date !== b.date) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE moves all-day events only in the app.'));
      const patch = {};
      if (ev.title !== (b.title ?? '')) patch.title = ev.title || '(untitled)';
      if (ev.notes !== (b.notes ?? '')) patch.notes = ev.notes;
      if (!ev.allDay && (ev.date !== b.date || ev.time !== b.start_time)) patch.move = `${ev.date} ${ev.time}`;
      const was = Number.isFinite(b.duration_minutes) && b.duration_minutes > 0 ? b.duration_minutes : 30;
      if (!ev.allDay && ev.minutes !== was) {
        if (ev.minutes < 1 || ev.minutes > 1440) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE events last 1 minute to 24 hours.'));
        patch.resize = ev.minutes;
      }
      if (Object.keys(patch).length) await g.updateTask('dayglance', existing.id, patch);
      forget();
      return send(res, 204, '');
    }
    if (ev.exceptions) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE cannot keep changed or skipped days in a repeating event. Make the series, then change days in dayGLANCE.'));
    let repeat;
    if (ev.rrule) {
      const r = repeatFromRrule(ev.rrule);
      if (r.error) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', r.error + ' Nothing was saved.'));
      repeat = r.repeat;
    }
    if (!ev.allDay && (ev.minutes < 1 || ev.minutes > 1440)) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE events last 1 minute to 24 hours.'));
    const { task } = await g.createTask({
      source: 'dayglance', title: ev.title || '(untitled)', notes: ev.notes || undefined,
      start: ev.allDay ? ev.date : `${ev.date} ${ev.time}`, all_day: ev.allDay || undefined,
      duration_minutes: ev.allDay ? undefined : ev.minutes, ...(repeat ? { repeat } : {}),
    });
    if (task?.id) hrefs.set(name, String(task.id));
    forget();
    return send(res, 201, '', undefined, { location: href('calendars', DAYGLANCE_ID, name) });
  }

  async function put(req, res, r, scope, body) {
    const entry = visible(scope).find((e) => e.cal.id === r.id);
    if (!entry) return send(res, 404, 'No such calendar (or this token may not read it).');
    if (!entry.write && !entry.propose) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'This token may read this calendar but not change it.'));
    if (!OBJECT_RE.test(r.name)) return send(res, 400, 'Event file names are letters, digits and . _ - @ ~ + = (up to 200).');
    const ct = String(req.headers['content-type'] ?? 'text/calendar');
    if (!/^text\/calendar\b/i.test(ct)) return xml(res, 415, errorBody(NS.CAL, 'supported-calendar-data', 'Send text/calendar.'));
    const bad = refusal(body, [compOf(entry.cal)]);
    if (bad) return xml(res, 403, errorBody(NS.CAL, bad.code, bad.message));
    if (entry.builtin) return putDayglance(req, res, entry, scope, r.name, body);
    const existing = store.get(entry.cal.id, r.name);
    if (req.headers['if-none-match'] && existing && etagIn(req.headers['if-none-match'], existing.etag)) return send(res, 412, 'An event already lives at this address.');
    if (req.headers['if-match'] && (!existing || !etagIn(req.headers['if-match'], existing.etag))) return send(res, 412, 'The event changed since you read it (ETag mismatch). Fetch it again.');
    const info = describe(body, zone());
    const clash = store.findUid(entry.cal.id, info.uid, r.name);
    if (clash) return xml(res, 403, `<?xml version="1.0" encoding="utf-8"?>\n<d:error xmlns:d="DAV:" xmlns:cal="${NS.CAL}"><cal:no-uid-conflict><d:href>${esc(href('calendars', entry.cal.id, clash.name))}</d:href></cal:no-uid-conflict></d:error>\n`);
    const text = body.replace(/\r?\n/g, '\r\n');
    const kind = existing ? 'edit' : 'add';
    if (!entry.write) {
      // Propose only: kept for approval, not applied. 201/204 because calendar apps (HA's caldav
      // library included) treat anything else as a failed save; it shows once approved.
      pending.add({ calendar: entry.cal.id, name: r.name, uid: info.uid, kind, by: who(scope), before: existing?.text ?? null, after: text, base_etag: existing?.etag ?? null });
      return send(res, existing ? 204 : 201, '', undefined, { 'x-allglance-pending': 'waiting for approval' });
    }
    const { created, etag } = write({ calendar: entry.cal.id, name: r.name, uid: info.uid, kind, by: who(scope), after: text });
    return send(res, created ? 201 : 204, '', undefined, { etag });
  }

  async function del(req, res, r, scope) {
    const entry = visible(scope).find((e) => e.cal.id === r.id);
    if (!entry) return send(res, 404, 'No such calendar (or this token may not read it).');
    if (r.kind !== 'object') return send(res, 403, 'Calendars are added and removed with scripts/calendars.mjs, not over CalDAV.');
    if (!entry.write && !entry.propose) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'This token may read this calendar but not change it.'));
    const obj = await objectOf(entry, scope, r.name);
    if (!obj) return send(res, 404, 'Not found.');
    if (req.headers['if-match'] && !etagIn(req.headers['if-match'], obj.etag)) return send(res, 412, 'The event changed since you read it (ETag mismatch).');
    if (entry.builtin) return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'dayGLANCE events are deleted in dayGLANCE itself; its connection has no delete.'));
    if (!entry.write) {
      pending.add({ calendar: entry.cal.id, name: r.name, uid: obj.info.uid, kind: 'delete', by: who(scope), before: obj.text, after: null, base_etag: obj.etag });
      return send(res, 204, '', undefined, { 'x-allglance-pending': 'waiting for approval' });
    }
    write({ calendar: entry.cal.id, name: r.name, uid: obj.info.uid, kind: 'delete', by: who(scope), after: null });
    return send(res, 204, '');
  }

  /* ---------------------------------------------------------------- approvals, log, undo, move */

  const summaryOf = (text) => {
    if (!text) return null;
    const c = components(text).find((x) => x.type === 'VEVENT' || x.type === 'VTODO');
    const p = c?.props.find((x) => x.name === 'SUMMARY');
    return p ? p.value.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1') : null;
  };
  const startOf = (text) => {
    if (!text) return null;
    const c = components(text).find((x) => x.type === 'VEVENT' || x.type === 'VTODO');
    const p = c?.props.find((x) => x.name === 'DTSTART') ?? c?.props.find((x) => x.name === 'DUE');
    return p ? p.value : null;
  };
  const same = (a, b) => (a ?? null) === (b ?? null) || (a != null && b != null && a.replace(/\r?\n/g, '\r\n') === b.replace(/\r?\n/g, '\r\n'));
  const calsFor = (scope, right) => store.calendars().filter((c) => access(c, scope)[right]).map((c) => c.id);
  const fail = (status, message) => Object.assign(new Error(message), { status });

  /**
   * Make (calendar, name) hold `after` (null: remove it) and log it. A linked copy on another
   * list changes with it, and gets its own log entry there, so that list can undo it too.
   */
  function write({ calendar, name, after, ...entry }) {
    const before = store.get(calendar, name)?.text ?? null;
    const done = after == null ? { deleted: store.delete(calendar, name) } : store.put(calendar, name, after);
    const change = log.add({ calendar, name, ...entry, before, after: after ?? null });
    for (const m of done.mirrored ?? []) log.add({ calendar: m.calendar, name: m.name, uid: entry.uid, kind: 'edit', by: entry.by, linked: true, before: m.before, after: m.after });
    return { ...done, change };
  }

  function approve(id, scope) {
    const p = pending.get(id);
    if (!p) throw fail(404, 'No such pending change (approved, denied or replaced already).');
    if (!calsFor(scope, 'write').includes(p.calendar)) throw fail(403, `This token may not change ${p.calendar}, so it cannot approve changes to it.`);
    const cur = store.get(p.calendar, p.name);
    if ((cur?.etag ?? null) !== (p.base_etag ?? null)) throw fail(409, 'The event changed after this was proposed. Deny it, or look at the event and propose again.');
    if (p.after) {
      const clash = store.findUid(p.calendar, describe(p.after).uid, p.name);
      if (clash) throw fail(409, 'Another event with the same UID is in that calendar now.');
    }
    pending.remove(id);
    return write({ calendar: p.calendar, name: p.name, uid: p.uid, kind: p.kind, by: p.by, approved_by: who(scope), proposed_at: p.at, after: p.after }).change;
  }

  function deny(id, scope) {
    const p = pending.get(id);
    if (!p) throw fail(404, 'No such pending change.');
    if (!calsFor(scope, 'write').includes(p.calendar)) throw fail(403, `This token may not change ${p.calendar}, so it cannot deny changes to it.`);
    pending.remove(id);
    return log.add({ calendar: p.calendar, name: p.name, uid: p.uid, kind: 'deny', by: p.by, denied_by: who(scope), proposed_at: p.at, proposed: p.kind, before: p.before, after: p.after, applied: false });
  }

  function moveObject({ from, fromName, to, toName, text, uid, scope, undoOf = null }) {
    const target = store.get(to, toName);
    if (target) throw fail(409, `${to} already has an event at that address.`);
    store.put(to, toName, text);
    store.links.rename(from, fromName, to, toName); // before the delete, which would untie it
    store.delete(from, fromName);
    return log.add({ calendar: from, name: fromName, to, to_name: toName, uid, kind: 'move', by: who(scope), before: text, after: text, ...(undoOf ? { undo_of: undoOf } : {}) });
  }

  function move(calendar, uid, to, scope) {
    const writable = calsFor(scope, 'write');
    if (!writable.includes(calendar) || !writable.includes(to)) throw fail(403, 'Moving needs write on both calendars.');
    if (calendar === to) throw fail(400, 'It is already on that calendar.');
    const a = store.calendar(calendar); const b = store.calendar(to);
    if ((a.kind ?? 'event') !== (b.kind ?? 'event')) throw fail(400, 'Events move between calendars, to-dos between lists.');
    const obj = store.findUid(calendar, uid);
    if (!obj) throw fail(404, `No event with that UID on ${calendar}.`);
    if (store.findUid(to, uid)) throw fail(409, `${to} already has this event (same UID), so it would show twice.`);
    const toName = store.get(to, obj.name) ? `${randomName()}.ics` : obj.name;
    return moveObject({ from: calendar, fromName: obj.name, to, toName, text: obj.text, uid, scope });
  }

  function undo(id, scope, force = false) {
    const e = log.get(id);
    if (!e) throw fail(404, 'No such change in the log.');
    if (e.kind === 'deny') throw fail(400, 'A denied change was never applied, so there is nothing to undo.');
    const writable = calsFor(scope, 'write');
    if (e.kind === 'move') {
      if (!writable.includes(e.calendar) || !writable.includes(e.to)) throw fail(403, 'Undoing a move needs write on both calendars.');
      const now = store.get(e.to, e.to_name);
      if (!now) throw fail(409, `The event is no longer on ${e.to}.`);
      return moveObject({ from: e.to, fromName: e.to_name, to: e.calendar, toName: e.name, text: now.text, uid: e.uid, scope, undoOf: e.id });
    }
    if (!writable.includes(e.calendar)) throw fail(403, `This token may not change ${e.calendar}.`);
    const cur = store.get(e.calendar, e.name)?.text ?? null;
    if (!force && !same(cur, e.after)) throw fail(409, 'The event changed again after this. Undo the newer change first (or pass force).');
    if (e.before) {
      const clash = store.findUid(e.calendar, describe(e.before).uid, e.name);
      if (clash) throw fail(409, 'Another event with the same UID is on that calendar now.');
    }
    return write({ calendar: e.calendar, name: e.name, uid: e.uid, kind: 'undo', undid: e.kind, undo_of: e.id, by: who(scope), after: e.before }).change;
  }

  const view = (e, full) => {
    const { before, after, ...rest } = e;
    return { ...rest, summary: summaryOf(after) ?? summaryOf(before), start: startOf(after) ?? startOf(before), ...(full ? { before, after } : {}) };
  };

  /** REST for Home Assistant's approval card. Mount after the gateway's token check (req.scope). */
  function routes(app, base = '/api/allglance') {
    const b = `${base}/caldav`;
    const guard = (fn) => (req, res) => {
      try {
        const scope = req.scope ?? null;
        if (!scope) return res.status(401).json({ error: 'Send a gateway token.' });
        if (!calsFor(scope, 'write').length) return res.status(403).json({ error: 'Only tokens that may change a calendar can see its approvals and log.' });
        return res.json(fn(req, scope));
      } catch (err) {
        return res.status(err.status ?? 500).json({ error: err.message });
      }
    };
    app.get(`${b}/pending`, guard((req, scope) => {
      const mine = calsFor(scope, 'write');
      const list = pending.all().filter((p) => mine.includes(p.calendar)).map((p) => view(p, req.query.full === '1'));
      return { count: list.length, pending: list };
    }));
    app.post(`${b}/pending/:id/approve`, guard((req, scope) => ({ ok: true, change: view(approve(req.params.id, scope), false) })));
    app.post(`${b}/pending/:id/deny`, guard((req, scope) => ({ ok: true, change: view(deny(req.params.id, scope), false) })));
    app.get(`${b}/log`, guard((req, scope) => {
      const mine = calsFor(scope, 'write');
      const want = req.query.calendar ? String(req.query.calendar).split(',').filter((c) => mine.includes(c)) : mine;
      const limit = Number.parseInt(req.query.limit, 10) || 20;
      return { log: log.list({ calendars: want, limit }).map((e) => view(e, req.query.full === '1')) };
    }));
    app.post(`${b}/log/:id/undo`, guard((req, scope) => ({ ok: true, change: view(undo(req.params.id, scope, req.query.force === '1' || req.body?.force === true), false) })));
    app.post(`${b}/events/:calendar/:uid/move`, guard((req, scope) => {
      const to = String(req.body?.to ?? req.query.to ?? '');
      if (!to) throw fail(400, 'Send {"to": "<calendar id>"}.');
      return { ok: true, change: view(move(req.params.calendar, req.params.uid, to, scope), false) };
    }));
    return [`${b}/pending`, `${b}/log`];
  }

  const handler = async function caldav(req, res, next) {
    const url = new URL(req.url ?? '/', 'http://x');
    if (url.pathname !== prefix && !url.pathname.startsWith(prefix + '/')) return next();
    const scope = resolveScope(req);
    if (!scope) {
      return send(res, 401, 'Sign in with any username and a gateway token (admin, household or person) as the password.\n', 'text/plain; charset=utf-8', { 'www-authenticate': 'Basic realm="ALLGlance calendars", charset="UTF-8"' });
    }
    const r = route(url.pathname);
    const method = req.method.toUpperCase();
    if (method === 'OPTIONS') return send(res, 200, '', undefined, { DAV: '1, 3, calendar-access', Allow: ALLOW, 'content-length': '0' });
    if (!r) return send(res, 404, 'Not found.');
    let body = '';
    try {
      if (!['GET', 'HEAD', 'DELETE'].includes(method)) body = await readBody(req, MAX_OBJECT);
    } catch (err) {
      return send(res, err.status ?? 400, err.status === 413 ? `Events are at most ${MAX_OBJECT} bytes.` : 'Could not read the request body.');
    }
    try {
      if (method === 'PROPFIND') return await propfind(req, res, r, scope, body);
      if (method === 'REPORT') return await report(req, res, r, scope, body);
      if (method === 'GET' || method === 'HEAD') {
        if (r.kind === 'calendar') {
          const entry = visible(scope).find((e) => e.cal.id === r.id);
          if (!entry) return send(res, 404, 'No such calendar (or this token may not read it).');
          return await getCalendar(res, entry, scope, method === 'HEAD');
        }
        if (r.kind !== 'object') return send(res, 200, method === 'HEAD' ? '' : 'ALLGlance CalDAV. Add this address to a CalDAV app (Home Assistant, DAVx5, Thunderbird) with a gateway token as the password.\n');
        const entry = visible(scope).find((e) => e.cal.id === r.id);
        const obj = entry && await objectOf(entry, scope, r.name);
        if (!obj) return send(res, 404, 'Not found.');
        if (req.headers['if-none-match'] && etagIn(req.headers['if-none-match'], obj.etag)) return send(res, 304, '', undefined, { etag: obj.etag });
        return send(res, 200, method === 'HEAD' ? '' : obj.text, 'text/calendar; charset=utf-8', { etag: obj.etag, 'content-length': method === 'HEAD' ? obj.size : undefined });
      }
      if (method === 'PUT') {
        if (r.kind !== 'object') return send(res, 405, 'PUT an event to /caldav/calendars/<calendar>/<name>.ics.', undefined, { Allow: ALLOW });
        return await put(req, res, r, scope, body);
      }
      if (method === 'DELETE') return await del(req, res, r, scope);
      if (method === 'MKCALENDAR' || method === 'MKCOL') return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'Calendars are made with scripts/calendars.mjs on the server, not from an app.'));
      if (method === 'PROPPATCH') return xml(res, 403, errorBody(NS.DAV, 'need-privileges', 'Calendar names and colours are set with scripts/calendars.mjs.'));
      return send(res, 405, 'Not supported here.', undefined, { Allow: ALLOW });
    } catch (err) {
      const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
      return send(res, status, `${err.message}\n`);
    }
  };
  handler.routes = routes;
  /** The to-do lists as one caller sees them (the MCP list tools). */
  handler.lists = (scope) => todoLists({ store, write, scope, by: who(scope) });
  handler.log = log;
  handler.pending = pending;
  return handler;
}

const randomName = () => `moved-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export { CalendarStore, termMatches, components, unfold };
export default createCaldavServer;
