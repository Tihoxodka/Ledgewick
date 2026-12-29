"""The extension for GNOME, see gnome/: put into the home folder of the person, switched on and off. The shell itself finds a new one only at
the next login."""

import filecmp
import json
import shutil
import time
from pathlib import Path

import desktop

ID = "windows@ledgewick"
OURS = Path(__file__).parent / "gnome" / ID


def folder():
    return desktop.data_folders()[0] / "gnome-shell/extensions" / ID


def same():
    files = [f.name for f in OURS.iterdir()]
    return not any(filecmp.cmpfiles(OURS, folder(), files, shallow=False)[1:])


def put():
    shutil.rmtree(folder(), ignore_errors=True)
    shutil.copytree(OURS, folder())


def switch(on):
    from gi.repository import Gio

    shell = Gio.Settings.new("org.gnome.shell")
    for key, wanted in (("enabled-extensions", on), ("disabled-extensions", False)):
        rest = [id for id in shell.get_strv(key) if id != ID]
        shell.set_strv(key, [*rest, ID] if wanted else rest)
    if on:
        shell.set_boolean("disable-user-extensions", False)
    Gio.Settings.sync()


def fits():
    """An older or a newer shell does not start it, so it is not offered there."""
    from gi.repository import Gio, GLib

    try:
        asked = Gio.bus_get_sync(Gio.BusType.SESSION).call_sync("org.gnome.Shell", "/org/gnome/Shell", "org.freedesktop.DBus.Properties", "Get",
                                                                GLib.Variant("(ss)", ("org.gnome.Shell", "ShellVersion")), None, 0, 3000, None)
    except GLib.Error:
        return False
    return asked.unpack()[0].split(".")[0] in json.loads((OURS / "metadata.json").read_text("utf8"))["shell-version"]


def state():
    """none: not this desktop or a version we do not know; off; on; login: it will work after the next one."""
    if desktop.kind() != "gnome" or not fits():
        return "none"
    if not folder().is_dir():
        return "off"
    if not same():
        put()  # a newer version of the app, the person has agreed already
    return "on" if isinstance(desktop.connect(), desktop.Gnome) else "login"


def answer(what):
    if what == "on" and desktop.kind() == "gnome":
        put()
        switch(True)
        for _ in range(5):  # one the shell knows already starts at once
            if state() == "on":
                break
            time.sleep(0.2)
    if what == "off":
        switch(False)
        shutil.rmtree(folder(), ignore_errors=True)
    return {"state": state()}
