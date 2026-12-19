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
check(set(cals) == {"Anderson Household", "Anderson Family"}, f"ha sees Household and Family only: {sorted(cals)}")
check(all("VEVENT" in comps for _, comps in cals.values()), "calendars say they keep VEVENT")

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
check(set(k1) == {"Anderson Household", "Anderson Family"}, f"kiosk 1 sees both boards: {sorted(k1)}")
check(set(k2) == {"Anderson Family"}, f"kiosk 2 sees Family only: {sorted(k2)}")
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

print("\n%d failed" % len(fails))
sys.exit(1 if fails else 0)
