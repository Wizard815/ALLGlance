# Handoff: ALLGlance

For any model or person picking this repo up without the earlier chats. Written 2026-12-24. Code and docs in this repo win over this page when they differ.

ALLGlance is the house's centre for calendars, to-dos, groceries and chores.

## Read first
- `README.md` and `docs/`.
- Handoff share: `threads/ha-instant-updates.md`, `threads/rewards-and-money.md`.

## Where things stand
- PR 6 is merged and live: it tells Home Assistant at once when something changes.
- PR 7: one to-do on several lists, chores that can be ticked and edited. Part of the rewards work; the merged copy is branch `moneyandpoints` (2026-12-25: `rewards` plus the newest `main`), which stays out of main.

## Next steps
- Nothing is waiting on `main`. PR 7 waits for the rewards go-live.

## Build and check
- `npm ci && npm test` in the part you change (see its `package.json`).

## Don't
- Don't put a sign-in page in front of the calendar and to-do sync paths (`/caldav`, `/dav`). Phones can't pass it.
- Don't put addresses, hostnames, logins, people's names or keys in this repo. Secrets live in environment files on the servers; docs name the variable only.
- Don't deploy, restart or change live settings without Wizard's OK. Tag the running image first so there is a way back.

## The rest of the notes
The full handoff (all systems, live paths, per-topic notes, project memory) is on the homelab NAS share: `HomeLab/handoff/START-HERE.md`. It isn't in this repo because it holds private details.
