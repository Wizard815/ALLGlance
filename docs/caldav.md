# Calendars over CalDAV (`/caldav`)

The gateway has two CalDAV addresses:

| Address | What | Login |
|---|---|---|
| `/dav/` | Vikunja's **to-dos** (VTODO), passed straight through. Tasks.org and DAVx5 use this. | Vikunja login, or a household token |
| `/caldav/` | **Events** (VEVENT): dayGLANCE's planner plus calendars the gateway keeps itself (Household, Family …), and **to-do lists** (VTODO) the gateway keeps, each with its own access. Two-way. | any username, a **gateway token** as the password |

`/caldav/` is the one Home Assistant, the wall kiosks, DAVx5 (for Fossify or any phone
calendar) and Thunderbird use for events.

## The calendars

- **dayGLANCE** (`/caldav/calendars/dayglance/`): Wizard's planner, repeating series shown
  as their days, 30 days back to a year ahead. The usual private rule holds: a `#private`
  item only shows for its owner's person token (and admin). By default only the admin
  token and person tokens see it; household tokens (kiosks, HA) do not
  (`CALDAV_DAYGLANCE_READ`, `CALDAV_DAYGLANCE_WRITE`).
  - New events go into dayGLANCE (`dayglance_create_task`). A person token's event is
    theirs. A simple RRULE becomes a dayGLANCE repeat (daily, weekly on days, every two
    weeks, monthly on a day or nth weekday, yearly; UNTIL, COUNT). Any other rule is
    refused and nothing is saved.
  - Edits rename, re-note, move and resize. **Read-only here:** a day of a repeating
    series, imported or device calendar events, switching all-day and timed, moving an
    all-day event. **Delete** is refused: dayGLANCE's connection has no delete, so delete
    in dayGLANCE. A phone app shows these as errors when you try; nothing changes.
  - A repeating event made over CalDAV shows afterwards as its single days.
- **The gateway's own calendars** (`/caldav/calendars/<id>/`): kept as one `.ics` file per
  event under `ALLGLANCE_CALDAV_DIR` (default `/data/caldav`, the data volume). Stored
  exactly as the app sent them, so repeats, exceptions, alarms and time zones survive.
  Fully two-way: add, change, delete. Each has its own read and write list.

- **The gateway's own to-do lists** (`--kind todo`): the same, holding VTODO only. Home
  Assistant's CalDAV integration makes a **todo entity** for each one (add, check off, edit,
  due dates, delete, reorder), and Tasks.org/DAVx5 show it as a list. Use them for group
  task and grocery lists that need their own read and write list; Vikunja's `/dav` can't
  limit a list to some tokens.

`GET /caldav/calendars/<id>/` returns the whole calendar as one `.ics`, for apps that only
subscribe (ICSx5, HA Remote Calendar).

## Making calendars and giving access

Tokens first (`scripts/tokens.mjs`), one per device or person, so each can be cut off alone:

```bash
docker exec allglance node scripts/tokens.mjs add-household ha        # Home Assistant
docker exec allglance node scripts/tokens.mjs add-household kiosk-1   # Anderson Household board
docker exec allglance node scripts/tokens.mjs add-guest kiosk-2       # Anderson Family board: Family calendars only
docker exec allglance node scripts/tokens.mjs add-guest family --authentik family   # the family Authentik login
docker exec allglance node scripts/tokens.mjs add-person <madi's id> madi
```

A **guest** token is calendars only. It sees just the `/caldav` calendars and lists that
name it (or the term `guest`), and their approvals. It gets no tasks, days, chores,
milestones, Omi, dayGLANCE, MCP tools or Vikunja's `/dav`. Use it for anything that should
see the Family calendars and nothing of Household's. A household token (like `kiosk-1`)
also reads Household's shared tasks and days over the REST API.

What goes wrong:

- `*` does not let a guest in. Name the guest, or use `guest`.
- A guest named on the dayGLANCE calendar still doesn't see it: dayGLANCE is never a guest's.
- An old household token called `kiosk-2` keeps working until you revoke it. Revoke it
  first, then add the guest with the same name, so the calendars' access lists still match.

Then the calendars (`scripts/calendars.mjs`). Access terms: a token name, `household`
(every household token), `person` (every person token), `guest` (every guest token),
`owner:<id>`, or `*` (every token except guests). Admin always reads and writes; write
includes read.

```bash
docker exec allglance node scripts/calendars.mjs add household --name "Anderson Household" \
  --color "#c0803a" --write wizard,madi,ha --read kiosk-1
docker exec allglance node scripts/calendars.mjs add family --name "Anderson Family" \
  --color "#4f8a5b" --write wizard,madi,ha --read kiosk-1,kiosk-2
docker exec allglance node scripts/calendars.mjs add household-groceries --kind todo \
  --name "Household groceries" --write wizard,madi,ha,kiosk-1
docker exec allglance node scripts/calendars.mjs add family-groceries --kind todo \
  --name "Family groceries" --write wizard,madi,ha,kiosk-1,kiosk-2
docker exec allglance node scripts/calendars.mjs list
```

A list's kind is fixed once it holds items. Changes apply at once. `allow <id> read|write <term>` and `deny <id> <term>` change one
entry. `remove <id>` takes the calendar away and moves its events aside (never deletes).

### One to-do on two lists

A to-do can be on several lists at once, such as Family tasks and Household tasks. It is one
item: tick it off, rename it or change its date on either list and the other follows at once.
Ask FAITH, or any MCP client: "put Shovel the drive on Family and Household", "also show the
gift wrapping on Household", "take it off Household again".

- **Only that item is shared.** The Family screen sees it on its own list. It is not told
  there is a Household copy, and sees nothing else from that list.
- The title, date and **notes** show on every list the item is on. Keep private notes off it.
- Sharing needs **write** on both lists. After that, anyone who may change one list changes
  the item on both.
- Deleting it on one list only takes it off that list. The other copy stays and stops
  following, also if you undo the delete. Share it again if you want it back.
- The MCP tools are `allglance_list_items`, `allglance_add_item` and `allglance_update_item`
  (`also_on` names the other lists). A guest token has no tools.
- The ties are in `links.json` in `ALLGLANCE_CALDAV_DIR`. An older gateway ignores the file:
  the copies stay, but no longer follow each other.

### Approvals, the change log and undo

Give a token `propose` instead of `write` and its changes wait for a Yes:

```bash
docker exec allglance node scripts/calendars.mjs allow family propose kiosk-2
docker exec allglance node scripts/calendars.mjs deny family kiosk-2     # then re-add as propose, if it had write
```

- A propose token reads the calendar, and an app may add, change and delete there as usual
  (it answers 201/204, so HA and phones don't show an error). Nothing changes until a token
  with **write** on that calendar approves. Until then the event is not on the calendar.
  A newer proposal from the same token for the same event replaces the older one.
- Every change on the gateway's calendars and lists is logged: direct writes, approved
  proposals, denials, undos and moves, with who, when, and the event before and after.
- **Undo** puts the event back as it was before that change. It is logged too, so an undo can
  be undone. Undo refuses (409) when the event changed again since; undo the newer change first.
- **Move** puts an event on another calendar of the same kind and takes it off the first,
  keeping its UID, so it never shows twice. A move can be undone.

REST for Home Assistant (Bearer token, or Basic with the token as the password). Only
calendars the token may write show up, and only those it may write can be approved:

| Call | What |
|---|---|
| `GET /api/allglance/caldav/pending` | `{count, pending: [{id, calendar, kind add/edit/delete, summary, start, by, at}]}`; `?full=1` adds the ICS |
| `POST …/caldav/pending/<id>/approve` | apply it (409 if the event changed since it was proposed) |
| `POST …/caldav/pending/<id>/deny` | drop it (logged as `deny`) |
| `GET …/caldav/log?calendar=family,household&limit=20` | newest first: `{log: [{id, kind, calendar, summary, by, approved_by, at, …}]}` |
| `POST …/caldav/log/<id>/undo` | undo one change (`{"force": true}` skips the changed-since check) |
| `POST …/caldav/events/<calendar>/<uid>/move` with `{"to": "family"}` | move an event, one UID |

The log is `changes.jsonl` and the queue `pending.json` in `ALLGLANCE_CALDAV_DIR`. dayGLANCE's
calendar has no approvals or log here (changes go straight to dayGLANCE).

### Moving an existing calendar in

`import <id> <file.ics>` splits a calendar file into one event per UID (repeats keep their
exceptions) and skips UIDs already there, so running it twice is safe. A Home Assistant
**Local Calendar** lives in `/config/.storage/local_calendar.<name>.ics`, and a **Local To-do**
list in `/config/.storage/local_todo.<name>.ics` (import that into a `--kind todo` list):

```bash
docker cp local_calendar.family.ics allglance:/tmp/
docker exec allglance node scripts/calendars.mjs import household /tmp/local_calendar.family.ics
```

## Home Assistant

Settings -> Devices & services -> Add integration -> **CalDAV**:

- URL `https://<allglance-host>/caldav/` (or `http://<lan-ip>:8090/caldav/`)
- Username anything (e.g. `ha`), password the `ha` token, Verify SSL on for a real certificate.

Each calendar the token may read becomes a `calendar.<name>` entity (`calendar.anderson_household`,
`calendar.anderson_family`; HA adds `_2` if the name is taken, for example by an old Local
Calendar). `calendar.create_event` works on calendars the token may write. On its own HA polls
every 15 minutes; set up the next part so a change shows within seconds.

### Instant updates

The gateway watches its calendars and lists and calls a Home Assistant webhook as soon as one
changes, whoever changed it (a phone, an AI, Mealie, an approval). HA then re-reads its CalDAV
entities, and every open dashboard, phone app and browser gets the new list pushed to it.

It also notices the Mealie meal plan (within 10 seconds), Vikunja tasks (15 seconds) and the
GLANCE apps' synced files (2 seconds), and sends the same call.

1. Copy [`examples/home-assistant/live_updates.yaml`](../examples/home-assistant/live_updates.yaml)
   into HA's `packages/` folder and put a long random id (`openssl rand -hex 24`) in HA's
   `secrets.yaml` as `allglance_webhook_id`. The id is the only secret. Restart HA (or reload
   automations and template entities). Template sensors that read a calendar themselves
   (`calendar.get_events`) need its `house_data_changed` event as an extra trigger.

2. Set `HA_WEBHOOK_URL=http://<ha-ip>:8123/api/webhook/<same id>` for the gateway and restart it.
   The log says `[notify] telling Home Assistant when a calendar or list changes`.

The call names what changed, never what is in it. If HA is down the gateway keeps
the change and tries again. A second change to a calendar within 10 seconds of the first can
take those 10 seconds: HA spaces out its own calendar reads. The 15 minute poll stays as a
backstop.

The kiosk dashboards point their calendar cards at those entities. A kiosk itself needs no
token: it shows what HA shows it. The `kiosk-1` and `kiosk-2` tokens are for a kiosk app
(or FAITH's wall card) reading CalDAV directly.

## Phones and desktop apps

- **DAVx5** (then Fossify Calendar, Etar, Samsung Calendar): add an account with
  *URL and user name*, base URL `https://<allglance-host>/caldav/`, any user name, a person
  token as the password. Keep the existing `/dav/` account for Tasks.org to-dos.
- **Thunderbird**: New calendar -> On the network -> `https://<allglance-host>/caldav/`.
- **Apple Calendar**: Other CalDAV account, server `<allglance-host>/caldav/`.

## What goes wrong

- **Changes still take 15 minutes in HA:** HA answers 200 even for a webhook id it doesn't know,
  so the gateway can't tell. Check the id matches, the automation is on, and its *Traces* show a
  run. `local_only` also refuses calls that reach HA through a public address.
- **401 at once:** the password must be a gateway token (`alg_…`, or the admin token), not
  a Vikunja password. With no `GATEWAY_TOKEN` set, only scoped tokens work here.
- **A calendar is missing:** the token is not on its read list (`calendars.mjs list`).
- **"need-privileges" on save:** the token may read but not write, or it is one of the
  dayGLANCE cases above.
- **Behind Authentik / a forward-auth proxy:** CalDAV apps cannot do a browser sign-in. Let
  `/caldav` through without forward auth, like `/dav`; the token is the gate.
- **Not supported:** sync-collection (apps fall back to ETags, which DAVx5 and HA do),
  scheduling (invites), free-busy, making calendars from an app, events and to-dos in one
  list (a list is one kind or the other). Home Assistant's to-do entity reads the whole list
  each time sync-collection is refused; that is fine for house-sized lists.

Code: `gateway/src/caldav/` (server, store, iCalendar and XML helpers). Tests:
`gateway/test/caldav.server.test.js`, and `gateway/test/caldav_ha_check.py`, which drives
the server with the exact library versions Home Assistant's CalDAV integration pins.
