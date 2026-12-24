// Just enough iCalendar (RFC 5545) for the CalDAV calendars: unfold, find the events in an
// object, read their times as UTC for time-range searches, and check what a client PUTs.
// Events are stored exactly as the client sent them; nothing here rewrites them.

/** Lines with folding undone (CRLF or LF, then a space or tab). */
export function unfold(text) {
  return String(text ?? '').replace(/\r?\n[ \t]/g, '').split(/\r?\n/).filter((l) => l.length);
}

/** { name, params: {UPPER: value}, value } for one content line. */
export function parseLine(line) {
  let i = 0; let inQuote = false;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '"') inQuote = !inQuote;
    else if (c === ':' && !inQuote) break;
  }
  const head = line.slice(0, i);
  const value = line.slice(i + 1);
  const parts = head.match(/("[^"]*"|[^;])+/g) ?? [head];
  const params = {};
  for (const p of parts.slice(1)) {
    const eq = p.indexOf('=');
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
  }
  return { name: (parts[0] ?? '').toUpperCase(), params, value };
}

/** The components of an object: [{ type, props: [{name, params, value}] }], VCALENDAR's children only. */
export function components(text) {
  const out = [];
  const stack = [];
  for (const raw of unfold(text)) {
    const line = parseLine(raw);
    if (line.name === 'BEGIN') { stack.push({ type: line.value.toUpperCase(), props: [] }); continue; }
    if (line.name === 'END') {
      const done = stack.pop();
      // Direct children of VCALENDAR (VEVENT, VTODO, VTIMEZONE…), not VALARM or STANDARD.
      if (done && stack.length === 1 && stack[0].type === 'VCALENDAR') out.push(done);
      continue;
    }
    stack.at(-1)?.props.push(line);
  }
  return out;
}

const prop = (comp, name) => comp.props.find((p) => p.name === name) ?? null;

const unescapeText = (s) => String(s ?? '').replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');

/** Minutes between UTC and `timeZone`'s wall clock at instant `ms`. */
function offsetMinutes(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(ms).map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second);
  return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
}

export function validZone(tz) {
  if (!tz || !/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** A wall-clock time in an IANA zone as a UTC instant (ms). */
export function zonedToUtc(y, mo, d, h, mi, s, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = guess - offsetMinutes(guess, timeZone) * 60000;
  t = guess - offsetMinutes(t, timeZone) * 60000; // settle across a DST change
  return t;
}

/** The UTC instant (ms) a DATE or DATE-TIME property stands for, plus whether it is a date. */
export function instantOf(p, defaultZone = 'UTC') {
  if (!p) return null;
  const v = String(p.value).trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m || p.params.VALUE === 'DATE') {
    m = m ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    if (!m) return null;
    return { ms: zonedToUtc(+m[1], +m[2], +m[3], 0, 0, 0, defaultZone), date: true, local: { y: +m[1], mo: +m[2], d: +m[3] } };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  if (m[7] === 'Z') return { ms: Date.UTC(y, mo - 1, d, h, mi, s), date: false, utc: true, local: { y, mo, d, h, mi } };
  // A TZID that is not an IANA name (Outlook's "Eastern Standard Time") falls back to the default.
  const zone = validZone(p.params.TZID) ? p.params.TZID : defaultZone;
  return { ms: zonedToUtc(y, mo, d, h, mi, s, zone), date: false, zone, local: { y, mo, d, h, mi } };
}

/** ISO 8601 duration (P1DT2H, PT30M, P1W) in ms, or null. */
export function durationMs(v) {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  const n = (x) => Number(x ?? 0);
  const ms = (((n(m[2]) * 7 + n(m[3])) * 24 + n(m[4])) * 60 + n(m[5])) * 60000 + n(m[6]) * 1000;
  return m[1] === '-' ? -ms : ms;
}

/** UTC instant from an RRULE UNTIL value (date or date-time). */
function untilMs(v, zone) {
  return instantOf({ value: v, params: {} }, zone)?.ms ?? null;
}

/**
 * What a stored object says about its events: uid, the component types, and the UTC span
 * each event covers ([start, end), repeating ones open-ended unless UNTIL says otherwise).
 */
export function describe(text, defaultZone = 'UTC') {
  const comps = components(text);
  const events = [];
  const types = new Set();
  const uids = new Set();
  const props = {};
  for (const c of comps) {
    if (c.type === 'VTIMEZONE') continue;
    types.add(c.type);
    const uid = prop(c, 'UID')?.value;
    if (uid) uids.add(uid);
    for (const p of c.props) {
      if (!props[p.name]) props[p.name] = [];
      props[p.name].push(unescapeText(p.value));
    }
    if (c.type === 'VTODO') {
      // RFC 4791 9.9 for to-dos, simplified: DTSTART..DUE, either alone, or no dates (always matches).
      const s0 = instantOf(prop(c, 'DTSTART'), defaultZone)?.ms ?? null;
      const due = instantOf(prop(c, 'DUE'), defaultZone)?.ms ?? null;
      const a = s0 ?? due;
      events.push(a === null ? { start: null, end: null, todo: true } : { start: a, end: Math.max(due ?? a, a), todo: true });
      continue;
    }
    if (c.type !== 'VEVENT') continue;
    const start = instantOf(prop(c, 'DTSTART'), defaultZone);
    if (!start) { events.push({ start: null, end: null }); continue; }
    let end = instantOf(prop(c, 'DTEND'), defaultZone)?.ms ?? null;
    if (end === null) {
      const dur = durationMs(prop(c, 'DURATION')?.value);
      end = dur !== null ? start.ms + dur : start.ms + (start.date ? 86400000 : 0);
    }
    const rrule = prop(c, 'RRULE')?.value;
    if (rrule) {
      const until = /(?:^|;)UNTIL=([^;]+)/i.exec(rrule)?.[1];
      // Without UNTIL (COUNT or forever) the series is treated as open-ended: a time-range
      // search may return it for a window it misses, which clients handle; never the reverse.
      end = until ? Math.max(end, (untilMs(until, defaultZone) ?? Infinity) + (end - start.ms) + 86400000) : Infinity;
    }
    for (const r of c.props.filter((p) => p.name === 'RDATE')) {
      for (const one of r.value.split(',')) {
        const ms = instantOf({ value: one, params: r.params }, defaultZone)?.ms;
        if (ms != null) end = Math.max(end, ms + 86400000);
      }
    }
    events.push({
      start: start.ms, end: Math.max(end, start.ms), allDay: start.date, recurring: Boolean(rrule),
      recurrenceId: Boolean(prop(c, 'RECURRENCE-ID')),
    });
  }
  return { uid: uids.size === 1 ? [...uids][0] : null, uids: [...uids], types: [...types], events, props };
}

/** True when any event in the object overlaps [from, to) (either side may be null: open). */
export function overlaps(info, from, to) {
  if (!info.events.length) return false;
  return info.events.some((e) => {
    if (e.start === null) return true;
    const a = from ?? -Infinity; const b = to ?? Infinity;
    // RFC 4791 9.9: zero-length events match when start is inside the window.
    if (e.end === e.start) return e.start >= a && e.start < b;
    return e.start < b && e.end > a;
  });
}

/** Parse a CalDAV time-range value (always UTC: 20261219T000000Z). */
export function parseUtc(v) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(v ?? ''));
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

/**
 * Why a body cannot be stored as one calendar object, or null when it can (RFC 4791 4.1):
 * one VCALENDAR, events only (allowed types), one UID shared by all its components.
 */
export function refusal(text, allowed = ['VEVENT']) {
  const s = String(text ?? '');
  if (!/^\s*BEGIN:VCALENDAR\r?\n/i.test(s) || !/END:VCALENDAR\s*$/i.test(s)) return { code: 'valid-calendar-data', message: 'The body is not one iCalendar object (BEGIN:VCALENDAR … END:VCALENDAR).' };
  const info = describe(s);
  const kinds = info.types.filter((t) => !['VTIMEZONE'].includes(t));
  if (!kinds.length) return { code: 'valid-calendar-object-resource', message: `The object has no ${allowed.includes('VTODO') ? 'to-do' : 'event'} in it.` };
  const bad = kinds.find((t) => !allowed.includes(t));
  if (bad) return { code: 'supported-calendar-component', message: `This calendar keeps ${allowed.join(', ')} only, not ${bad}.` };
  if (!info.uid) return { code: 'valid-calendar-object-resource', message: 'Every event in one object needs the same UID.' };
  if (info.events.some((e) => e.start === null && !e.todo)) return { code: 'valid-calendar-data', message: 'An event needs a DTSTART.' };
  if (/^METHOD:/im.test(s)) return { code: 'valid-calendar-object-resource', message: 'A stored calendar object may not carry METHOD (RFC 4791 4.1).' };
  return null;
}

/**
 * The main event of an object in plain terms, for writing it into dayGLANCE:
 * { title, notes, date, time, allDay, minutes, rrule, recurrenceId } on the wall clock of `zone`.
 */
export function plainEvent(text, zone = 'UTC') {
  const ev = components(text).find((c) => c.type === 'VEVENT' && !prop(c, 'RECURRENCE-ID'))
    ?? components(text).find((c) => c.type === 'VEVENT');
  if (!ev) return null;
  const start = instantOf(prop(ev, 'DTSTART'), zone);
  if (!start) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const wall = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }).formatToParts(ms).map((x) => [x.type, x.value]));
    return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
  let endMs = instantOf(prop(ev, 'DTEND'), zone)?.ms ?? null;
  if (endMs === null) { const d = durationMs(prop(ev, 'DURATION')?.value); endMs = d === null ? null : start.ms + d; }
  const at = start.date ? { date: `${start.local.y}-${pad(start.local.mo)}-${pad(start.local.d)}`, time: null } : wall(start.ms);
  const minutes = endMs === null ? (start.date ? 1440 : 30) : Math.round((endMs - start.ms) / 60000);
  return {
    title: unescapeText(prop(ev, 'SUMMARY')?.value ?? ''),
    notes: unescapeText(prop(ev, 'DESCRIPTION')?.value ?? ''),
    date: at.date,
    time: at.time,
    allDay: start.date,
    minutes,
    rrule: prop(ev, 'RRULE')?.value ?? null,
    recurrenceId: Boolean(prop(ev, 'RECURRENCE-ID')),
    exceptions: components(text).filter((c) => c.type === 'VEVENT' && prop(c, 'RECURRENCE-ID')).length + ev.props.filter((p) => p.name === 'EXDATE' || p.name === 'RDATE').length,
  };
}

const DAY = { MO: 'mon', TU: 'tue', WE: 'wed', TH: 'thu', FR: 'fri', SA: 'sat', SU: 'sun' };

/**
 * An RRULE as dayGLANCE's repeat ({ frequency, days_of_week, until, count }), or
 * { error } for rules dayGLANCE cannot keep (so nothing is half-saved).
 */
export function repeatFromRrule(rule) {
  const kv = Object.fromEntries(String(rule).split(';').map((p) => p.split('=')).filter((p) => p.length === 2).map(([k, v]) => [k.toUpperCase(), v.toUpperCase()]));
  const interval = Number(kv.INTERVAL ?? 1);
  const known = new Set(['FREQ', 'INTERVAL', 'UNTIL', 'COUNT', 'BYDAY', 'WKST', 'BYMONTHDAY', 'BYMONTH']);
  const extra = Object.keys(kv).filter((k) => !known.has(k));
  if (extra.length) return { error: `dayGLANCE can't keep ${extra.join(', ')} in a repeat rule.` };
  const out = {};
  if (kv.FREQ === 'DAILY' && interval === 1) out.frequency = 'daily';
  else if (kv.FREQ === 'WEEKLY' && interval === 1) out.frequency = 'weekly';
  else if (kv.FREQ === 'WEEKLY' && interval === 2) out.frequency = 'biweekly';
  else if (kv.FREQ === 'MONTHLY' && interval === 1) out.frequency = 'monthly';
  else if (kv.FREQ === 'YEARLY' && interval === 1) out.frequency = 'yearly';
  else return { error: `dayGLANCE repeats daily, weekly, every two weeks, monthly or yearly, not ${kv.FREQ ?? '?'} every ${interval}.` };
  if (kv.BYDAY) {
    const days = kv.BYDAY.split(',');
    if (out.frequency === 'monthly' && days.length === 1 && /^([+-]?\d)(MO|TU|WE|TH|FR|SA|SU)$/.test(days[0])) {
      const m = /^([+-]?\d)(..)$/.exec(days[0]);
      out.nth_weekday = { week: Number(m[1]), day: DAY[m[2]] };
    } else if (days.every((d) => DAY[d]) && (out.frequency === 'weekly' || out.frequency === 'biweekly')) {
      out.days_of_week = days.map((d) => DAY[d]);
    } else return { error: `dayGLANCE can't keep BYDAY=${kv.BYDAY} with ${out.frequency}.` };
  }
  if (kv.BYMONTHDAY) {
    if (out.frequency !== 'monthly' || !/^\d{1,2}$/.test(kv.BYMONTHDAY)) return { error: `dayGLANCE can't keep BYMONTHDAY=${kv.BYMONTHDAY}.` };
    out.day_of_month = Number(kv.BYMONTHDAY);
  }
  if (kv.BYMONTH && out.frequency !== 'yearly') return { error: 'dayGLANCE keeps BYMONTH only on yearly repeats.' };
  if (kv.UNTIL) {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(kv.UNTIL);
    if (!m) return { error: 'UNTIL is not a date.' };
    out.until = `${m[1]}-${m[2]}-${m[3]}`;
  }
  if (kv.COUNT) out.count = Number(kv.COUNT);
  return { repeat: out };
}

/**
 * Does an object pass a calendar-query's prop-filters (RFC 4791 9.7.2)? Each filter is
 * { name, notDefined, text, matchType, negate, caseSensitive }; all must hold unless anyOf.
 */
export function propsMatch(info, filters, anyOf = false) {
  if (!filters.length) return true;
  const one = (f) => {
    const values = info.props?.[f.name] ?? [];
    if (f.notDefined) return values.length === 0;
    if (f.text === undefined) return values.length > 0;
    const norm = (v) => (f.caseSensitive ? v : v.toLowerCase());
    const want = norm(f.text);
    const hit = values.some((v) => {
      const got = norm(v);
      if (f.matchType === 'equals') return got === want;
      if (f.matchType === 'starts-with') return got.startsWith(want);
      if (f.matchType === 'ends-with') return got.endsWith(want);
      return got.includes(want);
    });
    return f.negate ? !hit : hit;
  };
  return anyOf ? filters.some(one) : filters.every(one);
}

/* ---------------------------------------------------------------- to-dos in plain terms */

const escapeText = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n|\r/g, '\\n');
const nowStamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/** { title, done, due_date?, notes? } of an object's to-do. */
export function plainTodo(text) {
  const t = components(text).find((c) => c.type === 'VTODO');
  if (!t) return { title: '', done: false };
  const due = /^(\d{4})(\d{2})(\d{2})/.exec(prop(t, 'DUE')?.value ?? '');
  const notes = unescapeText(prop(t, 'DESCRIPTION')?.value ?? '');
  return {
    title: unescapeText(prop(t, 'SUMMARY')?.value ?? ''),
    done: (prop(t, 'STATUS')?.value ?? '').trim().toUpperCase() === 'COMPLETED',
    ...(due ? { due_date: `${due[1]}-${due[2]}-${due[3]}` } : {}),
    ...(notes ? { notes } : {}),
  };
}

/** The object with its to-do's title, done, due_date (null clears) or notes changed; the rest stays as it was. */
export function patchTodo(text, { title, done, due_date, notes } = {}) {
  const set = {}; // property -> new line, or null to drop it
  if (title !== undefined) set.SUMMARY = `SUMMARY:${escapeText(title)}`;
  if (notes !== undefined) set.DESCRIPTION = notes ? `DESCRIPTION:${escapeText(notes)}` : null;
  if (due_date !== undefined) set.DUE = due_date ? `DUE;VALUE=DATE:${due_date.replace(/-/g, '')}` : null;
  if (due_date) set.DURATION = null; // a to-do has a due date or a length, never both
  if (done !== undefined) {
    set.STATUS = `STATUS:${done ? 'COMPLETED' : 'NEEDS-ACTION'}`;
    set.COMPLETED = done ? `COMPLETED:${nowStamp()}` : null;
    set['PERCENT-COMPLETE'] = done ? 'PERCENT-COMPLETE:100' : null;
  }
  set['LAST-MODIFIED'] = `LAST-MODIFIED:${nowStamp()}`;
  const out = []; const stack = []; let finished = false;
  for (const raw of unfold(text)) {
    const { name, value } = parseLine(raw);
    const inTodo = !finished && stack.at(-1) === 'VTODO';
    if (inTodo && name === 'END') { out.push(...Object.values(set).filter(Boolean)); finished = true; }
    if (name === 'BEGIN') stack.push(value.toUpperCase());
    if (name === 'END') stack.pop();
    if (inTodo && name in set) continue;
    out.push(raw);
  }
  return out.join('\r\n') + '\r\n';
}

export function newTodo({ uid, title, due_date, notes }) {
  const bare = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//lists//EN', 'BEGIN:VTODO', `UID:${uid}`, `DTSTAMP:${nowStamp()}`, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
  return patchTodo(bare, { title, done: false, ...(due_date ? { due_date } : {}), ...(notes ? { notes } : {}) });
}
