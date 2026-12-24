// lastGLANCE adapter — chore recency data (DESIGN.md §4.3).
//
// lastGLANCE stores chore history in localStorage. Its GLANCE-intents transport
// (src/intents/*) preserves ownership via assigned_user_sync_ids and
// completed_by_user_id on chore envelopes. This adapter reads localStorage
// (via the Playwright fallback) and normalizes chore records, mapping
// assigned_user_sync_ids -> owner_id.

import { BaseAdapter } from './BaseAdapter.js';
import { Roster } from '../identity/roster.js';
import LocalStorageReader from '../transport/LocalStorageReader.js';
import config from '../config.js';
import { randomUUID } from 'node:crypto';
import { readSnapshot, updateSnapshot } from '../lib/syncSnapshot.js';
import { low, pickOne } from '../lib/pick.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SAME_TICK_MS = 5 * 60 * 1000;  // ticked twice in a row: one tick
const UNTICK_MS = 2 * DAY_MS;        // unticking is for mistakes, not for clearing history

const fail = (message, status = 400) => Object.assign(new Error(`${message} Nothing was changed.`), { status });
/** A stamp newer than `prev`, so the app's newest-wins merge takes our copy even if a clock runs ahead. */
const after = (now, prev) => new Date(Math.max(now, (Date.parse(prev) || 0) + 1)).toISOString();

export class LastglanceAdapter extends BaseAdapter {
  source = 'lastglance';
  label = 'lastGLANCE';

  #roster;
  #reader;

  constructor(opts) {
    super(opts);
    this.enabled = opts.config.lastglance.enabled;
    this.#roster = opts.roster;
    this.#reader = new LocalStorageReader({
      webUrl: opts.config.lastglance.webUrl,
      headless: opts.config.playwright.headless,
      timeoutMs: opts.config.playwright.timeoutMs,
    });
  }

  /**
   * Chores from lastGLANCE's own synced snapshot (lastglance-sync.json):
   * { chores, categories, completionEvents, users }. lastGLANCE keeps its data in
   * IndexedDB, so the snapshot is the only server-readable copy.
   */
  async #readSnapshotChores(owner, now = Date.now()) {
    const snap = await readSnapshot({
      dir: this.config.sync.dir,
      filename: 'lastglance-sync.json',
      passphrase: this.config.sync.passphrase,
    });
    if (!snap) return null;
    const { chores = [], categories = [], completionEvents = [], users = [] } = snap.doc.data;
    for (const u of users) if (u?.id) this.#roster.set(String(u.id), u.name ?? 'Unknown', 'lastglance');
    const catName = new Map(categories.map((c) => [c.id, c.name]));
    const lastDone = new Map();
    for (const e of completionEvents) {
      const t = Date.parse(e.completedAt);
      if (!Number.isNaN(t) && t > (lastDone.get(e.choreSyncId) ?? 0)) lastDone.set(e.choreSyncId, t);
    }
    const out = chores.map((c) => {
      const assigned = Array.isArray(c.assignedUserSyncIds) ? c.assignedUserSyncIds : [];
      const last = lastDone.get(c.id) ?? null;
      const cadence = typeof c.targetCadenceDays === 'number' ? c.targetCadenceDays : null;
      const dueMs = last !== null && cadence !== null ? last + cadence * DAY_MS : null;
      return {
        source: 'lastglance',
        id: String(c.id),
        title: c.name ?? '(chore)',
        owner_id: assigned.length ? String(assigned[0]) : null,
        due_date: dueMs !== null ? new Date(dueMs).toLocaleDateString('en-CA') : null,
        completed: false,
        last_completed: last !== null ? new Date(last).toISOString() : null,
        target_cadence_days: cadence,
        // Never-done chores count as overdue only when they have a cadence.
        overdue: cadence === null ? null : dueMs === null ? true : dueMs < now,
        category: catName.get(c.categorySyncId) ?? null,
        extra: c,
      };
    });
    return { chores: owner ? out.filter((c) => c.owner_id === owner) : out };
  }

  async readChores(owner = null) {
    if (this.config.sync?.dir) {
      const r = await this.#readSnapshotChores(owner);
      return r ?? { chores: [] }; // app has not synced yet: empty, never fabricated
    }
    const store = await this.#reader.read({ webUrl: this.config.lastglance.webUrl });
    const chores = [];
    const entries = store['lg-chores'] ?? store['lastglance-chores'] ?? {};
    for (const raw of Object.values(entries)) {
      try {
        const chore = typeof raw === 'string' ? JSON.parse(raw) : raw;
        const assigned = Array.isArray(chore.assigned_user_sync_ids) ? chore.assigned_user_sync_ids : [];
        const ownerId = assigned.length ? String(assigned[0]) : null;
        this.#roster.set(ownerId, chore.owner_name ?? chore.assigned_user_name ?? chore.name ?? 'Unknown', 'lastglance');
        chores.push({
          source: 'lastglance',
          id: String(chore.id ?? chore.sync_id ?? null),
          title: chore.name ?? chore.title ?? '(chore)',
          owner_id: ownerId,
          due_date: null,
          completed: Boolean(chore.completed),
          last_completed: chore.last_completed_at ?? chore.completed_at ?? null,
          extra: chore,
        });
      } catch {
        // skip unparseable entries
      }
    }
    const scoped = owner ? chores.filter((c) => c.owner_id === owner) : chores;
    return { chores: scoped };
  }

  #file() {
    if (!this.config.sync?.dir) throw fail('Chores can only be changed through lastGLANCE\'s synced file (GLANCE_SYNC_DIR is not set).', 501);
    return { dir: this.config.sync.dir, filename: 'lastglance-sync.json', passphrase: this.config.sync.passphrase };
  }

  static #chore(data, which) {
    const all = (data.chores ?? []).map((c) => ({ id: String(c.id), title: c.name ?? '', c }));
    return pickOne(all, which, { where: 'the chores list', fail }).c;
  }

  /** A lastGLANCE person by id or name; null when `who` is empty. */
  static #person(data, who) {
    if (!who) return null;
    const u = (data.users ?? []).find((x) => String(x.id) === who) ?? (data.users ?? []).find((x) => low(x.name) === low(who));
    if (!u) throw fail(`lastGLANCE has no person "${who}". People: ${(data.users ?? []).map((x) => x.name).join(', ') || 'none'}.`, 404);
    return u;
  }

  async #write(change) {
    const r = await updateSnapshot(this.#file(), change);
    if (!r) throw fail('lastGLANCE has not synced yet. Turn on Cloud Sync in lastGLANCE.', 503);
    return r;
  }

  /** What a chore is now, for a question before an edit. */
  async previewChore(which, { owner } = {}) {
    const snap = await readSnapshot(this.#file());
    if (!snap) throw fail('lastGLANCE has not synced yet. Turn on Cloud Sync in lastGLANCE.', 503);
    const c = LastglanceAdapter.#chore(snap.doc.data, which);
    const names = (c.assignedUserSyncIds ?? []).map((id) => (snap.doc.data.users ?? []).find((u) => u.id === id)?.name ?? id);
    return { title: c.name, every_days: c.targetCadenceDays ?? null, notes: c.details || null, owner: names.join(', ') || null, new_owner: LastglanceAdapter.#person(snap.doc.data, owner)?.name ?? null };
  }

  /**
   * Log a chore as done, or take the newest tick back (`done: false`).
   * `by` is who did it (id or name); `callerIds` are the asking person's own ids.
   */
  async tickChore(which, { done = true, by, callerIds = [], date, note } = {}, now = Date.now()) {
    return this.#write((data) => {
      const c = LastglanceAdapter.#chore(data, which);
      if (!UUID.test(c.id)) throw fail(`"${c.name}" comes from an old lastGLANCE version. Open it in lastGLANCE once and save it.`);
      const events = (data.completionEvents ??= []);
      const mine = events.filter((e) => e.choreSyncId === c.id).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
      const nameOf = (id) => (data.users ?? []).find((u) => u.id === id)?.name ?? null;
      const last = mine[0];
      if (!done) {
        if (!last) throw fail(`"${c.name}" was never ticked off.`, 409);
        if (now - Date.parse(last.completedAt) > UNTICK_MS) throw fail(`"${c.name}" was last done ${new Date(last.completedAt).toLocaleDateString('en-CA')}. Older ticks are taken back in lastGLANCE.`, 409);
        data.completionEvents = events.filter((e) => e !== last);
        (data.tombstones ??= {})[last.id] = after(now, last.updatedAt ?? last.completedAt);
        return { id: c.id, title: c.name, done: false, removed_at: last.completedAt, last_completed: mine[1]?.completedAt ?? null };
      }
      const today = new Date(now).toLocaleDateString('en-CA');
      if (date && date > today) throw fail(`${date} is in the future.`);
      const person = LastglanceAdapter.#person(data, by) ?? (data.users ?? []).find((u) => callerIds.includes(String(u.id))) ?? null;
      const at = date && date !== today ? new Date(`${date}T12:00:00`).toISOString() : new Date(now).toISOString();
      const same = mine.find((e) => Math.abs(Date.parse(e.completedAt) - Date.parse(at)) < SAME_TICK_MS);
      if (same) return { id: c.id, title: c.name, done: true, already: true, at: same.completedAt, by: nameOf(same.completedByUserSyncId) };
      events.push({ id: randomUUID(), choreSyncId: c.id, completedAt: at, updatedAt: at, note: note || null, source: 'manual', completedByUserSyncId: person?.id ?? null });
      return { id: c.id, title: c.name, done: true, at, by: person?.name ?? null };
    });
  }

  /** Rename a chore, or change how often, its notes or whose it is. Every other field stays. */
  async editChore(which, { title, every_days, notes, owner } = {}, now = Date.now()) {
    return this.#write((data) => {
      const c = LastglanceAdapter.#chore(data, which);
      const person = LastglanceAdapter.#person(data, owner);
      if (title !== undefined) c.name = title;
      if (every_days !== undefined) c.targetCadenceDays = every_days;
      if (notes !== undefined) c.details = notes || null;
      if (owner !== undefined) c.assignedUserSyncIds = person ? [person.id] : [];
      c.updatedAt = after(now, c.updatedAt);
      return { id: c.id, title: c.name, every_days: c.targetCadenceDays ?? null, notes: c.details ?? null, owner: person?.name ?? undefined };
    });
  }

  async status() {
    if (this.config.sync?.dir) {
      try {
        const r = await this.#readSnapshotChores(null);
        if (!r) return { ok: false, error: 'no lastglance-sync.json yet — enable Cloud Sync in lastGLANCE', label: this.label };
        return { ok: true, count: r.chores.length, label: this.label, mode: 'snapshot' };
      } catch (err) {
        return { ok: false, error: err.message, label: this.label };
      }
    }
    try {
      const store = await this.#reader.read({ webUrl: this.config.lastglance.webUrl });
      const count = Object.keys(store).length;
      return { ok: count > 0, count, label: this.label };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}

export default LastglanceAdapter;
