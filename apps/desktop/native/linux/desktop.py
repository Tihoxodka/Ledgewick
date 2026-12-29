"""What the desktop of Linux tells about the windows of other programs. Every desktop has a way of its own:

- KDE Plasma (KWin): a small script inside KWin sends the windows and the cursor over D-Bus, on every change
- Hyprland and Sway: their own sockets and commands
- any desktop on X11: the properties of the root window
- GNOME on Wayland: a small extension of ours, see gnome/. It is installed only after a "yes"
- the others on Wayland show no windows to programs. Then only the name of the active one is known, from accessibility

Coordinates are from the top left corner of the screen, without the scale of the screen.
"""

import configparser
import functools
import json
import os
import shutil
import socket
import subprocess
import tempfile
import zlib
from pathlib import Path

APP = os.getppid()  # Ledgewick, which has started this helper


def data_folders():
    home = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    rest = os.environ.get("XDG_DATA_DIRS") or "/usr/local/share:/usr/share"
    return [Path(p) for p in [home, *rest.split(":"), "/var/lib/flatpak/exports/share"] if p]


@functools.cache
def _programs():
    """The names of programs by the id of their .desktop file and by the class of their window."""
    names = {}
    for folder in data_folders():
        try:
            files = list(folder.glob("applications/**/*.desktop"))
        except OSError:  # before Python 3.13 also for a folder that may not be read
            continue
        for file in files:
            entry = configparser.RawConfigParser(strict=False, delimiters=("=",), comment_prefixes=("#",))
            try:
                entry.read_string(file.read_text("utf8", "replace"))
                about = entry["Desktop Entry"]
            except (configparser.Error, KeyError, OSError):
                continue
            started = os.path.basename((about.get("Exec", "").split() or [""])[0])
            for key in (file.stem, about.get("StartupWMClass", ""), started):
                if key and about.get("Name") and key not in ("flatpak", "env", "sh", "bash", "snap", "python3"):
                    names.setdefault(key.lower(), about["Name"])
    return names


def program_name(window_class):
    """org.mozilla.firefox -> Firefox: as the person knows it."""
    key = (window_class or "").strip().removesuffix(".desktop")
    return _programs().get(key.lower()) or key.split(".")[-1]


def number(id):
    return zlib.crc32(str(id).encode())


def ask(*command, seconds=3):
    """What a program prints as JSON, None if it is not there or has failed."""
    try:
        done = subprocess.run(command, capture_output=True, timeout=seconds, check=True)
        return json.loads(done.stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def window(id, window_class, title, pid, x, y, w, h, active=False, full=False):
    return {"id": number(id), "app": program_name(window_class), "class": window_class or "", "title": title or "", "pid": pid or 0,
            "x": x, "y": y, "w": w, "h": h, "active": active, "full": full}


# --- KDE Plasma ---

KWIN_SCRIPT = """
var to = "%s", cursor = %s;
function send(method, what) { callDBus(to, "/ledgewick", "local.ledgewick", method, what); }
function here(w) {
  if (w.onAllDesktops) return true;
  if (w.desktops === undefined) return w.desktop === workspace.currentDesktop;
  for (var i = 0; i < w.desktops.length; i++) if (w.desktops[i].id === workspace.currentDesktop.id) return true;
  return w.desktops.length === 0;
}
function all() { return workspace.windowList ? workspace.windowList() : workspace.clientList(); }
function look() {
  var active = workspace.activeWindow || workspace.activeClient, found = [], order = workspace.stackingOrder || all();
  for (var i = order.length - 1; i >= 0; i--) {
    var w = order[i], g = w.frameGeometry;
    if (!w || w.deleted || w.minimized || !(w.normalWindow || w.dialog) || !here(w)) continue;
    found.push([String(w.internalId), String(w.desktopFileName || w.resourceClass), String(w.caption), w.pid, g.x, g.y, g.width, g.height, w === active, w.fullScreen]);
  }
  send("Windows", JSON.stringify(found));
}
function follow(w) {
  if (!w) return;
  ["frameGeometryChanged", "minimizedChanged", "captionChanged", "fullScreenChanged", "desktopsChanged"].forEach(function (name) {
    if (w[name] && w[name].connect) w[name].connect(look);
  });
}
if (cursor) {
  var rest = new QTimer(), moved = false;
  var tell = function () { moved = false; send("Cursor", Math.round(workspace.cursorPos.x) + " " + Math.round(workspace.cursorPos.y)); };
  rest.interval = 33;
  rest.singleShot = true;
  rest.timeout.connect(function () { if (moved) { tell(); rest.start(); } });
  workspace.cursorPosChanged.connect(function () { if (rest.active) { moved = true; return; } tell(); rest.start(); });
  tell();
} else {
  all().forEach(follow);
  (workspace.windowAdded || workspace.clientAdded).connect(function (w) { follow(w); look(); });
  (workspace.windowRemoved || workspace.clientRemoved).connect(look);
  (workspace.windowActivated || workspace.clientActivated).connect(look);
  workspace.currentDesktopChanged.connect(look);
  look();
}
"""


class KWin:
    """KWin has no question "which windows are there", so a script of ours lives in it while this helper does."""

    def __init__(self, on_windows=None, on_cursor=None):
        from gi.repository import Gio, GLib

        self.gio, self.glib = Gio, GLib
        self.windows, self.on_windows, self.on_cursor = None, on_windows, on_cursor
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        about = Gio.DBusNodeInfo.new_for_xml(
            '<node><interface name="local.ledgewick">'
            '<method name="Windows"><arg type="s" direction="in"/></method>'
            '<method name="Cursor"><arg type="s" direction="in"/></method></interface></node>'
        )
        self.bus.register_object("/ledgewick", about.interfaces[0], self._told, None, None)
        self.name = f"ledgewick-{'cursor' if on_cursor else 'watch' if on_windows else 'windows'}-{APP}"
        self._call("/Scripting", "org.kde.kwin.Scripting", "unloadScript", "(s)", self.name)
        script = KWIN_SCRIPT % (self.bus.get_unique_name(), "true" if on_cursor else "false")
        with tempfile.NamedTemporaryFile("w", suffix=".js", dir=os.environ.get("XDG_RUNTIME_DIR")) as file:
            file.write(script)
            file.flush()
            id = self._call("/Scripting", "org.kde.kwin.Scripting", "loadScript", "(ss)", file.name, self.name)[0]
            # Plasma 6 has it at /Scripting/Script<id>, Plasma 5 at /<id>
            for path in (f"/Scripting/Script{id}", f"/{id}"):
                try:
                    self._call(path, "org.kde.kwin.Script", "run", None)
                    break
                except GLib.Error:
                    continue
            else:
                raise OSError("KWin did not run the script")

    def _call(self, path, interface, method, types, *values):
        packed = self.glib.Variant(types, values) if types else None
        return self.bus.call_sync("org.kde.KWin", path, interface, method, packed, None, self.gio.DBusCallFlags.NONE, 3000).unpack()

    def _told(self, _bus, sender, _path, _interface, method, values, call):
        call.return_value(None)
        if method == "Cursor":
            if self.on_cursor:
                self.on_cursor(values.unpack()[0])
            return
        self.windows = [window(*one) for one in json.loads(values.unpack()[0])]
        if self.on_windows:
            self.on_windows(self.windows)

    def list(self):
        turn = self.glib.MainContext.default()
        late = []
        timer = self.glib.timeout_add(2500, lambda: late.append(1))
        while self.windows is None and not late:
            turn.iteration(True)
        if not late:
            self.glib.source_remove(timer)
        return self.windows or []

    def close(self):
        try:
            self._call("/Scripting", "org.kde.kwin.Scripting", "unloadScript", "(s)", self.name)
        except self.glib.Error:
            pass  # KWin itself is gone


# --- GNOME ---


class Gnome:
    """The extension answers from inside the shell. Without it the first question fails, see connect()."""

    def __init__(self, on_windows=None, on_cursor=None):
        from gi.repository import Gio

        self.gio, self.bus = Gio, Gio.bus_get_sync(Gio.BusType.SESSION)

        def told(_bus, _sender, _path, _interface, signal, values):
            text = values.unpack()[0]
            if signal == "Cursor":
                on_cursor(text)
            else:
                on_windows([window(*one) for one in json.loads(text)])

        for method, signal, wanted in (("Watch", "Windows", on_windows), ("Follow", "Cursor", on_cursor)):
            if wanted:
                self.bus.signal_subscribe("org.gnome.Shell", self.INTERFACE, signal, self.PATH, None, Gio.DBusSignalFlags.NONE, told)
                self._call(method)
        if not on_windows and not on_cursor:
            self.list()

    INTERFACE, PATH = "local.ledgewick.Windows", "/local/ledgewick/Windows"

    def _call(self, method):
        return self.bus.call_sync("org.gnome.Shell", self.PATH, self.INTERFACE, method, None, None, self.gio.DBusCallFlags.NONE, 3000).unpack()

    def list(self):
        return [window(*one) for one in json.loads(self._call("List")[0])]


# --- Hyprland, Sway ---


class Hyprland:
    def __init__(self):
        folder = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "hypr", os.environ["HYPRLAND_INSTANCE_SIGNATURE"])
        self.path = os.path.join(folder, ".socket.sock")

    def ask(self, what):
        with socket.socket(socket.AF_UNIX) as line:
            line.settimeout(2)
            line.connect(self.path)
            line.sendall(f"j/{what}".encode())
            parts = []
            while part := line.recv(65536):
                parts.append(part)
        return json.loads(b"".join(parts))

    def list(self):
        shown = {m[key]["id"] for m in self.ask("monitors") for key in ("activeWorkspace", "specialWorkspace")}
        found = [c for c in self.ask("clients") if c["mapped"] and not c["hidden"] and c["workspace"]["id"] in shown]
        # The one used last is in front, and those that float stand above the tiled ones
        found.sort(key=lambda c: (not c.get("fullscreen"), not c["floating"], c["focusHistoryID"]))
        return [window(c["address"], c["class"], c["title"], c["pid"], *c["at"], *c["size"], c["focusHistoryID"] == 0,
                       int(c.get("fullscreen") or 0) >= 2) for c in found]

    def cursor(self):
        at = self.ask("cursorpos")
        return f"{round(at['x'])} {round(at['y'])}"


class Sway:
    def list(self):
        found = []

        def walk(node):
            if node.get("pid") and node.get("visible"):
                about, r = node.get("window_properties") or {}, node["rect"]
                found.append(window(node["id"], node.get("app_id") or about.get("class"), node.get("name"), node["pid"], r["x"], r["y"],
                                    r["width"], r["height"], node.get("focused", False), node.get("fullscreen_mode") == 1))
            for kid in [*node.get("floating_nodes", []), *node.get("nodes", [])]:
                walk(kid)

        walk(ask("swaymsg", "-rt", "get_tree") or {})
        return found


# --- X11 ---


class X11:
    def __init__(self):
        from Xlib import X, display, error

        self.x, self.error, self.display = X, error, display.Display()
        self.root = self.display.screen().root

    def read(self, of, name):
        try:
            found = of.get_full_property(self.display.intern_atom(name), self.x.AnyPropertyType)
        except self.error.XError:
            return []
        return found.value if found else []

    def list(self):
        active = [*self.read(self.root, "_NET_ACTIVE_WINDOW"), 0][0]
        desktop = [*self.read(self.root, "_NET_CURRENT_DESKTOP"), 0][0]
        atom = self.display.intern_atom
        found = []
        for id in reversed(self.read(self.root, "_NET_CLIENT_LIST_STACKING")):
            one = self.display.create_resource_object("window", id)
            state, kind = self.read(one, "_NET_WM_STATE"), self.read(one, "_NET_WM_WINDOW_TYPE")
            on = [*self.read(one, "_NET_WM_DESKTOP"), desktop][0]
            if atom("_NET_WM_STATE_HIDDEN") in state or on not in (desktop, 0xFFFFFFFF):
                continue
            if len(kind) and not {atom("_NET_WM_WINDOW_TYPE_NORMAL"), atom("_NET_WM_WINDOW_TYPE_DIALOG")} & set(kind):
                continue
            try:
                size, at = one.get_geometry(), one.translate_coords(self.root, 0, 0)
                window_class = (one.get_wm_class() or ("", ""))[1]
            except self.error.XError:
                continue  # closed meanwhile
            left, right, top, bottom = [*self.read(one, "_NET_FRAME_EXTENTS"), 0, 0, 0, 0][:4]
            # A window of GTK draws its frame itself, with the shadow around it
            shadow = [*self.read(one, "_GTK_FRAME_EXTENTS"), 0, 0, 0, 0][:4]
            left, right, top, bottom = (a - b for a, b in zip((left, right, top, bottom), shadow))
            title = bytes(self.read(one, "_NET_WM_NAME") or b"").decode("utf8", "replace")
            pid = [*self.read(one, "_NET_WM_PID"), 0][0]
            found.append(window(id, window_class, title, pid, -at.x - left, -at.y - top, size.width + left + right,
                                size.height + top + bottom, id == active, atom("_NET_WM_STATE_FULLSCREEN") in state))
        return found


class Nothing:
    """The desktop shows no windows to programs. Accessibility knows the active one, if it is on."""

    def list(self):
        return []


def on_wayland():
    return bool(os.environ.get("WAYLAND_DISPLAY"))


def kind():
    names = os.environ.get("XDG_CURRENT_DESKTOP", "").upper().split(":")
    if "KDE" in names:
        return "kwin"
    if "GNOME" in names and on_wayland():
        return "gnome"
    if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"):
        return "hyprland"
    if os.environ.get("SWAYSOCK"):
        return "sway"
    return "" if on_wayland() else "x11"


def connect(**listeners):
    """The windows of this desktop. Never an error: without them she only walks along the lower edge of the screen."""
    try:
        return {"kwin": lambda: KWin(**listeners), "gnome": lambda: Gnome(**listeners), "hyprland": Hyprland, "sway": Sway, "x11": X11, "": Nothing}[kind()]()
    except Exception as e:  # noqa: BLE001: a library or a program is not installed, or another version answers otherwise
        print(f"The windows are not known: {e!r}", file=__import__("sys").stderr)
        return Nothing()


def others(windows):
    """Without the windows of Ledgewick itself."""
    return [w for w in windows if w["pid"] != APP]


# --- Sound ---


def parent(pid):
    try:
        return int(Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
    except (OSError, ValueError, IndexError):
        return 0


def is_ours(pid):
    """Ledgewick or a process it has started, at any depth."""
    pid = int(pid or 0)
    while pid > 1:
        if pid == APP:
            return True
        pid = parent(pid)
    return False


def pulse(what):
    """Streams of PipeWire or PulseAudio, both answer pactl."""
    return ask("pactl", "-f", "json", "list", what) or []


def others_listen():
    """A call: another program uses the microphone. One that shows the sound of the speakers as a picture does not count."""
    streams = [s for s in pulse("source-outputs") if not s.get("corked") and not is_ours(s["properties"].get("application.process.id"))]
    if not streams:
        return False
    speakers = {s["index"] for s in pulse("sources") if s["name"].endswith(".monitor")}
    return any(s["source"] not in speakers for s in streams)


def has(program):
    return shutil.which(program) is not None
