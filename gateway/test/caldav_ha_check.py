"""Check the /caldav server with the libraries Home Assistant's CalDAV integration uses.

Same calls as homeassistant/components/caldav (api.py, coordinator.py, calendar.py):
principal -> get_calendars -> supported components and names -> search(expand=True) ->
add_event. Run against test/caldavHarness.js:

    node test-support/caldavHarness.js > /tmp/h.json &   # prints base + tokens
    python -m venv v && v/bin/pip install caldav==3.7.0a0 icalendar==6.3.1 vobject==0.9.9
    v/bin/python test/caldav_ha_check.py /tmp/h.json
"""
import json
import sys
from datetime import datetime, timedelta, timezone

import caldav

info = json.load(open(sys.argv[1]))
base = info["base"] + "/caldav/"
fails = []


def check(ok, what):
    print(("ok   " if ok else "FAIL ") + what)
    if not ok:
        fails.append(what)


def calendars(token):
    client = caldav.DAVClient(base, username="ha", password=token)
    out = {}
    for cal in client.get_principal().get_calendars():
        out[cal.get_display_name()] = (cal, cal.get_supported_components())
    return client, out


# Home Assistant signs in with the "ha" household token: Household and Family, not dayGLANCE.
client, cals = calendars(info["ha"])
check(set(cals) == {"Anderson Household", "Anderson Family", "Household groceries", "Family tasks", "Family board"}, f"ha sees the Household and Family calendars and lists only: {sorted(cals)}")
LISTS = {"Household groceries", "Family tasks"}
check(all(comps == ["VEVENT"] for n, (_, comps) in cals.items() if n not in LISTS), "calendars say they keep VEVENT")
check(all(comps == ["VTODO"] for n, (_, comps) in cals.items() if n in LISTS), "lists say they keep VTODO only (HA makes todo entities of them)")

household = cals["Anderson Household"][0]
start = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(days=1)
# What calendar.create_event does (calendar.py async_create_event).
household.add_event(summary="Date night", dtstart=start, dtend=start + timedelta(hours=2), description="from HA")
household.add_event(summary="Trash out", dtstart=start.date(), dtend=start.date() + timedelta(days=1), rrule={"FREQ": "WEEKLY"})

# What the coordinator does: search with expand over a window.
events = household.search(start=start - timedelta(days=1), end=start + timedelta(days=22), event=True, expand=True)
titles = [str(e.vobject_instance.vevent.summary.value) for e in events]
check(titles.count("Date night") == 1, f"search finds the new event once: {titles}")
check(titles.count("Trash out") >= 3, f"repeating event expands to its weeks: {titles.count('Trash out')}")

# The kiosk tokens read their own board's calendar and cannot write.
_, k1 = calendars(info["kiosk1"])
_, k2 = calendars(info["kiosk2"])
check(set(k1) == {"Anderson Household", "Anderson Family", "Household groceries", "Family tasks"}, f"kiosk 1 sees both boards: {sorted(k1)}")
check(set(k2) == {"Anderson Family", "Family tasks", "Family board"}, f"kiosk 2 sees Family only: {sorted(k2)}")
try:
    k2["Anderson Family"][0].add_event(summary="nope", dtstart=start, dtend=start + timedelta(hours=1))
    check(False, "kiosk 2 cannot add events")
except Exception as e:  # noqa: BLE001
    check("403" in str(e) or "Forbidden" in str(e) or "Authorization" in type(e).__name__, f"kiosk 2 cannot add events ({type(e).__name__})")

# Wizard's own token sees dayGLANCE too, with his private dentist visit.
_, w = calendars(info["wizard"])
check("dayGLANCE" in w, f"wizard sees dayGLANCE: {sorted(w)}")
day = w["dayGLANCE"][0]
now = datetime.now(timezone.utc)
devents = day.search(start=now - timedelta(days=1), end=now + timedelta(days=10), event=True, expand=True)
dt = [str(e.vobject_instance.vevent.summary.value) for e in devents]
check("Dentist #private" in dt and "Recycling" in dt, f"dayGLANCE events: {dt}")
day.add_event(summary="Haircut", dtstart=start, dtend=start + timedelta(minutes=45))
dt2 = [str(e.vobject_instance.vevent.summary.value) for e in day.search(start=now - timedelta(days=1), end=now + timedelta(days=10), event=True, expand=True)]
check("Haircut" in dt2, "an event added over CalDAV lands in dayGLANCE and reads back")

# Madi's token: no dayGLANCE private item of Wizard's.
_, m = calendars(info["madi"])
md = [str(e.vobject_instance.vevent.summary.value) for e in m["dayGLANCE"][0].search(start=now - timedelta(days=1), end=now + timedelta(days=10), event=True, expand=True)]
check("Dentist #private" not in md, f"madi does not see Wizard's private item: {md}")

# To-do lists, the way HA's CalDAV todo entity uses them (todo.py): search(todo=True,
# include_completed=True), add_todo, get_todo_by_uid + save(no_create=True), delete.
groceries = k1["Household groceries"][0]
groceries.add_todo(summary="Milk", status="NEEDS-ACTION", created=datetime.now(timezone.utc))
groceries.add_todo(summary="Eggs", status="NEEDS-ACTION", created=datetime.now(timezone.utc), due=start.date())
items = groceries.search(todo=True, include_completed=True)
names = sorted(str(t.vobject_instance.vtodo.summary.value) for t in items)
check(names == ["Eggs", "Milk"], f"kiosk 1 adds to Household groceries and reads them back: {names}")
milk = [t for t in items if str(t.vobject_instance.vtodo.summary.value) == "Milk"][0]
uid = str(milk.vobject_instance.vtodo.uid.value)
found = groceries.get_todo_by_uid(uid)
vtodo = found.icalendar_component
vtodo["STATUS"] = "COMPLETED"
vtodo.add("COMPLETED", datetime.now(timezone.utc))
found.save(no_create=True, obj_type="todo")
again = groceries.search(todo=True, include_completed=True)
done = [str(t.icalendar_component.get("STATUS")) for t in again if str(t.icalendar_component.get("SUMMARY")) == "Milk"]
check(done == ["COMPLETED"], f"checking off an item saves: {done}")
open_only = [str(t.icalendar_component.get("SUMMARY")) for t in groceries.search(todo=True, include_completed=False)]
check(open_only == ["Eggs"], f"open items leave the checked-off one out: {open_only}")
groceries.get_todo_by_uid(uid).delete()
check(len(groceries.search(todo=True, include_completed=True)) == 1, "deleting an item works")
try:
    k2["Family tasks"][0].add_todo(summary="Call grandma")
    check(True, "kiosk 2 adds to Family tasks")
except Exception as e:  # noqa: BLE001
    check(False, f"kiosk 2 adds to Family tasks ({e})")
check(len(k2["Family tasks"][0].search(todo=True, include_completed=True)) == 1, "kiosk 2 reads Family tasks")
check(len(household.search(todo=True, include_completed=True)) == 0, "an event calendar answers a to-do search with nothing")

# Propose-only: kiosk 2's create_event on the Family board succeeds for HA, waits for approval.
import urllib.request

board = k2["Family board"][0]
try:
    board.add_event(summary="Cookout", dtstart=start, dtend=start + timedelta(hours=3))
    check(True, "a propose-only token's create_event does not fail in HA's library")
except Exception as e:  # noqa: BLE001
    check(False, f"a propose-only token's create_event does not fail in HA's library ({e})")
seen = [str(e.vobject_instance.vevent.summary.value) for e in board.search(start=start - timedelta(days=1), end=start + timedelta(days=2), event=True, expand=True)]
check("Cookout" not in seen, f"it is not on the calendar before approval: {seen}")


def api(method, path):
    r = urllib.request.Request(info["base"] + "/api/allglance/caldav" + path, method=method, headers={"Authorization": "Bearer " + info["ha"]})
    return json.load(urllib.request.urlopen(r))


pend = api("GET", "/pending")["pending"]
check([p["summary"] for p in pend] == ["Cookout"], f"HA's token sees it waiting: {pend}")
api("POST", "/pending/%s/approve" % pend[0]["id"])
seen = [str(e.vobject_instance.vevent.summary.value) for e in board.search(start=start - timedelta(days=1), end=start + timedelta(days=2), event=True, expand=True)]
check("Cookout" in seen, "after approval kiosk 2 sees it")

print("\n%d failed" % len(fails))
sys.exit(1 if fails else 0)
