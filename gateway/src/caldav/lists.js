// The gateway's to-do lists (Family tasks, Household tasks, …) in plain terms, for the MCP tools:
// read, add, change, and put one to-do on several lists (links.js). The same access rules as over
// CalDAV: a caller only ever hears about lists its token reads, and changes need write.

import { randomUUID } from 'node:crypto';
import { access } from './store.js';
import { newTodo, patchTodo, plainTodo } from './ical.js';

const fail = (message, status = 400) => Object.assign(new Error(`${message} Nothing was changed.`), { status });
const low = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** `write({calendar, name, uid, kind, by, after})` stores and logs one change. */
export function todoLists({ store, write, scope, by }) {
  const mine = () => store.calendars().filter((c) => c.kind === 'todo').map((c) => ({ ...c, ...access(c, scope) })).filter((c) => c.read);
  const label = (c) => c.name || c.id;

  function find(which, forWrite) {
    const all = mine();
    const c = all.find((x) => x.id === which) ?? all.find((x) => low(label(x)) === low(which));
    if (!c) throw fail(`No list "${which}". Lists: ${all.map((x) => `${x.id} (${label(x)})`).join(', ') || 'none this token may read'}.`, 404);
    if (forWrite && !c.write) throw fail(`This token may read ${label(c)} but not change it.`, 403);
    return c;
  }

  function item(list, which) {
    const all = store.list(list.id);
    const byId = all.find((o) => o.info.uid === which);
    if (byId) return byId;
    const t = all.map((o) => ({ o, ...plainTodo(o.text) }));
    for (const pick of [t.filter((x) => low(x.title) === low(which)), low(which) ? t.filter((x) => low(x.title).includes(low(which))) : []]) {
      const open = pick.filter((x) => !x.done);
      const hits = open.length ? open : pick;
      if (hits.length === 1) return hits[0].o;
      if (hits.length > 1) throw fail(`Several items on ${label(list)} match "${which}": ${hits.slice(0, 8).map((x) => `${x.title} (id ${x.o.info.uid})`).join('; ')}. Pass the id.`, 409);
    }
    throw fail(`Nothing called "${which}" on ${label(list)}.`, 404);
  }

  const view = (list, o) => {
    const readable = mine();
    const also = store.links.others(list.id, o.name).map((p) => readable.find((c) => c.id === p.calendar)).filter(Boolean).map((c) => c.id);
    return { id: o.info.uid, ...plainTodo(o.text), ...(also.length ? { also_on: also } : {}) };
  };

  /** Make the item be on exactly these other lists (of those this caller can read). */
  function shareTo(list, o, wanted) {
    const targets = [...new Map((wanted ?? []).map((w) => find(w, true)).filter((c) => c.id !== list.id).map((c) => [c.id, c])).values()];
    const now = store.links.others(list.id, o.name);
    const readable = mine();
    const gone = now.filter((p) => readable.some((c) => c.id === p.calendar) && !targets.some((t) => t.id === p.calendar));
    const fresh = targets.filter((t) => !now.some((p) => p.calendar === t.id));
    // Check everything first, so a refusal leaves nothing half done.
    for (const p of gone) find(p.calendar, true);
    for (const t of fresh) if (store.findUid(t.id, o.info.uid)) throw fail(`${label(t)} already has its own copy of this item. Remove that one first.`, 409);
    return () => {
      for (const p of gone) write({ calendar: p.calendar, name: p.name, uid: o.info.uid, kind: 'delete', by, after: null });
      for (const t of fresh) {
        const name = store.get(t.id, o.name) ? `${randomUUID()}.ics` : o.name;
        write({ calendar: t.id, name, uid: o.info.uid, kind: 'add', by, after: store.get(list.id, o.name).text });
        store.links.add({ calendar: list.id, name: o.name }, { calendar: t.id, name });
      }
    };
  }

  return {
    read({ list, status = 'open' } = {}) {
      const which = list === undefined ? mine() : [find(list)];
      return which.map((c) => ({
        id: c.id, name: label(c), can_change: c.write,
        items: store.list(c.id).map((o) => view(c, o)).filter((i) => status === 'all' || i.done === (status === 'done')),
      }));
    },

    add({ list, title, due_date, notes, also_on }) {
      const c = find(list, true);
      const uid = randomUUID(); const name = `${uid}.ics`;
      const text = newTodo({ uid, title, due_date, notes });
      const others = (also_on ?? []).map((w) => find(w, true)); // refuse before writing
      write({ calendar: c.id, name, uid, kind: 'add', by, after: text });
      shareTo(c, store.get(c.id, name), others.map((x) => x.id))();
      return { list: c.id, item: view(c, store.get(c.id, name)) };
    },

    update({ list, item: which, also_on, ...patch }) {
      const c = find(list, true);
      const o = item(c, which);
      const share = also_on === undefined ? null : shareTo(c, o, also_on);
      if (Object.values(patch).some((v) => v !== undefined)) write({ calendar: c.id, name: o.name, uid: o.info.uid, kind: 'edit', by, after: patchTodo(o.text, patch) });
      share?.();
      return { list: c.id, item: view(c, store.get(c.id, o.name)) };
    },
  };
}
