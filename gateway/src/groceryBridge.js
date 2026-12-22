// Grocery bridge (2026-12-20): keeps the gateway's CalDAV to-do lists and Mealie shopping lists
// the same, both ways. Adds, check-offs, renames and deletes on either side reach the other
// within one cycle. Pairs come from GROCERY_BRIDGE (JSON) or the default below. State (which
// to-do is which Mealie item, and how each looked last cycle) lives in /data/grocery-bridge.json.

import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { CalendarStore } from './caldav/store.js';
import { unfold } from './caldav/ical.js';

const DEFAULT_PAIRS = [
  { calendar: 'family-groceries', list: '61fed8ab-075d-44e0-932b-9e26e6f12139', name: 'Family groceries' },
  { calendar: 'household-groceries', name: 'Household groceries' },
];

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const key = (s) => norm(s).toLowerCase();
const unesc = (s) => s.replace(/\\n/gi, ' ').replace(/\\([,;\\])/g, '$1');
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/[\r\n]+/g, ' ');
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export function parseTodo(text) {
  const lines = unfold(text);
  let inTodo = false; const out = {};
  for (const l of lines) {
    if (l === 'BEGIN:VTODO') { inTodo = true; continue; }
    if (l === 'END:VTODO') break;
    if (!inTodo) continue;
    const m = /^([A-Z-]+)(?:;[^:]*)?:(.*)$/.exec(l);
    if (!m) continue;
    if (m[1] === 'UID') out.uid = m[2].trim();
    else if (m[1] === 'SUMMARY') out.text = norm(unesc(m[2]));
    else if (m[1] === 'STATUS') out.done = m[2].trim().toUpperCase() === 'COMPLETED';
  }
  if (!out.uid) return null;
  return { uid: out.uid, text: out.text ?? '', done: Boolean(out.done) };
}

export function todoText({ uid, text, done }) {
  const s = stamp();
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ALLGlance//grocery-bridge//EN', 'BEGIN:VTODO',
    `DTSTAMP:${s}`, `LAST-MODIFIED:${s}`, `UID:${uid}`, `SUMMARY:${esc(text)}`,
    `STATUS:${done ? 'COMPLETED' : 'NEEDS-ACTION'}`, ...(done ? [`COMPLETED:${s}`, 'PERCENT-COMPLETE:100'] : []),
    'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
}

// Plain notes keep their own words (display adds the quantity, "1 Milk"); food items use display.
const mealieText = (it) => norm((!it.isFood && it.note) || it.display || it.note || it.food?.name || '');

export class GroceryBridge {
  #url; #token; #store; #stateFile; #pairs; #timer = null; #busy = false; #again = false; log;

  constructor({ url, token, dir, stateFile = '/data/grocery-bridge.json', pairs = DEFAULT_PAIRS, timeZone = 'UTC', log = console } = {}) {
    this.#url = String(url).replace(/\/+$/, '');
    this.#token = token;
    this.#store = new CalendarStore(dir, { timeZone });
    this.#stateFile = stateFile;
    this.#pairs = pairs;
    this.log = log;
  }

  async #api(method, path, body) {
    const res = await fetch(`${this.#url}${path}`, {
      method, signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${this.#token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`Mealie ${method} ${path} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
    const t = await res.text();
    return t ? JSON.parse(t) : null;
  }

  #readState() { try { return JSON.parse(readFileSync(this.#stateFile, 'utf8')); } catch { return { pairs: {} }; } }
  #writeState(s) { const tmp = `${this.#stateFile}.${randomUUID().slice(0, 8)}.tmp`; writeFileSync(tmp, JSON.stringify(s, null, 1), { mode: 0o600 }); renameSync(tmp, this.#stateFile); }

  /** Find (or make, or rename) each pair's Mealie list. */
  async #lists() {
    const all = (await this.#api('GET', '/api/households/shopping/lists?perPage=-1')).items ?? [];
    for (const p of this.#pairs) {
      let l = p.list ? all.find((x) => x.id === p.list) : all.find((x) => key(x.name) === key(p.name));
      if (!l) { l = await this.#api('POST', '/api/households/shopping/lists', { name: p.name }); this.log.log(`[groceries] made Mealie list "${p.name}"`); }
      else if (p.name && l.name !== p.name) {
        const full = await this.#api('GET', `/api/households/shopping/lists/${l.id}`);
        await this.#api('PUT', `/api/households/shopping/lists/${l.id}`, { ...full, name: p.name });
        this.log.log(`[groceries] renamed Mealie list "${l.name}" to "${p.name}"`);
      }
      p.list = l.id;
    }
  }

  #calItems(cal) {
    const out = new Map();
    for (const o of this.#store.list(cal)) { const t = parseTodo(o.text); if (t) out.set(t.uid, { ...t, file: o.name }); }
    return out;
  }

  #writeCal(cal, item) {
    const file = item.file ?? `${item.uid}.ics`;
    this.#store.put(cal, file, todoText(item));
    return file;
  }

  async #mealieItems(listId) {
    const l = await this.#api('GET', `/api/households/shopping/lists/${listId}`);
    const out = new Map();
    for (const it of l.listItems ?? []) out.set(it.id, { id: it.id, text: mealieText(it), done: Boolean(it.checked), raw: it });
    return out;
  }

  async #mealieUpdate(m, { text, done }) {
    const body = { ...m.raw, checked: done };
    if (text !== m.text && !m.raw.food && !m.raw.isFood) { body.note = text; body.display = text; }
    await this.#api('PUT', `/api/households/shopping/items/${m.id}`, body);
  }

  async #syncPair(p, st) {
    const C = this.#calItems(p.calendar);
    const M = await this.#mealieItems(p.list);
    const links = st.links ?? [];
    const next = [];
    const usedC = new Set(); const usedM = new Set();
    let n = 0;
    for (const L of links) {
      const c = C.get(L.uid); const m = M.get(L.mid);
      if (!c && !m) continue;
      if (!c) { await this.#api('DELETE', `/api/households/shopping/items/${m.id}`); usedM.add(m.id); n++; continue; }
      if (!m) { this.#store.delete(p.calendar, c.file); usedC.add(c.uid); n++; continue; }
      usedC.add(c.uid); usedM.add(m.id);
      const cChanged = c.text !== L.text || c.done !== L.done;
      const mChanged = m.text !== L.text || m.done !== L.done;
      let now = { text: c.text, done: c.done };
      if (cChanged && (c.text !== m.text || c.done !== m.done)) { await this.#mealieUpdate(m, c); n++; }
      else if (mChanged && (c.text !== m.text || c.done !== m.done)) { now = { text: m.text, done: m.done }; this.#writeCal(p.calendar, { ...c, ...now }); n++; }
      next.push({ uid: c.uid, mid: m.id, ...now });
    }
    // First sight: pair up same-named items so a first run doesn't double everything.
    const freeM = [...M.values()].filter((m) => !usedM.has(m.id));
    for (const c of C.values()) {
      if (usedC.has(c.uid)) continue;
      const i = freeM.findIndex((m) => key(m.text) === key(c.text));
      if (i >= 0) {
        const m = freeM.splice(i, 1)[0];
        if (m.done !== c.done) { await this.#mealieUpdate(m, c); n++; }
        next.push({ uid: c.uid, mid: m.id, text: c.text, done: c.done });
        continue;
      }
      const made = await this.#api('POST', '/api/households/shopping/items', { shoppingListId: p.list, note: c.text, display: c.text, checked: c.done, quantity: 0, isFood: false });
      // Mealie merges a same-named item into the one already there (updatedItems) instead of making one.
      const mid = made?.createdItems?.[0]?.id ?? made?.updatedItems?.[0]?.id ?? made?.id;
      if (!mid) throw new Error('Mealie made an item but did not say its id');
      next.push({ uid: c.uid, mid, text: c.text, done: c.done }); n++;
    }
    for (const m of freeM) {
      if (!m.text) continue;
      const uid = randomUUID();
      this.#writeCal(p.calendar, { uid, text: m.text, done: m.done });
      next.push({ uid, mid: m.id, text: m.text, done: m.done }); n++;
    }
    return { links: next, changes: n };
  }

  async runOnce() {
    if (this.#busy) { this.#again = true; return; }
    this.#again = false;
    this.#busy = true;
    try {
      await this.#lists();
      const state = this.#readState();
      let total = 0;
      for (const p of this.#pairs) {
        const st = state.pairs[p.calendar] ?? {};
        const { links, changes } = await this.#syncPair(p, st);
        state.pairs[p.calendar] = { list: p.list, links, at: new Date().toISOString() };
        total += changes;
        if (changes) this.log.log(`[groceries] ${p.calendar} <-> Mealie "${p.name}": ${changes} change(s)`);
      }
      this.#writeState(state);
      if (total) this.onSynced?.();
    } catch (e) {
      this.log.warn(`[groceries] sync failed: ${e.message}`);
    } finally { this.#busy = false; }
    if (this.#again) await this.runOnce();
  }

  /** Called after a cycle that changed something, on either side. */
  onSynced = null;

  /** Lists that just changed here: send ours to Mealie now rather than at the next cycle. */
  nudge(calendars) {
    if (calendars.some((id) => this.#pairs.some((p) => p.calendar === id))) return this.runOnce();
    return undefined;
  }

  start(everyMs = 5000) {
    this.runOnce();
    // Skip a beat rather than queue one when a cycle runs long: only a real change asks for a rerun.
    this.#timer = setInterval(() => { if (!this.#busy) this.runOnce(); }, everyMs);
    this.#timer.unref?.();
    return this;
  }
}

/** From env: on when Mealie has a URL and token, unless GROCERY_BRIDGE=off. */
export function startGroceryBridge({ dir, timeZone } = {}) {
  const url = process.env.MEALIE_URL; const token = process.env.MEALIE_TOKEN;
  const cfg = process.env.GROCERY_BRIDGE ?? '';
  if (!url || !token || cfg === 'off') return null;
  let pairs = DEFAULT_PAIRS;
  if (cfg.trim().startsWith('[')) pairs = JSON.parse(cfg);
  const everyMs = Number(process.env.GROCERY_BRIDGE_MS) || 5000;
  console.log(`[groceries] syncing ${pairs.map((p) => p.calendar).join(', ')} with Mealie every ${everyMs / 1000}s`);
  return new GroceryBridge({ url, token, dir, timeZone, pairs: pairs.map((p) => ({ ...p })) }).start(everyMs);
}
