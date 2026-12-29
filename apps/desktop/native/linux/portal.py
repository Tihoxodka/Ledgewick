"""A picture of the screen through the portal, for GNOME and other desktops on Wayland without a program for it. The desktop asks the
person the first time and remembers the answer."""

import os
from urllib.parse import unquote, urlparse


def shot():
    from gi.repository import Gio, GLib
    from PIL import Image

    bus = Gio.bus_get_sync(Gio.BusType.SESSION)
    token = f"ledgewick{os.getpid()}"
    path = f"/org/freedesktop/portal/desktop/request/{bus.get_unique_name()[1:].replace('.', '_')}/{token}"
    loop, got = GLib.MainLoop(), []

    def answered(_bus, _sender, _path, _interface, _signal, values):
        got.append(values.unpack())
        loop.quit()

    bus.signal_subscribe("org.freedesktop.portal.Desktop", "org.freedesktop.portal.Request", "Response", path, None, Gio.DBusSignalFlags.NONE, answered)
    options = {"handle_token": GLib.Variant("s", token), "interactive": GLib.Variant("b", False)}
    bus.call_sync("org.freedesktop.portal.Desktop", "/org/freedesktop/portal/desktop", "org.freedesktop.portal.Screenshot", "Screenshot",
                  GLib.Variant("(sa{sv})", ("", options)), None, Gio.DBusCallFlags.NONE, 5000)
    GLib.timeout_add_seconds(60, loop.quit)
    loop.run()
    if not got or got[0][0] != 0:
        raise SystemExit("The desktop did not allow a picture of the screen")
    file = unquote(urlparse(got[0][1]["uri"]).path)
    try:
        return Image.open(file).convert("RGB")
    finally:
        os.unlink(file)  # the portal leaves it in the pictures of the person
