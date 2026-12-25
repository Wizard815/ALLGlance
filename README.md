# ALLGlance

[![License: PolyForm Shield 1.0.0](https://img.shields.io/badge/license-PolyForm%20Shield%201.0.0-blue)](LICENSE)

**Calendar · Tasks · Life Events, with MCP.** Using the GLANCE ecosystem &
vikunja.

ALLGlance gathers the GLANCE family of apps plus vikunja into a single MCP +
REST surface, with per-person scoping, so an agent (Claude, Home Assistant,
anything that speaks MCP or HTTP) can read and update the whole family's day
from one place.

```
   Claude / HA ───▶  ┌───────────────────── allglance (ONE container) ─────────────────────┐
   (MCP / REST)      │  gateway :8090   MCP + REST + CalDAV  ◀── calendar apps, HA        │
   CalDAV apps ────▶ │      │                                                             │
                     │      ├── dayGLANCE MCP (loopback)  reads/writes the app's data     │
   GLANCE apps ────▶ │      │        ▲                                                    │
   (Cloud Sync)      │      │        │ same /sync directory                               │
                     │  WebDAV sync server :8091 ◀── dayGLANCE / lastGLANCE / lifeGLANCE   │
                     └──────┬──────────────────────────────────────────────────────────────┘
                            │ REST + CalDAV
                            ▼
                      ┌──────────────┐
                      │   vikunja    │   (real server + DB: your tasks)
                      │  :3456       │
                      └──────────────┘
```

## What this actually is (read this first)

- **AllGLANCE is one container.** It runs three supervised processes: the gateway,
  the dayGLANCE MCP, and the WebDAV sync server the apps sync to (see below).
- **The gateway is the product.** It is one MCP server + one
  REST API that fronts every app. It is the single thing you connect Claude or
  Home Assistant to.
- **The dayGLANCE MCP is a container port of dayGLANCE's MCP.** dayGLANCE's own
  MCP only exists inside its Electron desktop app; the published Docker image is
  nginx + a static SPA with **no MCP**. This repo ships a small Node service
  (`gateway/container-mcp/`) that reuses dayGLANCE's *real* pure model and
  serves the same tools over Streamable HTTP — so dayGLANCE works in a
  container-only deployment.
- **`glance-vault` is the optional sync backbone.** It is a zero-knowledge
  relay (it stores opaque encrypted bytes) and is *not* required for the
  gateway to work — it exists so the browser apps can sync across devices and
  exchange cross-app intents. No GPU, no embeddings, no model.
- **vikunja is the one app with its own server + database.** The gateway reads
  it over the REST API (`/api/v2/`).
- **The apps are git submodules** pointing at their own upstreams. AllGLANCE's
  code lives in `gateway/` and the top-level compose; it does not fork the apps.

## Services

| Service | Port | What it is |
|---|---|---|
| **`allglance`** (one container) | `8090`, `8091` | **8090:** the one MCP (`/mcp`) + REST (`/api/allglance/`) + CalDAV (`/dav`) front door. **8091:** the WebDAV sync server your apps sync to (a guard in front of it enforces `If-Match`, so a stale device cannot overwrite a newer file). Inside it, supervised: the gateway, the dayGLANCE MCP (loopback only), the guard and the WebDAV server |
| `vikunja` | `3457` | Task/calendar manager (web UI, CalDAV, REST `/api/v2/`) |
| `glance-vault` | `8088` | **Optional, off by default** (`--profile vault`): zero-knowledge sync backend for the browser apps; nothing here needs it |
| `dayglance` | `6767` | dayGLANCE web build |
| `lastglance` | `3000` | lastGLANCE web build (chores); built from the `apps/lastglance` submodule until v3.2.0 is on ghcr (`setup.sh` fetches it) |
| `lifeglance` | `6868` | lifeGLANCE web build (milestones) |

## The one MCP / REST surface

**MCP:** `POST /mcp` (Streamable HTTP, stateless: any number of clients, no
session handshake state to lose). **One endpoint, seventeen tools**, kept few on
purpose so an agent can choose well.

| Tool | Use it for | Source |
|---|---|---|
| `allglance_get_day` | "What's on today / tomorrow?" (blocks in time order, tasks due, overdue count) | dayGLANCE + Vikunja |
| `allglance_list_tasks` | Filtered task lists (status, source, owner, due range, limit); compact | Vikunja + dayGLANCE |
| `allglance_list_chores` | Recurring chores, last done, overdue | lastGLANCE |
| `allglance_tick_chore` · `allglance_edit_chore` | Tick a chore off (or take a wrong tick back), rename it, change how often, notes or whose it is | lastGLANCE's synced file |
| `allglance_list_milestones` | Life-timeline events, optional date range | lifeGLANCE |
| `allglance_list_users` | Turn a name into the `owner_id` the other tools take | all |
| `allglance_whoami` | Which token this is: `admin`, `household` or `person` (see [Access](#access)) | the gateway |
| `allglance_create_task` | New task: Vikunja (default) or dayGLANCE (scheduled or inbox) | Vikunja / dayGLANCE |
| `allglance_update_task` | Done / rename / priority / due date / (dayGLANCE) schedule | Vikunja / dayGLANCE |
| `allglance_list_items` · `allglance_add_item` · `allglance_update_item` | The wall dashboards' to-do lists; `also_on` puts one item on several lists (see [docs/caldav.md](docs/caldav.md)). Only with `/caldav` on | gateway lists |
| `preview_change` | Says in words what an edit would change, so an agent can ask first | the gateway |
| `vikunja_native_find_action` · `_do_action` · `_filter_syntax` | Anything else in Vikunja (labels, buckets, comments, filters). Admin token only | Vikunja |
| `omi_get_day_review` · `omi_get_daily_summaries` · `omi_get_conversations` · `omi_search_memories` · … | The wearable: what was said, remembered and decided (only with `OMI_URL` set; see `docs/integrations.md`). Admin and the Omi owner's person token only | Omi |

Design choices: results are **compact** (no raw app records; `source` + `id` go
straight into `allglance_update_task`), lists have **filters and a default limit**
so an agent never pulls everything, and each tool's description says when to use
it and which sibling to use instead. lastGLANCE chores can be ticked and
edited, not added or deleted; lifeGLANCE is read-only here (its app owns that data). The old per-adapter `vikunja_*` tools were removed as
duplicates; their REST routes remain. `VIKUNJA_NATIVE_TOOLS=all` exposes all 11 of
Vikunja's own tools if you want them (default `meta`: the three above).

**Vikunja's native MCP (Vikunja 2.7+).** Vikunja ships its own MCP server
(`/api/v2/mcp`, generated from its OpenAPI spec). The gateway discovers it and
re-exposes its discovery tools; `find_action` / `do_action` reach every other
Vikunja action your token allows. The native tools are Vikunja's own and are
**not owner-scoped**, so only the admin token gets them. They need an API token with the `mcp.access` permission
(`scripts/setup.sh` creates one). Without it, or on Vikunja older than 2.7, they
simply don't appear. Switch off with `ENABLE_VIKUNJA_MCP=false`.

**CalDAV: the gateway is the front door for it too.** Point calendar apps, phones
and Home Assistant at `http://<host>:8090/dav/` (or just `http://<host>:8090`; the
gateway answers `/.well-known/caldav` and a root `PROPFIND` with a redirect to
`/dav/`). The gateway forwards CalDAV to Vikunja unchanged, so Vikunja is still
the CalDAV server (tasks only, one calendar per project) and still does the login:
clients use their **Vikunja username and password, or a Vikunja CalDAV token**
(Settings -> CalDAV; better than your account password for phones and Home
Assistant). The gateway's `GATEWAY_TOKEN` is for MCP/REST and does not apply to
CalDAV (clients use Basic auth). Only `/dav` is forwarded; Vikunja's REST API and
web UI are not exposed through the gateway. Turn it off with
`ENABLE_CALDAV_PROXY=false`. Put TLS in front (a reverse proxy) for anything beyond
your LAN: Basic auth is only as private as the connection.

**Events over CalDAV: `/caldav/`.** `/dav` is to-dos only, so the gateway also serves its
own CalDAV server for events at `http://<host>:8090/caldav/`: dayGLANCE's planner (repeats
shown as their days; new events and edits go back into dayGLANCE) and calendars the gateway
keeps itself, such as **Anderson Household** and **Anderson Family**, each with its own read
and write list (`scripts/calendars.mjs`). Sign in with any username and a gateway token as the
password. Home Assistant's CalDAV integration, DAVx5, Thunderbird and Apple Calendar all work
with it, and `calendar.create_event` works in HA. Set-up, the kiosks, and what dayGLANCE can't
take over CalDAV: [docs/caldav.md](docs/caldav.md). Off: `ENABLE_CALDAV_EVENTS=false`.

**The dayGLANCE MCP** (inside the `allglance` container, on loopback) exposes dayGLANCE's full native tool set to the gateway:

```
dayglance_ping · dayglance_get_today · dayglance_get_day
dayglance_list_unscheduled_tasks (inbox) · dayglance_list_users
dayglance_get_goal_progress
dayglance_create_task · dayglance_update_task · dayglance_schedule_task
dayglance_move_block · dayglance_resize_block · dayglance_set_task_completion
```

**REST:** `/api/allglance/` mirrors the MCP tools for non-MCP clients.

```
GET  /api/allglance/whoami                    → which token this is (see Access)
GET  /api/allglance/users                     → family roster
GET  /api/allglance/tasks?owner=<id>          → tasks across sources
GET  /api/allglance/days/:date?owner=<id>     → blocks + tasks for a date
POST /api/allglance/tasks                     → create (vikunja)
PATCH /api/allglance/tasks/:source/:id        → update {done, priority, title, due_date} (vikunja)
GET  /api/allglance/chores?owner=<id>         → lastGLANCE chores
GET  /api/allglance/milestones                → lifeGLANCE milestones
GET  /api/allglance/vikunja/tasks             → vikunja tasks (admin token only)
GET  /api/allglance/vikunja/projects          → vikunja projects (admin token only)
PATCH /api/allglance/vikunja/tasks/:id        → update a vikunja task (admin token only)
GET  /health                                  → per-adapter health + roster
```

**Priority.** Every task carries `priority` (0 none, 1 low, 2 medium, 3 high,
4 urgent, 5 do now; vikunja's scale) and `priority_label`. dayGLANCE's 0-3
means the same for 0-3 (only inbox tasks have one). Apps that speak CalDAV use
RFC 5545's PRIORITY (1 highest, 9 lowest); vikunja maps it as low 9,
medium 5, high 3, urgent 2, do now 1, and `src/model.js` has the same mapping.

The "calendar" view **is** `/api/allglance/days/:date` — dayGLANCE's time blocks
plus vikunja's tasks for that date come back together.

### Access

Every `/api/allglance/*` and `/mcp` call sends `Authorization: Bearer <token>`
(`/health` stays open; `/dav` uses Vikunja's own login). There are three kinds of token:

| Token | Sees | Made with |
|---|---|---|
| `GATEWAY_TOKEN` (admin) | Everything, private items included, plus `vikunja_native_*`, `omi_*` and `/api/allglance/vikunja/*` | `.env.allglance` |
| household `alg_...` | Shared items and every member's non-private items. Never a private one | `scripts/tokens.mjs add-household` |
| person `alg_...` | What household sees, plus that member's own private items | `scripts/tokens.mjs add-person` |

Use a household token on a shared screen (a kitchen tablet, a family agent) and a person token
on someone's own device. GATEWAY_TOKEN stays what Omi, Pondering Orb and your own agent use.

Make, list and revoke scoped tokens inside the container. A new token is printed once; only
its sha-256 is kept, in `/data/tokens.json` (`ALLGLANCE_TOKENS_FILE`; on the host that is
`$ALLGLANCE_DATA/gateway/tokens.json`, outside git). Changes apply on the next request.

```bash
docker exec allglance node scripts/tokens.mjs add-household kitchen-tablet
docker exec allglance node scripts/tokens.mjs add-person 3 dana-phone --also u-dana
docker exec allglance node scripts/tokens.mjs list
docker exec allglance node scripts/tokens.mjs revoke kitchen-tablet
```

`add-person` takes the member's `owner_id` from `GET /api/allglance/users`. Vikunja and
dayGLANCE give the same person different ids (Vikunja: a number; dayGLANCE: its member id), so
add the other one with `--also`, or that person will not see their private items in that app.
The admin page's Setup tab lists the tokens and can revoke them.

Check a token with `GET /api/allglance/whoami` (or the `allglance_whoami` tool):

```json
{ "scope": "person", "owner_id": "3", "also": ["u-dana"], "name": "dana-phone", "sees_private": "own", "omi": false }
```

`scope` is `admin`, `household` or `person`; `owner_id` is null unless `person`; `sees_private`
is `all`, `none` or `own`; `omi` says whether the `omi_*` tools are there for this token.

What a scoped token is refused, and what it gets instead:

- Lists, `get_day`, chores and milestones simply leave out what it may not see. There is no
  count of hidden items.
- Changing someone else's private task answers `403` (MCP: an error) and changes nothing.
  A household token may create tasks for anyone and change any non-private task.
- A person token's new task is assigned to that person unless it names an `owner_id`.
- `vikunja_native_*` and `/api/allglance/vikunja/*` read Vikunja directly and cannot hide
  private tasks, so they are admin-only (`403`, or "only the admin token" over MCP).
- `omi_*` and Omi's summary in `allglance_get_day` are one person's wearable: admin, and the
  person token of `OMI_OWNER_ID`. Without `OMI_OWNER_ID`, admin only.
- The roster (`allglance_list_users`, `/users`) is open to every token.
- The admin page (`/admin`) takes only `GATEWAY_TOKEN`.

Without `GATEWAY_TOKEN` the gateway is open to anyone who can reach its port, and says so on
start. Scoped tokens then limit nothing: a caller can leave the token out and see everything.
An unknown or revoked `alg_` token is always refused with `401`.

## Per-person scoping

dayGLANCE owns the family identity: its `users[]` + `meUserSyncId` is the source
of truth for "who is who." The gateway exposes that as `allglance_list_users`,
and every task tool takes an optional `owner_id` to scope a call to one person
("Dad's view") or leave it off for the shared family view. `owner_id` only filters;
it is the token that decides what is hidden (see [Access](#access)).

Ownership survives where the transport carries it: vikunja tags tasks with
`assigned_users`, dayGLANCE's local state carries `assignedUserSyncIds`, and the
browser-sync envelopes carry owner fields. One honest limit: dayGLANCE's **MCP**
read blocks do not carry the assignee, so per-user filtering *over MCP* returns
the full family day — ownership filtering is a property of the sources that
expose it, not something the gateway can invent.

### Private items

Household and person tokens never see another member's private items. What marks an
item private depends on the app:

| App | Private when | Whose it is |
|---|---|---|
| Vikunja | It has a label titled `private` (any case; `PRIVATE_LABEL` changes the word), or it is in a project listed in `VIKUNJA_PRIVATE_PROJECTS` (`<project id>:<owner id>,...`) | Its assignees, plus that project's owner |
| dayGLANCE | Its title has the tag `#private` (same word as above; `#privateer` does not count) | Its assignees |
| lastGLANCE | Never: chores have no privacy marker | Everyone sees them |
| lifeGLANCE | Never: milestones have no owner or marker | Everyone sees them |
| Omi | Always: it is one person's wearable | `OMI_OWNER_ID` |

What goes wrong:

- A private item with no assignee belongs to nobody, so only the admin token sees it.
  Assign it to its owner.
- A dayGLANCE item over the MCP may arrive without its assignee; then it too is admin-only.
- Before a household or person token changes a task, the gateway looks the task up to see
  whose it is. Without dayGLANCE's synced file it only finds today's dayGLANCE items and the
  inbox, so changing a task on another day is refused with "Could not find".
- The label and the tag are the only markers. A word like "secret" in a title hides nothing.
- A typo in `VIKUNJA_PRIVATE_PROJECTS` stops the gateway from starting, with the bad entry in
  the log, rather than leaving a project unprotected.
- CalDAV (`/dav`) is Vikunja's own login and is not filtered: anyone with a Vikunja login sees
  what Vikunja shows them.

### Sign in with Authentik

Behind the reverse proxy's Authentik gate, a person signed in to Authentik gets
their own person scope with no token, as if they had sent their `alg_` token.
The proxy sends `X-authentik-username` and a shared secret, `X-Authentik-Gate`;
the gateway ignores the headers unless the secret matches.

```
ALLGLANCE_AUTHENTIK_GATE_SECRET=<the secret the proxy sends>   # unset = off
docker exec allglance node scripts/tokens.mjs add-person <owner_id> wizard --authentik blake
```

The person token decides what they see (its owner id and `--also` ids); without
`--authentik` the token's name is matched. Never admin, never household. A shared
login such as `family` maps to a guest token instead (`tokens.mjs add-guest family
--authentik family`): calendars only, see [docs/caldav.md](docs/caldav.md). A bearer
token, when sent, still wins.

## Install guide

About fifteen minutes, plus the first image build. You end up with one `allglance`
container (gateway, dayGLANCE MCP, WebDAV sync) next to Vikunja, and optionally the
Omi wearable wired in. Everything below is Docker; running from source is at the end.

### 1. What you need

- A Docker host with **Docker Engine + Compose v2** (`docker compose version`). Unraid
  works: use the terminal, or the Compose Manager plugin pointed at this folder.
- `git`, `curl`, and about 2 GB of free disk (the `allglance` image is about 430 MB).
- Free ports: **8090** (gateway), **8091** (sync), **3457** (Vikunja), and 6767 / 3000 /
  6868 for the three web apps if you use them. Change any in
  [`examples/docker-compose.override.example.yml`](examples/docker-compose.override.example.yml).
- A passphrase for the household (you will type the same one into each GLANCE app).
- Optional: the [Omi](https://github.com/Wizard815/omi-local) backend, for section 6.

### 2. Install ALLGlance

```bash
git clone https://github.com/Wizard815/ALLGlance && cd ALLGlance
scripts/setup.sh
```

You do not need `--recurse-submodules`: the apps run from their published images, and the
submodules are only reference source.

`setup.sh` is safe to re-run (it keeps every value already in `.env.allglance` and only fills
gaps). It asks for the sync passphrase, generates every other secret, records your time zone
and the address your devices use, creates the data folders (owned `99:100`, Unraid's
`nobody:users`), starts Vikunja, creates its user and an API token with MCP access, builds
and starts the stack, waits for the gateway, then prints three things: the **MCP URL and
token**, the **sync settings** for the GLANCE apps, and the **Vikunja login**, plus the
lines to paste into Omi. Options, all environment variables:

| Variable | Default | Use |
|---|---|---|
| `ALLGLANCE_DATA` | `/mnt/user/appdata/allglance-data` | Where everything persistent lives. Keep it outside the checkout |
| `GLANCE_SYNC_PASSPHRASE` | asked | Skip the prompt (scripts, CI) |
| `TZ` | the host's | e.g. `Europe/London`; dayGLANCE's "today" and Omi's event times follow it |
| `VIKUNJA_USER` | `household` | Name of the Vikunja user it creates |
| `OMI_URL`, `OMI_MCP_TOKEN` | unset | Connect Omi (section 6) |
| `MEALIE_URL`, `MEALIE_TOKEN` | unset | The meal plan in `allglance_get_day` ([integrations](docs/integrations.md#mealie-the-meal-plan-in-the-day)) |
| `COMPOSE_FILE` | `docker-compose.yml` | Add `:docker/compose.proxy-ca.yml` behind a TLS-intercepting proxy |

Prefer to do it by hand?

```bash
cp gateway/.env.example .env.allglance && chmod 600 .env.allglance
# fill in at least: GATEWAY_TOKEN, VIKUNJA_SERVICE_SECRET, DAYGLANCE_SYNC_PASSWORD,
# DAYGLANCE_MCP_TOKEN, GLANCE_SYNC_PASSPHRASE, ALLGLANCE_DATA, TZ  (openssl rand -hex 24)
mkdir -p "$ALLGLANCE_DATA"/{vikunja/{db,files,logs},dayglance-sync,gateway,glance-vault}
sudo chown -R 99:100 "$ALLGLANCE_DATA"
docker compose --env-file .env.allglance up -d vikunja     # then create a Vikunja user + token:
# create an API token for it (Vikunja -> Settings -> API tokens) that includes MCP access
# and put it in VIKUNJA_TOKEN (scripts/setup.sh does all of this through the API)
docker compose --env-file .env.allglance up -d --build
```

Building behind a TLS-intercepting proxy (corporate proxy, CI sandbox) fails verifying npm's
certificate unless the build trusts its CA: put the bundle at `docker/proxy-ca.crt`
(gitignored) and set `COMPOSE_FILE=docker-compose.yml:docker/compose.proxy-ca.yml`.

### 3. Check that it works

```bash
curl -s http://localhost:8090/health
```

Expect `"vikunja":{"ok":true,...}` and `"dayglance":{"ok":true,...}`. dayGLANCE, lastGLANCE and
lifeGLANCE may say "no ... sync yet": that is normal until each app has synced once (section 5).

```bash
TOKEN=$(grep ^GATEWAY_TOKEN= .env.allglance | cut -d= -f2)
curl -s -X POST http://localhost:8090/api/allglance/tasks -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"title":"Install check","source":"vikunja"}'
```

You should get a `201` with the task, and see it in Vikunja at `http://<host>:3457`
(log in with the user `setup.sh` printed). Delete it there; the gateway deliberately cannot delete tasks.

### The admin page

Open `http://<host>:8090/admin` and enter the gateway token (it is in `.env.allglance`, and
`setup.sh` prints it). Three tabs:

- **Overview:** is each app connected, when did each app last sync (and is the file encrypted),
  is the WebDAV server answering, are handoff events flowing. It refreshes itself.
- **Setup:** a checklist of what is still missing, with the exact values to type into each GLANCE
  app, the MCP URL and token for your agent (with a ready `claude mcp add` line), and the lines to
  paste into Omi's `.env`, and the household and person tokens (with Revoke). Everything has a
  Copy button.
- **Settings:** switch apps on and off, set the Omi address and key, choose the Vikunja and Omi tool
  sets, set the default project. Changes are saved to `/data/admin-config.json` and win over the
  same variable in `.env.allglance`; **Restart the gateway** applies them (a few seconds). Ports,
  tokens and data paths stay in `.env.allglance`.

Without a `GATEWAY_TOKEN` the page still opens on a private network but shows no passwords or tokens.

### 4. Connect your agent

Point Claude (or anything that speaks MCP) at the one endpoint:

- **URL** `http://<host>:8090/mcp`, **header** `Authorization: Bearer <GATEWAY_TOKEN>`
- Claude Code: `claude mcp add --transport http allglance http://<host>:8090/mcp --header "Authorization: Bearer <GATEWAY_TOKEN>"`
- Other clients and Claude Desktop: [`examples/claude-mcp.json`](examples/claude-mcp.json)

Then ask "what's on today?" The tools are listed under [The one MCP / REST surface](#the-one-mcp--rest-surface).
Home Assistant and CalDAV apps use the same gateway: [Using the data from other tools](#using-the-data-from-other-tools).

### 5. Connect the GLANCE apps (once per device)

Each app syncs to the WebDAV server inside the `allglance` container, with the same
passphrase. The exact fields are in [Connecting the GLANCE apps](#connecting-the-glance-apps-one-time-per-device).
Until an app has synced, the gateway has nothing of its data to show.

### 6. Connect Omi (optional)

Omi ([omi-local](https://github.com/Wizard815/omi-local)) runs as its own compose project, so each side
is configured with the other's **host address** (not a container name). Both directions are
independent; do either or both.

**Omi uses ALLGlance** (tasks, the family calendar, chat tools). On the Omi host, add to
`omi-host/.env` (template: [`examples/omi-host.env.example`](examples/omi-host.env.example); `setup.sh` prints
these with your real values):

```
ALLGLANCE_URL=http://<allglance-host>:8090
ALLGLANCE_TOKEN=<GATEWAY_TOKEN>
CALDAV_DEFAULT_URL=http://<allglance-host>:8090/dav/
CALDAV_USER=<vikunja user>
CALDAV_PASSWORD=<vikunja password>
```

then `docker compose up -d` in `omi-host`. Within about 15 minutes (a change syncs in about 20 seconds, or run it from the app's *Calendar &
tasks* page) Omi's action items and Vikunja's tasks sync both ways, and Omi's chat gets the
`allglance_*` tools. Dates Omi hears in conversations are **offered, not added**: *Settings ->
Family calendar* shows each one to fix, add or decline, and an approved one becomes a dayGLANCE
block (pick the household member under *Adding as*). dayGLANCE must be on in ALLGlance
(`ENABLE_DAYGLANCE=true`, the default).

**ALLGlance reads Omi** (the day summary inside `allglance_get_day`, and `omi_*` tools). In the
Omi app: *Settings -> Developer -> MCP -> Create Key*, then:

```bash
OMI_URL=http://<omi-host>:8000 OMI_MCP_TOKEN=omi_mcp_... scripts/setup.sh    # re-run is safe
```

(or put the two values in `.env.allglance` and `docker compose --env-file .env.allglance up -d`).
`OMI_TOOLS=core` (default) exposes read-only tools; `all` includes writes. Check:
`curl -s localhost:8090/health` now has an `"omi":{"ok":true,...}` entry.

Omi's egress guard only lets it reach loopback and private LAN addresses, so use the gateway's LAN
address in `ALLGLANCE_URL` / `CALDAV_DEFAULT_URL` (not a public name, and not a Tailscale `100.x`
address). To allow another destination, see Omi's `omi-host/NETWORK.md` (`OMI_EGRESS_ALLOW`,
`OMI_EGRESS_LAN`).

Why Omi's events go to dayGLANCE: Vikunja holds task lists only, with no events calendar
(the gateway's own events calendars are at `/caldav/`, [docs/caldav.md](docs/caldav.md)). Details and the full set-up are in [docs/integrations.md](docs/integrations.md) and
Omi's `omi-host/examples/allglance/README.md`.

### 7. Reaching it from outside your network

Do not publish 8090 or 8091 to the internet as they are: the gateway token is the only gate
on `/mcp` and `/api/allglance`, and CalDAV is plain HTTP basic auth. Put it behind HTTPS
(a Caddy example is in [`examples/reverse-proxy/Caddyfile`](examples/reverse-proxy/Caddyfile)) or a VPN such as
Tailscale or WireGuard, and keep `GATEWAY_TOKEN` long and secret. Browser builds of the apps
need HTTPS to sync from outside.

### 8. Update, back up, remove

```bash
git pull && docker compose --env-file .env.allglance up -d --build   # update ALLGlance
scripts/upstream.sh status                                           # are the pinned apps behind?
```

Back up the whole of `$ALLGLANCE_DATA` plus `.env.allglance` (Vikunja's SQLite database is
in `vikunja/db`; stop the stack or use `vikunja dump` for a consistent copy). `docker compose
--env-file .env.allglance down` removes the containers and keeps your data; delete the data
folder only if you mean to start over. If the stack stops and comes back, the apps resync
by themselves on their next interval; nothing needs repairing by hand.

### 9. If something is wrong

| You see | Likely cause and fix |
|---|---|
| `setup.sh`: Vikunja never healthy | `docker logs allglance-vikunja`. Usually the data folder is not writable by `99:100` (`chown -R 99:100 $ALLGLANCE_DATA`) |
| `/health`: `dayglance` not ok, "no ... sync yet" | The app has not synced to the WebDAV server yet, or the URL/user/password/folder in the app differ from `.env.allglance` |
| "Cannot decrypt ...: wrong DAYGLANCE_SYNC_PASSPHRASE" | The passphrase in `.env.allglance` differs from the one in the apps |
| `401` from `/mcp` or `/api/allglance` | Missing or wrong `Authorization: Bearer <token>`, or the `alg_` token was revoked (`scripts/tokens.mjs list`) |
| `403` "only the admin token" | A household or person token used an admin-only tool or route; use the `allglance_*` ones |
| Build fails on a certificate error | Behind a TLS-intercepting proxy: see section 2 |
| Build fails pulling `node` with `429` | Docker Hub rate limit: `docker login`, or pull the base image from a mirror |
| Omi tasks do not appear | `ALLGLANCE_URL`/`ALLGLANCE_TOKEN`/`CALDAV_*` use the host address, not a container name; check the sync report on Omi's *Calendar & tasks* page |
| Omi offers no events to add | `ALLGLANCE_URL`/`ALLGLANCE_TOKEN` unset in `omi-host/.env`, or nothing with a date was heard in the last week |
| `allglance_get_day` has no `omi_day_summary` | `OMI_URL` unset, or the key lacks the conversations scope; `/health` shows why |

### Running from source

```bash
cd gateway
corepack enable && pnpm install
pnpm start                        # node src/server.js -> :8090

cd ../gateway/container-mcp       # the dayGLANCE MCP service
npm install
DAYGLANCE_MCP_TOKEN=secret DAYGLANCE_STATE_FILE=/data/dayglance-state.json node index.mjs
```

For development without Docker, `scripts/dev/fake_vikunja.py` and `scripts/dev/fake_dayglance.py`
stand in for the two backends (see [docs/integrations.md](docs/integrations.md)).

## Where the data comes from (and the honest gaps)

| App | Gateway reads it via | Notes |
|---|---|---|
| vikunja | REST `/api/v2/` | Real server + DB. Works today. |
| dayGLANCE | the dayGLANCE MCP (in `allglance`) | Container port of dayGLANCE's model. |
| lastGLANCE | intents / localStorage adapter | Chore data natively flows as encrypted intents. |
| lifeGLANCE | localStorage adapter | Milestones, no ownership model. |

- **lastGLANCE / lifeGLANCE** are read from the snapshots they sync to the shared
  WebDAV directory (see [Connecting the GLANCE apps](#connecting-the-glance-apps-one-time-per-device)).
  The older browser-reader fallback (used only when `GLANCE_SYNC_DIR` is unset)
  cannot work: lastGLANCE stores data in IndexedDB, not localStorage.
- **dayGLANCE state (automatic):** the `allglance` container includes a
  WebDAV server for dayGLANCE's built-in Cloud Sync. dayGLANCE syncs its whole
  planner to `dayglance-sync.json` there, and the dayGLANCE MCP reads *and writes*
  that same file. So the gateway sees live app data, and tasks created or
  changed through MCP flow back into the app on its next sync. See
  [Connecting the GLANCE apps](#connecting-the-glance-apps-one-time-per-device).
  If `DAYGLANCE_SYNC_FILE` is unset, the MCP falls back to a standalone JSON
  state document that starts empty (a read returns an empty day, never a
  fabricated one).
- **Writes:** the gateway writes through each app's own transport (vikunja REST,
  dayGLANCE MCP -> the sync file -> the app). It does not write into the browser
  apps' localStorage.
- **GLANCEvault** is optional for the gateway; enable it only for multi-device
  sync + cross-app intents.

## Connecting the GLANCE apps (one time per device)

All three apps sync through the same engine, so they all point at the **same
WebDAV server** (inside the `allglance` container) with the **same sync passphrase**:

| Field | Value |
|---|---|
| Provider | Generic WebDAV |
| URL | `http://<host>:8091` (web builds inside this stack: `http://allglance:6065`) |
| Username / password | `DAYGLANCE_SYNC_USER` / `DAYGLANCE_SYNC_PASSWORD` from `.env.allglance` |
| Encryption | on, with your sync passphrase — also set it as `GLANCE_SYNC_PASSPHRASE` in `.env.allglance` |
| Sync folder | dayGLANCE: `dayglance` (must match `DAYGLANCE_SYNC_FOLDER`); lastGLANCE / lifeGLANCE: leave their defaults (`GLANCE/lastglance`, `GLANCE/lifeglance`) — the gateway finds the files wherever they are |

Where: dayGLANCE **Settings -> Sync**; lastGLANCE **Cloud Sync**; lifeGLANCE
**sync**. A new device's first sync may ask how to combine local and server data
("Merge both" is the safe choice).

**Desktop apps and a LAN address.** The desktop builds refuse a sync server on a private
network (`192.168.x.x`, `10.x`, ...) until you allow it: in Cloud Sync, press **Test**, then
**Allow this address...** and confirm the dialog, once per address. Phones and the web builds
do not ask.

**The key.** Yes: one passphrase is the shared key. Each app derives its key
from the passphrase plus a salt stored in the file (PBKDF2-SHA256, AES-256-GCM),
so the MCP and gateway, given the same passphrase, read every app's encrypted
snapshot, and the MCP can write dayGLANCE's back (re-encrypting with the file's
existing salt, so the apps never ask for the passphrase again). Without the
passphrase an encrypted file is reported, never overwritten.

**What flows where (all automatic once connected)**

| App | Into the gateway | Back to the app |
|---|---|---|
| dayGLANCE | live tasks/blocks via its MCP | tasks created/changed through MCP appear on its next sync |
| lastGLANCE | chores, last completion, cadence, overdue (from `lastglance-sync.json`) | read-only |
| lifeGLANCE | milestones (from `lifeglance-sync.json`) | read-only |

lastGLANCE and lifeGLANCE keep their data in browser IndexedDB, which nothing
server-side can read; their Cloud Sync snapshot is the readable copy. They push
on app open, on manual **Sync now**, and on their sync interval, so a change
can take up to one interval to appear (dayGLANCE pushes sooner).

Verified end to end with the real apps: a dayGLANCE task reached the MCP; tasks
created, scheduled and completed through MCP reached the app, including with
encryption on; a lifeGLANCE milestone and lastGLANCE chore completions made in
their UIs appeared in the gateway's `/milestones` and `/chores`.

**App-to-app handoff: lastGLANCE chore -> dayGLANCE task (verified).** This uses
the apps' own "intents" integration over the same WebDAV server; it is a second,
separate setting from Cloud Sync in each app:

| In | Setting | Value |
|---|---|---|
| lastGLANCE | Settings -> Integration (the plug) | WebDAV URL `http://<host>:8091` (or `http://allglance:6065` for the web build), the same user/password, folder `GLANCE/events`, enabled |
| dayGLANCE | Settings -> Integrations (intents) | the same URL, user/password, events path `/GLANCE/events/` |

Then a chore that is overdue (and has a cadence and some history) shows a "send
to dayGLANCE" button, and can also auto-send once per day. Tested with the real
apps: pressing it wrote an event file into `GLANCE/events/`; dayGLANCE polled it
(every 2 minutes in the foreground, 15 in the background) and created the task
(due today, all day), which then synced into the planner file and appeared in
the gateway's `/tasks` and `/days/:date` and through the MCP. Verified with
intents both **unencrypted and encrypted** (same passphrase; the first app to
enable it creates `intents-encryption-salt.json` in the events folder and the
other derives its key from it; the chore title is not readable on the server).
The **return path** also works: ticking the task in dayGLANCE logs the chore as
done in lastGLANCE. That needed a workaround: dayGLANCE (5.11 through 5.15) names completion
events `<uuid>.json`, which the shared intents library (and so lastGLANCE)
ignores, so the container renames such files in the events folder to the
timestamped form (`DAYGLANCE_EVENTS_ROOT`, see `eventNormalizer.mjs`). Remove it
once upstream fixes `useNotifyEmitter.js`.

## Using the data from other tools

Verified against a live Vikunja v2.7.1:

- **CalDAV (tasks):** the gateway serves Vikunja's tasks as VTODO at
  `http://<host>:8090/dav/` (Basic auth with your Vikunja user; Vikunja itself is
  also at `:3457/dav/`). A task created through the gateway
  appears there as a VTODO with its due date, so any CalDAV tasks client
  (Tasks.org, Apple Reminders, Thunderbird, Home Assistant's CalDAV
  integration) can read and edit it.
- **Home Assistant:**
  - *Calendar (dayGLANCE, repeats included):* add the **Remote Calendar**
    integration with `http://<host>:8090/api/allglance/calendar.ics`. It asks for a
    username and password: any username, and an alg_ token (or `GATEWAY_TOKEN`) as the
    password. The feed covers 30 days back and 365 ahead (`?days=` and `?past=`, at most
    400 days in all), so a series that runs for years shows its next year and rolls
    forward. HA refreshes it once a day; call `homeassistant.update_entity` from an
    automation to refresh sooner. A person token also sees that person's `#private`
    items; a household token does not. The same link works in ICSx5 (Fossify Calendar).
  - *To-dos (Vikunja):* the CalDAV integration at `http://<host>:8090/dav/` with a
    Vikunja CalDAV token. dayGLANCE items are not in CalDAV.
  - *Send and read:* REST with `Authorization: Bearer <token>`: a `rest_command`
    posting to `/api/allglance/tasks` (with `repeat` for a series) or patching
    `/api/allglance/tasks/dayglance/<id>` with `{"done": true}`, and a REST sensor on
    `/api/allglance/days/<date>`.
  - *MCP:* HA's MCP client signs in with OAuth only, and the gateway uses tokens, so
    HA can't add `/mcp` as a server yet.
- **Export:** `vikunja dump` (CLI, whole instance) and the v2
  `/user/export/request` endpoint; CSV and other import via `/migration/*`.
- dayGLANCE tasks are not in CalDAV by themselves; they reach the gateway through
  the dayGLANCE MCP.

### Home Assistant (verified)

Home Assistant's built-in **CalDAV** integration, pointed at the gateway,
`http://<host>:8090/dav/`, with the Vikunja login, creates one to-do list per
Vikunja project. Tested with a real Home Assistant: it lists the tasks; an item
added or completed in Home Assistant appears in the gateway; a task created
through the agent appears in Home Assistant (verified through the gateway's `/dav`) (after its next poll). Priorities are
not shown in Home Assistant's to-do UI.

## Unraid / appdata layout

```
/mnt/user/appdata/allglance-data/      # ALLGLANCE_DATA; kept outside the git checkout
├── vikunja/{db,files,logs}
├── gateway         # roster cache, admin-config.json, tokens.json (scoped token hashes)
├── dayglance-sync  # the WebDAV root: dayglance/dayglance-sync.json, GLANCE/... (owned 99:100)
└── glance-vault    # glancevault.db (owned 99:100)
```

The `dayglance`, `lastglance`, and `lifeglance` web builds keep their data in the
browser; they need no host mounts.

## Repo layout

```
AllGLANCE/
├── apps/                 # the GLANCE apps (git submodules, their own upstreams)
│   ├── dayglance/  ├── lastglance/  └── lifeglance/
├── services/vikunja/     # vikunja source (git submodule)
├── gateway/              # the AllGLANCE gateway (MCP + REST) — our code
│   ├── src/              #   model, roster, adapters, access (tokens), mcp server, entry
│   ├── scripts/tokens.mjs #   household and person tokens
│   ├── container-mcp/    #   container port of dayGLANCE's MCP — our code
│   ├── DESIGN.md         #   design document
│   └── Dockerfile
├── docker-compose.yml    # the whole stack (allglance + vikunja + the 3 web apps)
├── gateway/.env.example  # copy to .env.allglance (scripts/setup.sh does it)
├── scripts/              # setup.sh (install), upstream.sh (upkeep), soak.mjs, dev/ (fake backends)
├── examples/             # Omi env, MCP client config, compose override, Home Assistant, Caddy
└── docs/                 # integrations.md (Omi, Pondering Orb, Home Assistant)
```

The apps and vikunja are submodules pointing at their own upstreams (no forks
needed). They are pinned to release tags and are **reference source only**: the
stack runs the matching prebuilt ghcr images, pinned in `docker-compose.yml`.
Clone with `git clone --recurse-submodules` (or `git submodule update --init`)
if you want the sources, e.g. to re-run the vendoring script. To upgrade: move
the submodule to the new tag, bump the matching image tag, and (dayglance only)
re-run `node gateway/container-mcp/scripts/vendor-model.mjs`. AllGLANCE's own
work lives under `gateway/`.

## Resource use and load (measured)

Whole stack: **5 containers** (dayGLANCE, lastGLANCE, lifeGLANCE, Vikunja, and the single
`allglance` container holding the gateway, the dayGLANCE MCP and the WebDAV server),
measured on a 4-core / 16 GB host:

| | |
|---|---|
| Idle memory | about 295 MiB total: `allglance` ~130, Vikunja ~95, the three web apps 14-29 each |
| Image size | the `allglance` image is 430 MB |
| CPU | well under 1% average per container; short bursts to 10-20% on writes |
| Disk | tiny: sync file 16 to 31 KB and the Vikunja DB 0.8 MB after an hour of writes |

The soak below was run while the three services were still separate containers (idle
total then about 380 MiB, peak 417 MiB over the hour); merging them only changed packaging,
and the functional checks were re-run on the merged container.

One-hour soak (`scripts/soak.mjs`): 500 requests (reads, writes, updates, REST and MCP, plus
a dayGLANCE app session writing mid-run). **500/500 succeeded**, p50 94 ms, p95 285 ms,
p99 432 ms, max 1.0 s (dayGLANCE writes are the slowest, p50 about 280 ms), no latency
drift between the first and last third, no restarts, no errors in any container log,
no lost or duplicated tasks. One hour cannot rule out a leak of a few MiB per hour; the
gateway and Vikunja plateaued, the dayGLANCE MCP is the one to watch on a long run.

Re-run it against your own server (it creates real "SOAK ..." tasks; delete them afterwards):

```bash
GATEWAY_URL=http://<host>:8090 GATEWAY_TOKEN=<token> node scripts/soak.mjs
SOAK_REQUESTS=60 SOAK_SECONDS=120 GATEWAY_URL=... node scripts/soak.mjs   # quick check
```

## Upkeep

Nothing is forked, so upkeep is: move the pins, re-vendor, re-test.

What each app and integration was last checked against: [docs/compatibility.md](docs/compatibility.md).

```bash
scripts/upstream.sh status        # pinned vs latest release, and drift between pin / compose / .env.example
scripts/upstream.sh bump vikunja  # or dayglance | lastglance | lifeglance  [vX.Y.Z]
scripts/upstream.sh verify        # CI runs this: pin = compose tag = .env.example
```

`bump` checks the ghcr image exists, moves the submodule to the tag, updates the
compose default and `.env.example`, re-vendors the dayGLANCE model when that is
the component, and runs both test suites. A weekly workflow
(`upstream-watch.yml`) keeps one open issue listing whatever is behind.

After a bump, before merging, run the live checks for that component:
- **vikunja**: create and read back a task through the gateway; `/health` shows vikunja ok.
- **dayglance**: let the app sync, then read the day through the MCP, write through
  the MCP, and confirm it reaches the app (the sync snapshot format is upstream-internal).
- **lastglance / lifeglance**: sync the app, then check `/chores` or `/milestones`.

Reference: the gateway uses Vikunja's v2 API (OpenAPI-based, `/api/v2`), which
needs Vikunja **2.4+**; its built-in MCP server (`/api/v2/mcp`) needs **2.7+**
(optional: the gateway works without it); `/api/v1` remains upstream. Tested here
on 2.7.1 and 2.8.0. Pins are deliberately exact.

## What's deferred (honest)

- `gateway/container-mcp/model/` is **vendored** from
  `apps/dayglance/src/utils` + `agenda-core`; re-sync it with
  `node gateway/container-mcp/scripts/vendor-model.mjs` after a dayglance update.
- The namespaced MCP tools sketched in `gateway/DESIGN.md` §6 (`calendar_*`,
  `goals_*`, `habits_*`, `get_week`, `move_block`, …) are **not** all
  implemented; the shipped set is the `allglance_*` / `vikunja_*` tools above
  plus dayGLANCE's native tools behind its MCP.
- dayGLANCE MCP hydration from GLANCEvault needs the sync passphrase (a vault
  provider hook is reserved in `container-mcp/state.mjs`).

## License

ALLGlance is source-available under the
[PolyForm Shield License 1.0.0](LICENSE). You can read, run, change and share
it for free, including at work. You can't sell it or offer it as a competing
product or hosted service without permission: open an issue titled
"License request" to ask. [docs/LICENSING.md](docs/LICENSING.md) explains it
in plain English. Versions published before the switch stay under MIT.

The vendored dayGLANCE model in `gateway/container-mcp/model/` stays MIT, and the
submodule apps keep their own licenses.
