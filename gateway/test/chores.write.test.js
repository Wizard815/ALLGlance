// Ticking and editing lastGLANCE chores through its (encrypted) synced file, and the questions
// an agent asks before an edit (preview_change).
import { describe, it, beforeEach } from 'node:test';
import { equal, ok, match, deepEqual, rejects } from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gateway } from '../src/gateway.js';
import { Roster } from '../src/identity/roster.js';
import { LastglanceAdapter } from '../src/adapters/LastglanceAdapter.js';
import { readSnapshot, updateSnapshot } from '../src/lib/syncSnapshot.js';
import { today } from '../src/mcp/format.js';

const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();

async function encrypt(doc, pass) {
  const salt = new Uint8Array(16).fill(7), iv = new Uint8Array(12).fill(3);
  const mat = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' }, mat, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  return { v: 1, enc: 'AES-GCM-256', data: Buffer.concat([salt, iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(JSON.stringify(doc))))]).toString('base64') };
}
const data = () => ({
  categories: [{ id: id(90), name: 'Home', sortOrder: 0, updatedAt: ago(90) }],
  users: [{ id: id(50), name: 'Sam', updatedAt: ago(90) }, { id: id(51), name: 'Dana', updatedAt: ago(90) }],
  chores: [
    { id: id(1), name: 'Mop kitchen', categorySyncId: id(90), sortOrder: 0, targetCadenceDays: 14, details: 'Blue bucket', assignedUserSyncIds: [id(50)], createdAt: ago(90), updatedAt: ago(90), someNewField: 5 },
    { id: id(2), name: 'Mop bathroom', categorySyncId: id(90), sortOrder: 1, targetCadenceDays: 7, assignedUserSyncIds: [], createdAt: ago(90), updatedAt: ago(90) },
  ],
  completionEvents: [{ id: id(20), choreSyncId: id(1), completedAt: ago(20), updatedAt: ago(20), note: null, source: 'manual', completedByUserSyncId: null }],
  settings: { multiUserEnabled: true }, tombstones: {},
});

describe('lastGLANCE chores can be ticked and edited', () => {
  let gw, dir, file, config;
  const SAM = { kind: 'person', name: 'sam', owner_id: id(50), ids: [id(50)] };
  const HOUSE = { kind: 'household', name: 'kitchen', ids: [] };
  const run = async (scope, name, args) => JSON.parse((await gw.registerMcpTools(scope).find((t) => t.name === name).handler(args)).content[0].text);
  const stored = async () => (await readSnapshot({ dir, filename: 'lastglance-sync.json', passphrase: config.sync.passphrase })).doc.data;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'chores-'));
    await mkdir(join(dir, 'lastglance'));
    file = join(dir, 'lastglance', 'lastglance-sync.json');
    config = { sync: { dir, passphrase: 'pw' }, lastglance: { enabled: true, webUrl: '' }, playwright: {} };
    await writeFile(file, JSON.stringify(await encrypt({ schemaVersion: 1, appId: 'lastglance', version: 2, lastModified: ago(1), data: data() }, 'pw')));
    gw = new Gateway();
    const real = new LastglanceAdapter({ config, roster: new Roster() });
    const a = gw.adapter('lastglance');
    for (const m of ['readChores', 'tickChore', 'editChore', 'previewChore']) a[m] = (...x) => real[m](...x);
  });

  it('ticks a chore for the person asking, and says what it ticked', async () => {
    const r = await run(SAM, 'allglance_tick_chore', { chore: 'mop kitchen' });
    deepEqual(r, { ticked: { id: id(1), title: 'Mop kitchen', done: true, by: 'Sam', on: today() } });
    const d = await stored();
    equal(d.completionEvents.length, 2);
    const e = d.completionEvents[1];
    deepEqual([e.choreSyncId, e.source, e.completedByUserSyncId, e.updatedAt], [id(1), 'manual', id(50), e.completedAt]);
    const c = (await run(SAM, 'allglance_list_chores', {})).chores.find((x) => x.id === id(1));
    deepEqual([c.last_done, c.overdue], [today(), false]);
  });

  it('twice in a row is one tick; from the household it is nobody\'s unless named', async () => {
    equal((await run(HOUSE, 'allglance_tick_chore', { chore: id(1), done_by: 'dana' })).ticked.by, 'Dana');
    ok((await run(HOUSE, 'allglance_tick_chore', { chore: id(1) })).already_ticked);
    equal((await stored()).completionEvents.length, 2);
    equal((await run(HOUSE, 'allglance_tick_chore', { chore: id(2) })).ticked.by, null);
    await rejects(run(HOUSE, 'allglance_tick_chore', { chore: id(2), done_by: 'Nobody' }), /no person "Nobody"\. People: Sam, Dana\. Nothing was changed/);
  });

  it('takes a wrong tick back with a tombstone, so other devices drop it too; old history stays', async () => {
    await run(SAM, 'allglance_tick_chore', { chore: 'Mop kitchen' });
    const ev = (await stored()).completionEvents[1];
    const r = await run(SAM, 'allglance_tick_chore', { chore: 'Mop kitchen', done: false });
    equal(r.unticked.title, 'Mop kitchen');
    const d = await stored();
    deepEqual(d.completionEvents.map((e) => e.id), [id(20)]);
    ok(new Date(d.tombstones[ev.id]) > new Date(ev.updatedAt));
    await rejects(run(SAM, 'allglance_tick_chore', { chore: 'Mop kitchen', done: false }), /Older ticks are taken back in lastGLANCE/);
    equal((await stored()).completionEvents.length, 1);
  });

  it('edits only what was asked, keeps fields it does not know, and stamps it newer', async () => {
    await run(SAM, 'allglance_edit_chore', { chore: 'mop kitchen', every_days: 7, owner: 'Dana' });
    const c = (await stored()).chores[0];
    deepEqual([c.name, c.targetCadenceDays, c.details, c.someNewField, c.assignedUserSyncIds], ['Mop kitchen', 7, 'Blue bucket', 5, [id(51)]]);
    ok(new Date(c.updatedAt) > new Date(ago(1)));
    equal(JSON.parse(await readFile(file, 'utf8')).enc, 'AES-GCM-256', 'still encrypted');
    deepEqual(await readdir(join(dir, 'lastglance')), ['lastglance-sync.json'], 'no leftovers');
  });

  it('asks in words before an edit, and has nothing to ask before a tick', async () => {
    const ask = async (tool, args) => run(SAM, 'preview_change', { tool, arguments: args });
    deepEqual(await ask('allglance_edit_chore', { chore: 'mop kitchen', title: 'Mop floors', every_days: 7, owner: 'dana' }),
      { what: 'change the chore "Mop kitchen": name "Mop kitchen" to "Mop floors", every (days) 14 to 7, owner "Sam" to "Dana"' });
    deepEqual(await ask('allglance_tick_chore', { chore: 'mop kitchen' }), { what: null });
    match((await ask('allglance_edit_chore', { chore: 'mop', every_days: 3 })).error, /Several on the chores list match "mop"/);
    match((await ask('allglance_edit_chore', { chore: 'mop kitchen' })).error, /at least one change/);
    equal((await stored()).chores[0].name, 'Mop kitchen', 'asking changed nothing');
  });

  it('refuses bad input, guests and a missing file without writing', async () => {
    const was = await readFile(file, 'utf8');
    await rejects(run(SAM, 'allglance_tick_chore', { chore: 'mop kitchen', date: '2999-01-01' }), /in the future/);
    await rejects(run(SAM, 'allglance_edit_chore', { chore: 'mop kitchen', every_days: 0 }), /whole number of days/);
    await rejects(run({ kind: 'guest', name: 'g', ids: [] }, 'allglance_tick_chore', { chore: 'mop kitchen' }), /guest/);
    equal(await readFile(file, 'utf8'), was);
    config.sync.passphrase = 'wrong';
    await rejects(run(SAM, 'allglance_tick_chore', { chore: 'mop kitchen' }), /cannot decrypt/);
    config.sync.dir = join(dir, 'empty');
    await rejects(run(SAM, 'allglance_tick_chore', { chore: 'mop kitchen' }), /has not synced yet/);
  });

  it('never loses what the app uploads meanwhile, nor another write of ours', async () => {
    const plain = join(dir, 'p.json');
    await writeFile(plain, JSON.stringify({ data: { n: [] } }));
    let first = true;
    const { writeFileSync } = await import('node:fs');
    await updateSnapshot({ dir, filename: 'p.json' }, (d) => {
      if (first) { first = false; writeFileSync(plain, JSON.stringify({ data: { n: ['from the app'] } })); }
      d.n.push('ours');
    });
    await Promise.all([1, 2, 3].map((x) => updateSnapshot({ dir, filename: 'p.json' }, (d) => { d.n.push(x); })));
    deepEqual(JSON.parse(await readFile(plain, 'utf8')).data.n, ['from the app', 'ours', 1, 2, 3]);
  });
});
