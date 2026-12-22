// Tells Home Assistant (or anything with a webhook) as soon as a gateway calendar or to-do list
// changes, so it can refresh now instead of at its next CalDAV poll (15 minutes in HA).
//
// It watches the files rather than hooking each writer: phones, HA, the MCP tools, the Mealie
// grocery sync, approvals and scripts/calendars.mjs (another process) all end up there.
//
// What isn't a file here (the Mealie meal plan, Vikunja tasks) is read every few seconds and
// compared: a "probe". Its name has a colon, which no calendar id can have.
//
// The POST carries only what changed, never what is in it:
//   { "source": "allglance", "changed": ["family-groceries", "mealie:plan"], "pending": false }

import { createHash } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CalendarStore, OBJECT_RE } from './caldav/store.js';

export const PENDING = 'pending.json';

const stamp = (file) => {
  try { const st = statSync(file); return `${st.mtimeMs}:${st.size}`; } catch { return ''; }
};

/** What each calendar (and the approval queue) looks like now: name -> a string that changes with it. */
export function fingerprints(store) {
  const out = new Map([[PENDING, stamp(join(store.dir, PENDING))]]);
  for (const cal of store.calendars()) {
    let names = [];
    try { names = readdirSync(join(store.dir, cal.id)); } catch { /* no folder yet */ }
    const files = names.filter((n) => OBJECT_RE.test(n) && !n.endsWith('.tmp')).sort();
    out.set(cal.id, [JSON.stringify(cal), ...files.map((n) => `${n}=${stamp(join(store.dir, cal.id, n))}`)].join('|'));
  }
  return out;
}

/** Every file under a folder (the GLANCE apps' synced snapshots), a few levels down. */
export function folderFingerprint(dir, depth = 4) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return ''; }
  return entries.sort((a, b) => (a.name < b.name ? -1 : 1)).map((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return depth > 1 ? `${e.name}/(${folderFingerprint(p, depth - 1)})` : '';
    return `${e.name}=${stamp(p)}`;
  }).join('|');
}

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

/** The probes this gateway can run: [{ id, everyMs, read }], read giving anything JSON can hold. */
export function gatewayProbes(gateway, config) {
  const out = [];
  if (config.sync.dir) out.push({ id: 'sync:files', everyMs: 2000, read: async () => folderFingerprint(config.sync.dir) });
  const on = (name) => gateway.adapters().find((a) => a.source === name && a.enabled);
  const mealie = on('mealie');
  if (mealie) out.push({ id: 'mealie:plan', everyMs: 10000, read: () => mealie.planBetween(day(-7), day(35)) });
  const vikunja = on('vikunja');
  if (vikunja) out.push({ id: 'vikunja:tasks', everyMs: 15000, read: () => vikunja.readTasks() });
  return out;
}

export class ChangeNotifier {
  #store; #url; #fetch; #log; #onChange;
  #seen; #waiting = new Set(); #timer = null; #busy = false;
  #retryAt = 0; #fails = 0;
  #probes;

  constructor({ dir, url = '', onChange = null, probes = [], fetchImpl = fetch, log = console }) {
    this.#store = new CalendarStore(dir);
    this.#url = url;
    this.#fetch = fetchImpl;
    this.#log = log;
    this.#onChange = onChange;
    this.#probes = probes.map((p) => ({ ...p, nextAt: 0, last: null, busy: false }));
    this.#seen = fingerprints(this.#store);
    // One call at start-up covers anything that changed while the gateway was down.
    for (const id of this.#seen.keys()) if (id !== PENDING) this.#waiting.add(id);
  }

  /** Something changed that isn't watched here (e.g. the grocery sync wrote to Mealie). */
  mark(id) { this.#waiting.add(id); }

  /** Run a probe that is due. It never holds up the others, and an unreachable app is no change. */
  async #probe(p, now) {
    if (p.busy || now < p.nextAt) return;
    p.busy = true;
    p.nextAt = now + p.everyMs;
    try {
      const h = createHash('sha256').update(JSON.stringify(await p.read()) ?? '').digest('hex');
      if (p.last !== null && p.last !== h) this.#waiting.add(p.id);
      p.last = h;
    } catch { /* not answering: compare again next time */ } finally { p.busy = false; }
  }

  /** Look for changes, and send what is waiting. A failed send is kept and tried again. */
  async tick(now = Date.now()) {
    for (const p of this.#probes) this.#probe(p, now);
    if (this.#busy) return;
    this.#busy = true;
    try {
      const next = fingerprints(this.#store);
      const changed = [...new Set([...next.keys(), ...this.#seen.keys()])].filter((id) => next.get(id) !== this.#seen.get(id));
      this.#seen = next;
      if (changed.length) {
        for (const id of changed) this.#waiting.add(id);
        this.#onChange?.(changed.filter((id) => id !== PENDING));
      }
      if (this.#url && this.#waiting.size && now >= this.#retryAt) await this.#send(now);
    } catch (e) {
      this.#log.warn(`[notify] could not look for changes: ${e.message}`);
    } finally { this.#busy = false; }
  }

  async #send(now) {
    const batch = [...this.#waiting];
    try {
      const res = await this.#fetch(this.#url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'allglance', changed: batch.filter((id) => id !== PENDING), pending: batch.includes(PENDING) }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      for (const id of batch) this.#waiting.delete(id);
      if (this.#fails) this.#log.log('[notify] Home Assistant is answering again');
      this.#fails = 0;
      this.#retryAt = 0;
    } catch (e) {
      // The webhook id in the URL is the only secret, so the URL never goes in the log.
      if (!this.#fails) this.#log.warn(`[notify] could not tell Home Assistant about a change (${e.cause?.code ?? e.message}); trying again`);
      this.#fails += 1;
      this.#retryAt = now + Math.min(60000, 2000 * 2 ** Math.min(this.#fails, 5));
    }
  }

  start(everyMs = 1000) {
    this.tick();
    this.#timer = setInterval(() => this.tick(), everyMs);
    this.#timer.unref?.();
    return this;
  }

  stop() { clearInterval(this.#timer); }
}

/** From env: on when HA_WEBHOOK_URL is set, or when the grocery sync wants to hear about changes. */
export function startChangeNotifier({ dir, onChange = null, probes = [] } = {}) {
  const url = process.env.HA_WEBHOOK_URL ?? '';
  if (!url && !onChange) return null;
  if (url) {
    if (!/^https?:\/\//.test(url)) throw new Error('HA_WEBHOOK_URL must start with http:// or https://');
    console.log('[notify] telling Home Assistant when a calendar or list changes');
  }
  return new ChangeNotifier({ dir, url, onChange, probes: url ? probes : [] }).start(Number(process.env.HA_NOTIFY_MS) || 1000);
}
