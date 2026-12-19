// A read-only iCalendar feed of dayGLANCE's calendar for Home Assistant's Remote Calendar,
// Fossify (via ICSx5) and any app that subscribes to an .ics link. Repeating series arrive
// already expanded into their days (dayglance_get_days), so every app shows the same days
// dayGLANCE does, exceptions and end dates included, with no RRULE parsing differences.

const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
const compactDate = (d) => d.replace(/-/g, '');
const clock = (t) => `${t.slice(0, 2)}${t.slice(3, 5)}00`;

// RFC 5545: lines over 75 octets are folded with CRLF + one space.
function fold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let cur = '';
  for (const ch of line) {
    if (Buffer.byteLength(cur + ch, 'utf8') > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; }
    cur += ch;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

/** Local date + HH:MM plus minutes, as local date and HH:MM (wall clock, no zone math). */
function addMinutes(date, time, minutes) {
  const t = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), +time.slice(0, 2), +time.slice(3, 5)) + minutes * 60000;
  const iso = new Date(t).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 16) };
}

function nextDay(date) {
  return new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) + 86400000).toISOString().slice(0, 10);
}

const stamp = (now) => new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

/**
 * @param {object[]} blocks dayGLANCE blocks: id, title, date, start_time, duration_minutes, all_day, completed, notes
 * @param {object} opts { timezone (IANA), name, now }
 */
const zoneOf = (timezone) => (/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(timezone ?? '') ? timezone : 'UTC');

/** The VEVENT lines for one dayGLANCE block, or null when it has no real date. */
export function blockEvent(b, { timezone = 'UTC', now = Date.now() } = {}) {
  const tz = zoneOf(timezone);
  const date = String(b.date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const uid = `${String(b.id ?? `${b.title}-${date}`)}@allglance`;
  const lines = ['BEGIN:VEVENT', `UID:${esc(uid)}`, `DTSTAMP:${stamp(now)}`, `SUMMARY:${esc(b.title || '(untitled)')}`];
  const time = typeof b.start_time === 'string' && /^\d{2}:\d{2}$/.test(b.start_time) ? b.start_time : null;
  if (b.all_day || !time) {
    lines.push(`DTSTART;VALUE=DATE:${compactDate(date)}`, `DTEND;VALUE=DATE:${compactDate(nextDay(date))}`);
  } else {
    const mins = Number.isFinite(b.duration_minutes) && b.duration_minutes > 0 ? b.duration_minutes : 30;
    const end = addMinutes(date, time, mins);
    lines.push(`DTSTART;TZID=${tz}:${compactDate(date)}T${clock(time)}`, `DTEND;TZID=${tz}:${compactDate(end.date)}T${clock(end.time)}`);
  }
  if (b.notes) lines.push(`DESCRIPTION:${esc(b.notes)}`);
  if (b.series_id) lines.push(`CATEGORIES:${esc('Repeating')}`);
  if (b.completed) lines.push('STATUS:CONFIRMED', 'X-ALLGLANCE-DONE:TRUE');
  lines.push('END:VEVENT');
  return { uid, lines };
}

/**
 * One block as a stored CalDAV object (no METHOD, RFC 4791 4.1). DTSTAMP is fixed so the
 * text, and so its ETag, only changes when the block does.
 */
export function blockObject(b, { timezone = 'UTC' } = {}) {
  const ev = blockEvent(b, { timezone, now: 0 });
  if (!ev) return null;
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//gateway//EN', 'CALSCALE:GREGORIAN', ...ev.lines, 'END:VCALENDAR']
    .map(fold).join('\r\n') + '\r\n';
}

/**
 * @param {object[]} blocks dayGLANCE blocks: id, title, date, start_time, duration_minutes, all_day, completed, notes
 * @param {object} opts { timezone (IANA), name, now }
 */
export function buildIcs(blocks, { timezone = 'UTC', name = 'ALLGlance', now = Date.now() } = {}) {
  const tz = zoneOf(timezone);
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//gateway//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(name)}`, `X-WR-TIMEZONE:${tz}`,
  ];
  const seen = new Set();
  for (const b of blocks) {
    const ev = blockEvent(b, { timezone: tz, now });
    if (!ev || seen.has(ev.uid)) continue;
    seen.add(ev.uid);
    lines.push(...ev.lines);
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

export default buildIcs;
