"""Letters on Linux, read-only. Thunderbird keeps every letter it has indexed in one file for its search (gloda), with the text, so they are read
from there. In other mail programs only the letter that is open can be read, through accessibility. A draft is made by the app with a mailto: link.
"""

import configparser
import json
import os
import re
import sqlite3
import time
from contextlib import closing
from datetime import datetime
from pathlib import Path
from urllib.parse import unquote, urlparse

from refusal import Refusal

PLACES = (".thunderbird", ".config/thunderbird", ".var/app/org.mozilla.Thunderbird/.thunderbird", ".var/app/org.mozilla.thunderbird/.thunderbird",
          ".var/app/net.thunderbird.Thunderbird/.thunderbird", "snap/thunderbird/common/.thunderbird", ".betterbird")
INDEX = "global-messages-db.sqlite"
# A letter with such words in it is a mailing: the index does not keep the headers
MAILING = re.compile(r"unsubscribe|отписаться|отказаться от рассылки|avregistrera|avprenumerera|abmelden|se désabonner", re.I)
THUNDERBIRD = re.compile("thunderbird|betterbird")


def index():
    """The file of the profile used last."""
    found = []
    for place in PLACES:
        top = Path.home() / place
        profiles = configparser.RawConfigParser(strict=False)
        profiles.read(top / "profiles.ini", "utf8")
        paths = {top / profiles[s]["Path"] for s in profiles.sections() if "Path" in profiles[s]}
        found += [p / INDEX for p in paths if (p / INDEX).is_file()]
    if not found:
        raise Refusal("no-mail-index")
    return max(found, key=lambda p: p.stat().st_mtime)


def rows(sql, values=()):
    file = index()
    # Thunderbird may keep the file to itself while it runs. "immutable" does not ask for the lock: a change at this very moment is an error, not a wrong letter
    for how in ("mode=ro", "immutable=1"):
        try:
            with closing(sqlite3.connect(f"{file.as_uri()}?{how}", uri=True, timeout=0.5)) as db:
                return db.execute(sql, values).fetchall(), {name: str(id) for id, name in db.execute("SELECT id, name FROM attributeDefinitions")}
        except sqlite3.DatabaseError as e:
            problem = e
    raise Refusal("mail", error=str(problem))


LETTERS = """
SELECT m.id, m.date, f.folderURI, m.jsonAttributes, t.c1subject, t.c3author, t.c4recipients, t.c0body, t.c2attachmentNames
FROM messages m JOIN folderLocations f ON m.folderID = f.id JOIN messagesText_content t ON t.docid = m.id
WHERE m.deleted = 0 AND {} ORDER BY m.date DESC LIMIT 3000
"""


def letters(condition, values=()):
    found, names = rows(LETTERS.format(condition), values)
    for id, date, folder, about, subject, author, to, body, files in found:
        try:
            read = json.loads(about or "{}").get(names.get("read", ""), True)
        except ValueError:
            read = True
        yield {
            "id": id, "ts": (date or 0) / 1_000_000, "date": iso((date or 0) / 1_000_000), "folder": unquote(urlparse(folder or "").path).strip("/"),
            "read": bool(read), "subject": subject or "", "sender": clean(author), "to": [one for one in clean(to).split(", ") if one],
            "text": (body or "").strip(), "attachments": [f for f in (files or "").split("\n") if f],
        }


def clean(people):
    """The index writes "undefined" for a person it does not know."""
    return " ".join(w for w in (people or "").split() if w != "undefined")


def iso(seconds):
    return datetime.fromtimestamp(seconds).isoformat(timespec="seconds")  # by the clock of here


def in_inbox(letter):
    return letter["folder"].split("/")[-1].lower() == "inbox"


def number(args, key, usual, least, most):
    return max(least, min(int(args.get(key) or usual), most))


def since(days):
    return (time.time() - days * 86400) * 1_000_000


def mail_search(args):
    days, limit = number(args, "days", 30, 1, 365), number(args, "limit", 12, 1, 30)
    terms, sender = str(args.get("query") or "").lower().split(), str(args.get("sender") or "").strip().lower()
    head, inside = [], []
    for one in letters("m.date > ?", (since(days),)):
        if not in_inbox(one) or (args.get("unreadOnly") and one["read"]) or sender not in one["sender"].lower():
            continue
        first = f"{one['subject']} {one['sender']}".lower()
        if all(t in first for t in terms):
            head.append(one)
        elif all(t in f"{first} {one['text'].lower()}" for t in terms):
            inside.append(one)
    found = sorted((head + inside)[:limit], key=lambda x: -x["ts"])
    return {"count": len(found), "days": days, "messages": [
        {**{k: x[k] for k in ("id", "subject", "sender", "date", "read")}, "mailbox": x["folder"], "preview": " ".join(x["text"].split())[:220]} for x in found]}


def mail_read(args):
    id, most = int(args.get("id") or 0), number(args, "maxChars", 16_000, 500, 40_000)
    if not id:
        raise Refusal("no-letter-id")
    one = next(letters("m.id = ?", (id,)), None)
    if not one:
        raise Refusal("letter-not-found", id=id)
    return {**{k: one[k] for k in ("id", "subject", "sender", "to", "date", "read", "attachments")}, "mailbox": one["folder"],
            "truncated": len(one["text"]) > most, "content": one["text"][:most]}


def mail_ping(_args):
    import programs

    return {"running": programs.is_running(THUNDERBIRD), "searches": is_open()}


def mail_new(args):
    """Unread letters after the letter "afterInFiles", as mail-index.ts gives them on the Mac."""
    import programs

    if not programs.is_running(THUNDERBIRD):
        return {"running": False, "messages": []}
    found = [x for x in letters("m.date > ?", (since(number(args, "days", 3, 1, 30)),)) if in_inbox(x)]
    after, most = args.get("afterInFiles"), number(args, "limit", 20, 1, 50)
    last = max([int(after or 0), *(x["id"] for x in found)])
    fresh = [] if after is None else sorted((x for x in found if x["id"] > int(after) and not x["read"]), key=lambda x: x["id"])
    return {"running": True, "files": True, "last": last, "more": max(0, len(fresh) - most), "messages": [
        {"id": x["id"], "from": x["sender"], "subject": x["subject"], "at": x["date"], "text": x["text"][:4000], "bulk": bool(MAILING.search(x["text"]))}
        for x in fresh[-most:]]}


def mail_current(args):
    """The letter that is open in any mail program: its text as a screen reader has it."""
    import programs

    windows = programs.windows_of(programs.MAILERS)
    if not windows:
        raise Refusal("mail-not-running")
    most = number(args, "maxChars", 16_000, 500, 40_000)
    for app, frame in windows:
        # Thunderbird's own list of letters is a page too, the letter has no address of the program itself
        for page in programs.documents(frame):
            if programs.address(page).startswith(("chrome://", "about:", "resource://")):
                pages = programs.documents(page)
            else:
                pages = [page]
            for one in pages:
                text = "" if programs.address(one).startswith(("chrome://", "about:", "resource://")) else programs.whole_text(one)
                if text:
                    title = programs.name(one) or programs.name(frame)
                    return {"count": 1, "messages": [{"id": 0, "subject": title, "sender": "", "to": [], "date": "", "read": True, "mailbox": "",
                                                     "attachments": [], "truncated": len(text) > most, "content": text[:most]}]}
    raise Refusal("no-letter-selected")


def is_open():
    try:
        return os.access(index(), os.R_OK)
    except Refusal:
        return False
