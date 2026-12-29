"""The tabs and the page of a browser on Linux. The page is read through accessibility, as a screen reader does: also where the person is signed in.
The addresses of the tabs Firefox writes into a file of its own, other browsers tell only the titles."""

import configparser
import json
from pathlib import Path

import programs
from refusal import Refusal

PLACES = (".mozilla/firefox", ".config/mozilla/firefox", ".librewolf", ".config/librewolf/librewolf", ".cachy", ".zen", ".config/zen", ".floorp", ".waterfox",
          ".var/app/org.mozilla.firefox/.mozilla/firefox", ".var/app/org.mozilla.firefox/config/mozilla/firefox", ".var/app/io.gitlab.librewolf-community/.librewolf",
          ".var/app/app.zen_browser.zen/.zen", "snap/firefox/common/.mozilla/firefox")
MOST_TABS = 40


def unpack(data):
    """The LZ4 of Mozilla: eight letters, the size, one block."""
    if data[:8] != b"mozLz40\0":
        raise ValueError("not a file of Firefox")
    size, out, at = int.from_bytes(data[8:12], "little"), bytearray(), 12

    def more(length):
        nonlocal at
        while length >= 15:
            length += data[at]
            at += 1
            if data[at - 1] != 255:
                break
        return length

    while at < len(data):
        token = data[at]
        at += 1
        literal = more(token >> 4)
        out += data[at:at + literal]
        at += literal
        if at >= len(data):
            break
        back = int.from_bytes(data[at:at + 2], "little")
        at += 2
        length = more(token & 15) + 4
        begin = len(out) - back
        if back == 0 or begin < 0 or len(out) > size:
            raise ValueError("a broken file")
        for i in range(length):  # it may repeat what it is writing now
            out.append(out[begin + i])
    return bytes(out)


def saved_tabs():
    """The windows of Firefox as it saved them, 15 seconds ago at most: [[{title, url, active}]]."""
    files = []
    for place in PLACES:
        top = Path.home() / place
        profiles = configparser.RawConfigParser(strict=False)
        profiles.read(top / "profiles.ini", "utf8")
        for section in profiles.sections():
            file = top / profiles[section].get("Path", "") / "sessionstore-backups/recovery.jsonlz4"
            if "Path" in profiles[section] and file.is_file():
                files.append(file)
    if not files:
        return []
    try:
        state = json.loads(unpack(max(files, key=lambda f: f.stat().st_mtime).read_bytes()))
    except (ValueError, IndexError, OSError):
        return []
    windows = [w for w in state.get("windows", []) if not w.get("isPrivate")]
    selected = int(state.get("selectedWindow") or 1) - 1
    if 0 <= selected < len(windows):
        windows.insert(0, windows.pop(selected))
    found = []
    for w in windows:
        tabs = []
        for n, tab in enumerate(w.get("tabs", []), 1):
            pages = tab.get("entries") or [{}]
            page = pages[max(0, min(int(tab.get("index") or 1), len(pages)) - 1)]
            tabs.append({"title": page.get("title") or page.get("url") or "", "url": page.get("url") or "", "active": n == w.get("selected")})
        found.append(tabs)
    return found


def browsers():
    found = programs.windows_of(programs.BROWSERS)
    if not found:
        raise Refusal("safari-not-running")
    return found


def tabs(args):
    out, urls = [], {}
    windows = browsers()
    for window in saved_tabs():
        for tab in window:
            urls.setdefault(tab["title"], tab["url"])
    for w, (_app, frame) in enumerate(windows, 1):
        for n, tab in enumerate(programs.tabs_of(frame), 1):
            title = programs.name(tab)
            url = next((u for t, u in urls.items() if t and title.startswith(t)), "")
            out.append({"windowIndex": w, "tabIndex": n, "active": w == 1 and programs.has(tab, programs.S.SELECTED), "title": title[:160], "url": url[:300]})
    if not out:  # a browser that shows no list of tabs: what it has saved
        out = [{"windowIndex": w, "tabIndex": n, "active": w == 1 and tab["active"], "title": tab["title"][:160], "url": tab["url"][:300]}
               for w, window in enumerate(saved_tabs(), 1) for n, tab in enumerate(window, 1)]
    return {"count": len(out[:MOST_TABS]), "tabs": out[:MOST_TABS]}


def tab_at(args):
    windows = browsers()
    w = max(1, int(args.get("windowIndex") or 1))
    frame = windows[w - 1 if w <= len(windows) else 0][1]
    found, n = programs.tabs_of(frame), int(args.get("tabIndex") or 0)
    return frame, found[n - 1] if 1 <= n <= len(found) else None


def page(args):
    frame, tab = tab_at(args)
    if tab is not None and not programs.has(tab, programs.S.SELECTED):
        # Only the page in front is there for a screen reader, and turning the pages for the person is not reading
        title = programs.name(tab)
        url = next((t["url"] for window in saved_tabs() for t in window if t["title"] and title.startswith(t["title"])), "")
        return {"title": title, "url": url, "jsBlocked": True}
    found = programs.documents(frame)
    if not found:
        raise Refusal("safari-closed", permission="safari")  # it has not been told to show its pages
    document = found[0]
    most = max(500, min(int(args.get("maxChars") or 16_000), 40_000))
    text, url, title = programs.whole_text(document), programs.address(document), programs.name(document) or programs.name(frame)
    if len(text) < 40 and url.startswith("http"):
        return {"title": title, "url": url, "jsBlocked": True}  # the app reads a public page itself
    return {"title": title, "url": url, "selection": "", "source": "accessibility", "truncated": len(text) > most, "text": text[:most]}


def switch(args):
    _, tab = tab_at(args)
    if tab is None or not programs.press(tab):
        raise Refusal("safari-tab-not-found")
    return {"switched": True, "title": programs.name(tab), "url": ""}


def ping(_args):
    windows = browsers()
    return {"running": True, "tabsCount": sum(len(programs.tabs_of(f)) for _, f in windows), "jsEnabled": bool(programs.documents(windows[0][1]))}
