// The MCP tool surface of the AllGLANCE gateway: a deliberately small set that
// covers all four apps, with descriptions written to help an agent choose.
//
//   read   allglance_get_day · allglance_list_tasks · allglance_list_chores ·
//          allglance_list_milestones · allglance_list_users · allglance_whoami
//   write  allglance_create_task · allglance_update_task
//   plus   vikunja_native_find_action / do_action / filter_syntax (Vikunja's own
//          discovery tools, for anything the above cannot do)
//
// Writes go to where the task lives: Vikunja (shared household tasks) or
// dayGLANCE (the personal day plan, through its MCP). lastGLANCE and lifeGLANCE
// are read-only here: their apps own that data.
//
// `gw` is the gateway as one caller sees it (Gateway.as(scope)): what a household or
// person token may not see never reaches these handlers.

import { compactTask, compactBlock, compactChore, compactMilestone, byDue, today } from './format.js';

const json = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const DATE = 'YYYY-MM-DD';

// The SDK passes arguments through unchecked, so the schema's formats and enums
// are enforced here: a word like "tomorrow" in a date would otherwise compare
// as text and quietly return the wrong tasks, or reach the app as is.
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().startsWith(s);
const bad = (msg, write = true) => { throw new Error(write ? `${msg} Nothing was changed.` : msg); };
function check(args, { days = [], start, oneOf = {}, priority = false, write = false } = {}) {
  const fail = (msg) => bad(msg, write);
  for (const k of days) if (args[k] !== undefined && args[k] !== null && !isDay(String(args[k]))) fail(`${k} must be a real date as ${DATE} (e.g. ${today()}), got "${args[k]}".`);
  if (start && args.start !== undefined) {
    const s = String(args.start);
    const ok = args.all_day ? isDay(s) : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s) && isDay(s.slice(0, 10)) && +s.slice(11, 13) < 24 && +s.slice(14) < 60;
    if (!ok) fail(`start must be "YYYY-MM-DD HH:MM" (24-hour)${args.all_day ? ', or just YYYY-MM-DD with all_day' : ''}, got "${s}".`);
  }
  for (const [k, values] of Object.entries(oneOf)) if (args[k] !== undefined && !values.includes(args[k])) fail(`${k} must be one of ${values.join(', ')}, got "${args[k]}".`);
  if (priority && args.priority !== undefined && !(Number.isInteger(args.priority) && args.priority >= 0 && args.priority <= 5)) fail(`priority must be a whole number 0-5 (0 none … 5 do now), got ${JSON.stringify(args.priority)}.`);
}
const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false };

/** Turn transport failures into something an agent can act on (and not retry blindly). */
export function explain(err, source) {
  const msg = String(err?.message ?? err);
  const app = source === 'dayglance' ? 'dayGLANCE' : source === 'vikunja' ? 'Vikunja' : (source ?? 'a backing service');
  if (/-> (401|403) /.test(msg)) return new Error(`${app} refused the gateway's credentials (HTTP ${/-> (\d+) /.exec(msg)[1]}). The operator needs to check the API token in the gateway's configuration; retrying will not help.`);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|timed? ?out|aborted/i.test(`${msg} ${err?.cause?.code ?? ''}`)) {
    return new Error(`${app} is temporarily unreachable. Nothing was changed; try again shortly.`);
  }
  return err;
}

const LIST = { type: 'string', description: 'List id or name, from allglance_list_items.' };
const ALSO_ON = 'Other lists (id or name) this same item is also on. It is one shared item: ticking it off or changing it on any of them changes it on all.';

/** Tools for the gateway's own to-do lists (the family dashboards), only where there are any. */
function listTools(lists) {
  const text = (v, name) => { if (v !== undefined && !String(v ?? '').trim()) bad(`${name} is empty.`); };
  const names = (v) => { if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))) bad('also_on must be a list of list names.'); };
  return [
    {
      name: 'allglance_list_items',
      description:
        'Read the to-do lists shown on the wall dashboards (such as Family tasks, Household tasks, groceries): each list with its items, and also_on for an item that is on more than one list. ' +
        'Start here before changing an item with allglance_update_item. Not for Vikunja or dayGLANCE tasks (allglance_list_tasks).',
      inputSchema: { type: 'object', properties: {
        list: { type: 'string', description: 'Only this list (id or name). Leave out for every list.' },
        status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Default "open".' },
      } },
      annotations: READ,
      handler: async (args = {}) => { check(args, { oneOf: { status: ['open', 'done', 'all'] } }); return json({ lists: lists.read(args) }); },
    },
    {
      name: 'allglance_add_item',
      description:
        'Add an item to a wall dashboard to-do list. To put one task on two lists (say Family and Household), name one in list and the other in also_on: it is then a single shared item, done everywhere once anyone ticks it. ' +
        'Never add it to each list separately. To share an item that already exists use allglance_update_item.',
      inputSchema: { type: 'object', properties: {
        list: LIST,
        title: { type: 'string', description: 'What to do or buy, in the user\'s own words.' },
        due_date: { type: 'string', description: DATE },
        notes: { type: 'string', description: 'Extra details. Everyone who sees any of the lists can read them.' },
        also_on: { type: 'array', items: { type: 'string' }, description: ALSO_ON },
      }, required: ['list', 'title'] },
      annotations: WRITE,
      handler: async ({ list, title, due_date, notes, also_on } = {}) => {
        if (!String(title ?? '').trim()) bad('title is empty.');
        check({ due_date }, { days: ['due_date'], write: true }); names(also_on);
        return json({ added: lists.add({ list, title: String(title).trim(), due_date, notes, also_on }) });
      },
    },
    {
      name: 'allglance_update_item',
      description:
        'Change an item on a wall dashboard to-do list: tick it off or reopen it, rename it, change its due date or notes, or share it with another list through also_on. ' +
        'also_on is the full set of other lists, so [] takes it off the others and leaves it on this one. A shared item changes on all its lists. It cannot delete an item. New items: allglance_add_item.',
      inputSchema: { type: 'object', properties: {
        list: LIST,
        item: { type: 'string', description: 'The item\'s id or title on that list.' },
        done: { type: 'boolean', description: 'true = tick it off, false = reopen it.' },
        title: { type: 'string', description: 'New title.' },
        due_date: { type: ['string', 'null'], description: `${DATE}, or null to clear it.` },
        notes: { type: 'string', description: 'New notes; empty clears them.' },
        also_on: { type: 'array', items: { type: 'string' }, description: ALSO_ON },
      }, required: ['list', 'item'] },
      annotations: WRITE,
      handler: async ({ list, item, done, title, due_date, notes, also_on } = {}) => {
        if (!String(item ?? '').trim()) bad('item is required: its id or title.');
        const patch = { done, title, due_date, notes };
        if ([...Object.values(patch), also_on].every((v) => v === undefined)) bad('Give at least one change: done, title, due_date, notes or also_on.');
        if (done !== undefined && typeof done !== 'boolean') bad('done must be true or false.');
        text(title, 'title'); check(patch, { days: ['due_date'], write: true }); names(also_on);
        return json({ updated: lists.update({ list, item: String(item), ...patch, also_on }) });
      },
    },
  ];
}

export function buildTools(gw) {
  return [
    ...(gw.lists ? listTools(gw.lists) : []),
    {
      name: 'allglance_get_day',
      description:
        'Show what is on for one day (default today): dayGLANCE time blocks in time order, plus open Vikunja tasks due that day, ' +
        'and a count of overdue tasks; with Mealie wired in, also meals (that day\'s meal plan: breakfast, lunch, dinner, with recipe slugs); with Omi wired in, also omi_day_summary (Omi\'s summary of that day: headline, overview, and either tags + sections from the bundled day or highlights + decisions; null when Omi has none yet). Use this for "what\'s on today/tomorrow?" questions. ' +
        'For longer lists or filtering use allglance_list_tasks; for chores use allglance_list_chores.',
      inputSchema: {
        type: 'object',
        properties: {
          date: { type: 'string', description: `Day to show, ${DATE}. Defaults to today.` },
          owner_id: { type: 'string', description: 'Only this person\'s items (id from allglance_list_users). Omit for the whole household.' },
        },
      },
      annotations: READ,
      handler: async (args = {}) => { check(args, { days: ['date'] }); return json(await gw.getDay(args.date ?? today(), args.owner_id ?? null)); },
    },
    {
      name: 'allglance_list_tasks',
      description:
        'List tasks from Vikunja and dayGLANCE (inbox and scheduled). By default only open tasks, soonest due first, at most 50. ' +
        'Narrow with filters rather than reading everything. Each task shows its source and id; pass both to allglance_update_task. ' +
        'Not for chores (allglance_list_chores) or life milestones (allglance_list_milestones). ' +
        'For Vikunja-specific queries (labels, saved filters) use vikunja_native_find_action.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['open', 'done', 'all'], description: 'Default "open".' },
          source: { type: 'string', enum: ['vikunja', 'dayglance'], description: 'Only tasks from this app.' },
          owner_id: { type: 'string', description: 'Only this person\'s tasks (id from allglance_list_users).' },
          due_on_or_before: { type: 'string', description: `${DATE}. Tasks due on or before this day; use it for "overdue" (yesterday) or "this week". Undated tasks are excluded.` },
          due_on_or_after: { type: 'string', description: `${DATE}. Tasks due on or after this day. Undated tasks are excluded.` },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50. If more match, "truncated" is true: narrow the filters.' },
        },
      },
      annotations: READ,
      handler: async (args = {}) => {
        check(args, { days: ['due_on_or_before', 'due_on_or_after'], oneOf: { status: ['open', 'done', 'all'], source: ['vikunja', 'dayglance'] } });
        return json(await gw.listTasks(args));
      },
    },
    {
      name: 'allglance_list_chores',
      description:
        'List recurring household chores from lastGLANCE: when each was last done, how often it should be (every_days), when it is next due, and whether it is overdue. ' +
        'Use for "what chores are overdue?" or "when did we last clean X?". Read-only: chores are logged in the lastGLANCE app ' +
        '(its "send to dayGLANCE" button turns an overdue chore into a day-plan task).',
      inputSchema: {
        type: 'object',
        properties: {
          overdue_only: { type: 'boolean', description: 'Only overdue chores. Default false.' },
          owner_id: { type: 'string', description: 'Only chores assigned to this person.' },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
        },
      },
      annotations: READ,
      handler: async (args = {}) => json(await gw.listChores(args)),
    },
    {
      name: 'allglance_list_milestones',
      description:
        'List life-timeline milestones from lifeGLANCE (dated life events such as "moved house"), most recent first. ' +
        'Use for questions about past or upcoming life events. Read-only. Optionally limit to a date range.',
      inputSchema: {
        type: 'object',
        properties: {
          from: { type: 'string', description: `${DATE}. Milestones on or after this day.` },
          to: { type: 'string', description: `${DATE}. Milestones on or before this day.` },
          limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 50.' },
        },
      },
      annotations: READ,
      handler: async (args = {}) => { check(args, { days: ['from', 'to'] }); return json(await gw.listMilestones(args)); },
    },
    {
      name: 'allglance_list_users',
      description:
        'List the household members known across the apps (id and name). Call it to turn a name ("Dad") into the owner_id the other tools take. Cheap; once per conversation is enough.',
      inputSchema: { type: 'object', properties: {} },
      annotations: READ,
      handler: async () => json({ users: await gw.refreshRoster() }),
    },
    {
      name: 'allglance_whoami',
      description:
        'Say what this connection may see: scope "admin" (everything), "household" (shared items and everyone\'s non-private items) ' +
        'or "person" (household plus their own private items, with their owner_id). Call it once to check the token is the one you expect. ' +
        'To list the household members use allglance_list_users.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      annotations: READ,
      handler: async (args = {}) => {
        const extra = Object.keys(args ?? {});
        if (extra.length) bad(`allglance_whoami takes no arguments, got ${extra.join(', ')}.`, false);
        return json(gw.whoami());
      },
    },
    {
      name: 'allglance_create_task',
      description:
        'Create a task. Default source "vikunja": a shared household task in a Vikunja project (give due_date; optionally owner_id to assign someone). ' +
        'Use source "dayglance" for something that belongs on the personal day plan: give start ("YYYY-MM-DD HH:MM") to put it on the calendar, ' +
        'or omit start for an inbox task (only inbox tasks keep priority and due date). Returns the created task with its id. ' +
        'To change an existing task use allglance_update_task instead.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short task title, in the user\'s own words.' },
          source: { type: 'string', enum: ['vikunja', 'dayglance'], description: 'Default "vikunja".' },
          due_date: { type: 'string', description: `${DATE}. Vikunja due date, or a dayGLANCE inbox deadline.` },
          priority: { type: 'integer', minimum: 0, maximum: 5, description: '0 none, 1 low, 2 medium, 3 high, 4 urgent, 5 do now. dayGLANCE only has 0-3 (higher is capped) and only on inbox tasks: ignored when start is given.' },
          owner_id: { type: 'string', description: 'Assign to this person (id from allglance_list_users): Vikunja assignee, or the dayGLANCE member the block belongs to. With a person token it defaults to that person.' },
          project: { type: ['string', 'integer'], description: 'Vikunja: project name or id. Defaults to the household default project (Inbox).' },
          start: { type: 'string', description: 'dayGLANCE: "YYYY-MM-DD HH:MM" to schedule it on the calendar (or "YYYY-MM-DD" with all_day).' },
          duration_minutes: { type: 'integer', description: 'dayGLANCE: length when scheduled. Default 30.' },
          all_day: { type: 'boolean', description: 'dayGLANCE: an all-day item (start is then just the date).' },
          notes: { type: 'string', description: 'Free-text notes: the Vikunja task description, or the dayGLANCE notes.' },
          repeat: {
            type: 'object',
            description: 'dayGLANCE with start: make ONE repeating series instead of many tasks. ' +
              'frequency daily|weekly|biweekly (every 2 weeks)|monthly|yearly; days_of_week ["thu"]; until YYYY-MM-DD (last day, inclusive) and/or count. No other intervals.',
            properties: {
              frequency: { type: 'string', enum: ['daily', 'weekly', 'biweekly', 'monthly', 'yearly'] },
              days_of_week: { type: 'array', items: { type: 'string', enum: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] } },
              day_of_month: { type: 'integer', minimum: 1, maximum: 31 },
              until: { type: 'string', description: DATE },
              count: { type: 'integer', minimum: 1, maximum: 1000 },
            },
            required: ['frequency'],
          },
        },
        required: ['title'],
      },
      annotations: WRITE,
      handler: async (args = {}) => {
        if (!String(args.title ?? '').trim()) bad('title is empty.');
        check(args, { days: ['due_date'], start: true, priority: true, oneOf: { source: ['vikunja', 'dayglance'] }, write: true });
        if (args.repeat !== undefined && (args.source !== 'dayglance' || !args.start)) bad('repeat needs source "dayglance" and a start: only dayGLANCE keeps repeating series.', true);
        try {
          const { task, source } = await gw.createTask(args);
          return json({ created: compactTask(task), source });
        } catch (err) {
          throw explain(err, args?.source ?? 'vikunja');
        }
      },
    },
    {
      name: 'allglance_update_task',
      description:
        'Change an existing task where it lives: mark it done or not done, rename it, change its priority or due date, or (dayGLANCE) put it on the calendar with start. ' +
        'Needs the task\'s source and id from allglance_list_tasks or allglance_get_day. Only the fields you pass change. It cannot delete tasks. ' +
        'To create a new task use allglance_create_task.',
      inputSchema: {
        type: 'object',
        properties: {
          source: { type: 'string', enum: ['vikunja', 'dayglance'], description: 'Where the task lives, exactly as listed next to its id. lastGLANCE and lifeGLANCE are read-only here.' },
          id: { type: 'string', description: 'The task id exactly as listed.' },
          done: { type: 'boolean', description: 'true = complete it, false = reopen it.' },
          title: { type: 'string', description: 'New title.' },
          priority: { type: 'integer', minimum: 0, maximum: 5, description: '0 none, 1 low, 2 medium, 3 high, 4 urgent, 5 do now. dayGLANCE only has 0-3.' },
          due_date: { type: ['string', 'null'], description: `${DATE}, or null to clear the due date.` },
          start: { type: 'string', description: 'dayGLANCE only: "YYYY-MM-DD HH:MM" to schedule or move it on the calendar.' },
          duration_minutes: { type: 'integer', description: 'dayGLANCE only: length when scheduling.' },
          notes: { type: 'string', description: 'dayGLANCE only.' },
        },
        required: ['source', 'id'],
      },
      annotations: WRITE,
      handler: async ({ source, id, ...patch } = {}) => {
        if (!['vikunja', 'dayglance'].includes(source)) {
          bad(`source must be vikunja or dayglance, got "${source}".${['lastglance', 'lifeglance'].includes(source) ? ` ${source} data is read-only here; change it in that app.` : ''}`);
        }
        if (!String(id ?? '').trim()) bad('id is required: take it from allglance_list_tasks or allglance_get_day.');
        check(patch, { days: ['due_date'], start: true, priority: true, write: true });
        if (!['done', 'title', 'priority', 'due_date', 'start', 'notes'].some((k) => patch[k] !== undefined)) {
          bad('Give at least one change: done, title, priority, due_date, start or notes.');
        }
        try {
          const { task } = await gw.updateTask(source, id, patch);
          return json({ updated: compactTask(task) });
        } catch (err) {
          throw explain(err, source);
        }
      },
    },
  ];
}

export { byDue };
