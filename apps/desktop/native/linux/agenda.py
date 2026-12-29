"""The calendar and the reminders on Linux. There is no store that all programs share, so these are ordinary .ics files: a folder for a calendar
or a list, a file for an event or a task (the layout "vdir"). khal, todoman and vdirsyncer read it as it is, KOrganizer and Merkuro take it as a
"folder with iCal files", and vdirsyncer keeps it the same as Nextcloud, iCloud or Google.

What we do not understand in somebody else's file stays in it word for word.
"""

import os
import re
import uuid
from datetime import datetime, time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from refusal import Refusal

OURS = "X-LEDGEWICK"  # made by her: only of these the app reminds by itself
DAY = timedelta(days=1)


def root():
    chosen = os.environ.get("LEDGEWICK_CALENDARS")
    return Path(chosen) if chosen else Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "calendars"


# --- The format ---


class Part:
    """VEVENT, VTODO and so on: lines as [name, parameters, value] and parts inside."""

    def __init__(self, name):
        self.name, self.lines, self.parts = name, [], []

    def get(self, key):
        return next((line for line in self.lines if line[0] == key), None)

    def text(self, key):
        line = self.get(key)
        return re.sub(r"\\(.)", lambda m: "\n" if m[1] in "nN" else m[1], line[2]) if line else ""

    def set(self, key, value, params=""):
        line = self.get(key)
        if line:
            line[1:] = [params, value]
        else:
            self.lines.append([key, params, value])

    def drop(self, *keys):
        self.lines = [line for line in self.lines if line[0] not in keys]

    def dump(self):
        yield f"BEGIN:{self.name}"
        for name, params, value in self.lines:
            yield from fold(f"{name}{params}:{value}")
        for part in self.parts:
            yield from part.dump()
        yield f"END:{self.name}"


def escape(text):
    return re.sub(r"([\\;,])", r"\\\1", str(text)).replace("\r", "").replace("\n", "\\n")


def fold(line):
    """No line is longer than 75 bytes, and no letter is cut."""
    now, size = "", 0
    for letter in line:
        more = len(letter.encode())
        if size + more > 74:
            yield now
            now, size = " ", 1
        now, size = now + letter, size + more
    yield now


def parse(text):
    top = Part("")
    stack = [top]
    for line in re.sub(r"\r?\n[ \t]", "", text).splitlines():
        found = re.match(r'([\w-]+)((?:;[\w-]+=(?:"[^"]*"|[^":;]*)(?:,(?:"[^"]*"|[^":;]*))*)*):(.*)$', line)
        if not found:
            continue
        name, params, value = found[1].upper(), found[2], found[3]
        if name == "BEGIN":
            stack[-1].parts.append(Part(value.strip().upper()))
            stack.append(stack[-1].parts[-1])
        elif name == "END":
            if len(stack) > 1:
                stack.pop()
        else:
            stack[-1].lines.append([name, params, value])
    return next((p for p in top.parts if p.name == "VCALENDAR"), Part("VCALENDAR"))


def zone(name):
    try:
        return ZoneInfo(name.strip('"').removeprefix("/"))
    except (ValueError, OSError):  # a name of its own, of Outlook for example: most likely the time of here
        return None


def moment(line):
    """(datetime with a zone, True for a whole day). A time without a zone is that of here."""
    _, params, value = line
    if re.fullmatch(r"\d{8}", value.strip()):
        return datetime.strptime(value.strip(), "%Y%m%d").astimezone(), True
    at = datetime.strptime(value.strip().rstrip("Z"), "%Y%m%dT%H%M%S")
    if value.strip().endswith("Z"):
        return at.replace(tzinfo=timezone.utc), False
    named = re.search(r"TZID=([^;]+)", params)
    there = zone(named[1]) if named else None
    return (at.replace(tzinfo=there) if there else at.astimezone()), False


def length_of(text):
    m = re.fullmatch(r"([+-]?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?", text.strip())
    if not m:
        return timedelta()
    weeks, days, hours, minutes, seconds = (int(x or 0) for x in m.groups()[1:])
    return timedelta(weeks=weeks, days=days, hours=hours, minutes=minutes, seconds=seconds) * (-1 if m[1] == "-" else 1)


def stamp(at):
    return at.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def local(at):
    return at.astimezone().isoformat(timespec="seconds")


def written(at, whole):
    """(parameters, value) of a time in a file."""
    return (";VALUE=DATE", at.astimezone().strftime("%Y%m%d")) if whole else ("", stamp(at))


def parse_date(raw):
    """What the model writes: 2026-12-28T10:00, with a zone or without, or only the day. (moment, has a time)"""
    s = str(raw or "").strip()
    if re.fullmatch(r"\d{4}-\d\d-\d\d", s):
        return datetime.fromisoformat(s).astimezone(), False
    if re.match(r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d", s):
        try:
            return datetime.fromisoformat(s).astimezone(), True
        except ValueError:
            pass
    return None


# --- The folders ---


class Entry:
    """A file with its event or task: the main part and the changed copies of a repeating one."""

    def __init__(self, folder, path):
        self.folder, self.path = folder, path
        self.calendar = parse(path.read_text("utf8", "replace"))
        self.parts = [p for p in self.calendar.parts if p.name in ("VEVENT", "VTODO")]
        self.main = next((p for p in self.parts if not p.get("RECURRENCE-ID")), self.parts[0] if self.parts else None)

    @property
    def id(self):
        return self.main.text("UID") or self.path.stem

    def save(self):
        for part in self.parts:
            part.set("DTSTAMP", stamp(datetime.now(timezone.utc)))
            part.set("LAST-MODIFIED", stamp(datetime.now(timezone.utc)))
        write(self.path, self.calendar)


def write(path, calendar):
    path.parent.mkdir(parents=True, exist_ok=True)
    new = path.with_name(f".{path.name}.tmp")
    new.write_bytes("".join(f"{line}\r\n" for line in calendar.dump()).encode())
    new.replace(path)


def title_of(folder):
    file = folder / "displayname"
    return (file.read_text("utf8").strip() if file.is_file() else "") or folder.name


def folders():
    """Every folder with .ics files, also one below another: vdirsyncer makes <account>/<calendar>."""
    top = root()
    if not top.is_dir():
        return []
    return sorted(d for d in top.rglob("*") if d.is_dir() and not any(p.startswith(".") for p in d.relative_to(top).parts)
                  and ((d / "displayname").is_file() or not any(x.is_dir() for x in d.iterdir())))


def entries(kind, among=None):
    for folder in folders() if among is None else among:
        for path in sorted(folder.glob("*.ics")):
            try:
                entry = Entry(folder, path)
            except OSError:
                continue
            if entry.main and entry.main.name == kind:
                yield entry


def same(a, b):
    return a.strip().casefold() == b.strip().casefold()


def new_folder(name):
    base = re.sub(r"[^\w-]+", "-", name.lower()).strip("-") or "list"
    folder, n = root() / base, 2
    while folder.exists():
        folder, n = root() / f"{base}-{n}", n + 1
    folder.mkdir(parents=True, mode=0o700)
    (folder / "displayname").write_text(name, "utf8")
    return folder


def new_entry(folder, part):
    id = str(uuid.uuid4())
    now = stamp(datetime.now(timezone.utc))
    part.lines[:0] = [["UID", "", id], ["DTSTAMP", "", now], ["CREATED", "", now], [OURS, "", "1"]]
    calendar = Part("VCALENDAR")
    calendar.lines = [["VERSION", "", "2.0"], ["PRODID", "", "-//Ledgewick//EN"]]
    calendar.parts = [part]
    write(folder / f"{id}.ics", calendar)
    return id


def alarm(part, trigger, params=""):
    ring = Part("VALARM")
    ring.lines = [["ACTION", "", "DISPLAY"], ["DESCRIPTION", "", part.get("SUMMARY")[2]], ["TRIGGER", params, trigger]]
    part.parts.append(ring)


# --- Reminders ---


def lists():
    """Folders for tasks: those with a task and those that are empty."""
    return [f for f in folders() if not any(f.glob("*.ics")) or any(True for _ in entries("VTODO", [f]))]


def find_list(name, create=False):
    found = next((f for f in lists() if same(title_of(f), name)), None)
    return (found, False) if found or not create else (new_folder(name), True)


def is_done(task):
    return task.text("STATUS").upper() in ("COMPLETED", "CANCELLED") or task.get("COMPLETED") is not None


def due_of(task):
    line = task.get("DUE")
    return moment(line) if line else None


def reminders_create_list(args):
    name = str(args.get("list") or args.get("name") or "").strip()
    if not name:
        raise Refusal("no-list-name")
    folder, created = find_list(name, create=True)
    return {"list": title_of(folder), "created": created, "alreadyExisted": not created}


def reminders_list(args):
    name, limit = str(args.get("list") or "").strip(), max(1, min(int(args.get("limit") or 30), 100))
    known = [title_of(f) for f in lists()]
    among = None
    if name:
        folder, _ = find_list(name)
        if not folder:
            return {"list": name, "items": [], "availableLists": known}
        among = [folder]
    found = [e for e in entries("VTODO", among) if args.get("includeCompleted") or not is_done(e.main)]
    never = datetime.max.replace(tzinfo=timezone.utc)
    found.sort(key=lambda e: (due_of(e.main) or (never,))[0])
    items = []
    for e in found[:limit]:
        item = {"id": e.id, "title": e.main.text("SUMMARY"), "list": title_of(e.folder), "completed": is_done(e.main),
                "priority": int(e.main.text("PRIORITY") or 0)}
        if notes := e.main.text("DESCRIPTION"):
            item["notes"] = notes[:300]
        if due := due_of(e.main):
            item["due"] = due[0].astimezone().date().isoformat() if due[1] else local(due[0])
        items.append(item)
    return {"items": items, "total": len(found), "availableLists": known}


def reminders_add(args):
    titles = [str(t).strip() for t in [args.get("title") or "", *(args.get("titles") or [])] if str(t).strip()]
    if not titles:
        raise Refusal("no-reminder-text")
    name = str(args.get("list") or "").strip()
    if not name:
        raise Refusal("no-list-name")
    folder, created = find_list(name, create=True)
    due, items = parse_date(args.get("due")), []
    for title in dict.fromkeys(titles):
        task = Part("VTODO")
        task.set("SUMMARY", escape(title))
        task.set("STATUS", "NEEDS-ACTION")
        if notes := str(args.get("notes") or "").strip():
            task.set("DESCRIPTION", escape(notes))
        if args.get("priority") is not None:
            task.set("PRIORITY", str(max(0, min(int(args["priority"]), 9))))
        item = {"title": title, "list": title_of(folder)}
        if due:
            at, has_time = due
            params, value = written(at, not has_time)
            task.set("DUE", value, params)
            item["due"] = local(at) if has_time else at.date().isoformat()
            if has_time:
                alarm(task, stamp(at), ";VALUE=DATE-TIME")
        items.append({"id": new_entry(folder, task), **item})
    if len(items) == 1:
        return {**items[0], "listCreated": created}
    return {"list": title_of(folder), "listCreated": created, "count": len(items), "items": items}


def reminders_complete(args):
    id, title, name = (str(args.get(k) or "").strip() for k in ("id", "title", "list"))
    if not id and not title:
        raise Refusal("no-reminder")
    folder = find_list(name)[0] if name else None
    left = [e for e in entries("VTODO", [folder] if folder else None) if not is_done(e.main)]
    called = lambda e: e.main.text("SUMMARY").casefold()  # noqa: E731
    fits = [e for e in left if e.id == id] if id else (
        [e for e in left if called(e) == title.casefold()] or [e for e in left if title.casefold() in called(e)])
    if not fits:
        raise Refusal("reminder-not-found")
    entry = fits[0]
    entry.main.set("STATUS", "COMPLETED")
    entry.main.set("COMPLETED", stamp(datetime.now(timezone.utc)))
    entry.main.set("PERCENT-COMPLETE", "100")
    entry.save()
    return {"id": entry.id, "title": entry.main.text("SUMMARY"), "list": title_of(entry.folder), "completed": True}


# --- Events ---


class Event:
    """One event in time, of a repeating one one of its days."""

    def __init__(self, entry, part, start, end, whole, repeats, original):
        self.entry, self.part, self.start, self.end, self.whole = entry, part, start, end, whole
        self.repeats, self.original = repeats, original
        self.title = part.text("SUMMARY")


def times_of(part):
    start, whole = moment(part.get("DTSTART"))
    if line := part.get("DTEND"):
        return start, moment(line)[0], whole
    if line := part.get("DURATION"):
        return start, start + length_of(line[2]), whole
    return start, start + (DAY if whole else timedelta()), whole


def repeated(part, start, after, before):
    """The beginnings between two moments, by the clock of the event: a meeting at ten stays at ten when the clocks change."""
    from dateutil.rrule import rrulestr

    there = start.tzinfo
    plain = lambda at: at.astimezone(there).replace(tzinfo=None)  # noqa: E731
    rule = part.get("RRULE")[2]
    if until := re.search(r"UNTIL=(\d{8}(?:T\d{6}Z?)?)", rule):
        whole_day = "T" not in until[1]
        last = moment(["", "", until[1]])[0]
        last = last.replace(tzinfo=None) + DAY - timedelta(seconds=1) if whole_day else plain(last)
        rule = rule.replace(until[1], last.strftime("%Y%m%dT%H%M%S"))
    begins = set(rrulestr(rule, dtstart=start.replace(tzinfo=None)).between(plain(after), plain(before), inc=True))
    for key, change in (("RDATE", begins.add), ("EXDATE", begins.discard)):
        for name, params, values in (line for line in part.lines if line[0] == key):
            for value in values.split(","):
                if re.fullmatch(r"\d{8}(T\d{6}Z?)?", value.strip()):
                    at = plain(moment([name, params, value])[0])
                    if key == "EXDATE" or plain(after) <= at <= plain(before):
                        change(at)
    # Without a zone of its own the offset of the first day is not that of another season
    return [at.replace(tzinfo=there) if isinstance(there, ZoneInfo) else at.astimezone() for at in sorted(begins)]


def events(after, before):
    """Every event that touches this time, in order."""
    found = []
    for entry in entries("VEVENT"):
        try:
            found += _of(entry, after, before)
        except (ValueError, TypeError, OverflowError):
            continue  # one broken file does not hide the others
    return sorted(found, key=lambda e: e.start)


def _of(entry, after, before):
    main, found = entry.main, []
    if main.text("STATUS").upper() == "CANCELLED" or not main.get("DTSTART"):
        return []
    changed = {moment(p.get("RECURRENCE-ID"))[0]: p for p in entry.parts if p.get("RECURRENCE-ID")}
    repeats = main.get("RRULE") is not None
    start, end, whole = times_of(main)
    if repeats:
        for at in repeated(main, start, after - (end - start), before):
            if at not in changed:
                found.append(Event(entry, main, at, at + (end - start), whole, True, at))
    elif not main.get("RECURRENCE-ID"):
        found.append(Event(entry, main, start, end, whole, False, start))
    for original, part in changed.items():
        if part.text("STATUS").upper() != "CANCELLED":
            a, b, whole = times_of(part)
            found.append(Event(entry, part, a, b, whole, True, original))
    return [e for e in found if e.start < before and (e.end > after or e.start >= after)]


def calendars():
    """Folders for events. An empty one is a list for tasks."""
    return [f for f in folders() if any(True for _ in entries("VEVENT", [f]))]


def brief(event):
    return {"title": event.title, "start": local(event.start), "end": local(event.end)}


def calendar_list(args):
    midnight = lambda at: datetime.combine(at.date(), time()).astimezone()  # noqa: E731
    first = parse_date(args.get("from")) or (midnight(datetime.now()), True)
    last = parse_date(args.get("to"))
    start = first[0]
    if last:
        end = last[0] if last[1] else midnight(last[0].replace(tzinfo=None) + DAY) - timedelta(seconds=1)
    else:
        end = start + timedelta(days=max(1, min(int(args.get("days") or 7), 90)))
    limit, found = max(1, min(int(args.get("limit") or 40), 120)), events(start, end)
    items = []
    for e in found[:limit]:
        item = {"id": e.entry.id, **brief(e), "allDay": e.whole, "calendar": title_of(e.entry.folder)}
        if e.whole:  # the end in a file is the next day
            item["end"] = local(e.end - timedelta(seconds=1))
        for key, name, most in (("location", "LOCATION", 200), ("notes", "DESCRIPTION", 300)):
            if text := e.part.text(name):
                item[key] = text[:most]
        items.append(item)
    return {"from": local(start), "to": local(end), "events": items, "total": len(found), "calendars": [title_of(f) for f in calendars()]}


def conflicts(start, end, but=None):
    return [brief(e) for e in events(start, end) if not e.whole and e.end > start and not (but and e.entry.path == but.entry.path and e.start == but.start)]


def calendar_add(args):
    title, begin = str(args.get("title") or "").strip(), parse_date(args.get("start"))
    if not title:
        raise Refusal("no-event-title")
    if not begin:
        raise Refusal("bad-event-start")
    start, has_time = begin
    whole = bool(args.get("allDay", not has_time))
    until = parse_date(args.get("end"))
    if whole:
        end = (until[0] if until else start) + DAY
    else:
        end = until[0] if until else start + timedelta(minutes=max(15, min(int(args.get("durationMinutes") or 60), 720)))
    if end <= start:
        raise Refusal("bad-event-start")
    asked = str(args.get("calendar") or "").strip()
    known = [f for f in calendars() if os.access(f, os.W_OK)]
    folder = next((f for f in known if same(title_of(f), asked)), None) or next(iter(known), None) or new_folder(str(args.get("newCalendar") or "Calendar"))
    busy = [] if whole else conflicts(start, end)
    event = Part("VEVENT")
    event.set("SUMMARY", escape(title))
    for key, at in (("DTSTART", start), ("DTEND", end)):
        params, value = written(at, whole)
        event.set(key, value, params)
    for key, name in (("LOCATION", "location"), ("DESCRIPTION", "notes")):
        if args.get(name):
            event.set(key, escape(args[name]))
    ahead = int(args.get("alarmMinutes", -1 if whole else 30))
    if ahead >= 0:
        alarm(event, f"-PT{ahead}M")
    id = new_entry(folder, event)
    return {"id": id, "title": title, "start": local(start), "end": local(end), "allDay": whole, "calendar": title_of(folder),
            "location": str(args.get("location") or ""), "conflicts": busy}


def calendar_move(args):
    """Moves an event that is already there. With "look" it changes nothing and only says which event it is."""
    title = str(args.get("title") or "").strip()
    if not title:
        raise Refusal("no-event-title")
    was, to = parse_date(args.get("from")), parse_date(args.get("start"))
    if not was or not to or not to[1]:
        raise Refusal("bad-event-start")
    day = datetime.combine(was[0].date(), time()).astimezone()
    fits = [e for e in events(day, day + DAY) if not e.whole and e.start.astimezone().date() == day.date()
            and (e.entry.id == args["id"] if args.get("id") else same(e.title, title))]
    # Two with one title in a day: only the time tells them apart. One alone may be found by the day
    if len(fits) > 1:
        fits = [e for e in fits if abs(e.start - was[0]) < timedelta(minutes=1)]
    expected = parse_date(args.get("expectStart"))
    if len(fits) != 1 or (expected and abs(fits[0].start - expected[0]) >= timedelta(seconds=1)):
        raise Refusal("event-not-found", title=title)
    event = fits[0]
    if not os.access(event.entry.folder, os.W_OK) or not os.access(event.entry.path, os.W_OK):
        raise Refusal("event-read-only", title=event.title)
    if event.part.get("ATTENDEE"):  # others would get a letter about the new time
        raise Refusal("event-has-guests", title=event.title)
    length = timedelta(minutes=max(5, min(int(args["durationMinutes"]), 1440))) if args.get("durationMinutes") else event.end - event.start
    end = to[0] + length
    about = {"id": event.entry.id, "title": event.title, "from": local(event.start), "start": local(to[0]), "end": local(end),
             "calendar": title_of(event.entry.folder), "repeats": event.repeats}
    if args.get("look"):
        return about
    busy, part = conflicts(to[0], end, but=event), event.part
    if event.repeats and not part.get("RECURRENCE-ID"):
        # Of a repeating event only this one moves: a changed copy for its day
        changed = Part("VEVENT")
        changed.lines = [list(line) for line in part.lines]
        changed.parts = part.parts
        changed.drop("RRULE", "RDATE", "EXDATE")
        changed.set("RECURRENCE-ID", stamp(event.original))
        event.entry.calendar.parts.append(changed)
        event.entry.parts.append(changed)
        part = changed
    part.drop("DURATION")
    part.set("DTSTART", stamp(to[0]))
    part.set("DTEND", stamp(end))
    part.set("SEQUENCE", str(int(part.text("SEQUENCE") or 0) + 1))
    event.entry.save()
    return {**about, "conflicts": busy}


# --- Reminding ---


def due_now(args):
    """What has to be said between two moments, in seconds since 1970. Only of what she has written down herself: a calendar program reminds of
    the rest."""
    after, until = (datetime.fromtimestamp(float(args[k]), timezone.utc) for k in ("after", "until"))
    found = []
    for e in entries("VTODO"):
        due = due_of(e.main)
        if e.main.get(OURS) and due and not due[1] and not is_done(e.main) and after < due[0] <= until:
            found.append({"kind": "reminder", "title": e.main.text("SUMMARY"), "at": local(due[0])})
    for e in events(after, until + DAY):
        if not e.part.get(OURS):
            continue
        for ring in e.part.parts:
            if ring.name == "VALARM" and (line := ring.get("TRIGGER")) and "VALUE=DATE-TIME" not in line[1]:
                if after < e.start + length_of(line[2]) <= until:
                    found.append({"kind": "event", "title": e.title, "at": local(e.start)})
    return {"due": found}


def is_open():
    top = root()
    while not top.exists():
        top = top.parent
    return os.access(top, os.W_OK)
