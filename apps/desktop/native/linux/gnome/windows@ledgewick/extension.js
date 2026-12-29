// SPDX-FileCopyrightText: 2026 Tihoxodka
// SPDX-License-Identifier: GPL-2.0-or-later
// GNOME on Wayland tells a program nothing about the windows of others, only an extension sees them. This one tells
// native/linux/desktop.py: only the program that has asked, by its name on the bus, and only while it is there.
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import { getPointerWatcher } from 'resource:///org/gnome/shell/ui/pointerWatcher.js';

const PATH = '/local/ledgewick/Windows';
const ABOUT = `<node><interface name="local.ledgewick.Windows">
  <method name="List"><arg type="s" direction="out"/></method>
  <method name="Watch"/>
  <method name="Follow"/>
  <signal name="Windows"><arg type="s"/></signal>
  <signal name="Cursor"><arg type="s"/></signal>
</interface></node>`;
const SHOWN = [Meta.WindowType.NORMAL, Meta.WindowType.DIALOG, Meta.WindowType.MODAL_DIALOG];
const CHANGES = ['position-changed', 'size-changed', 'notify::minimized', 'notify::title', 'notify::fullscreen', 'workspace-changed'];
const SOON_MS = 30;

export default class Windows extends Extension {
  enable() {
    this._watching = new Map(); // name on the bus -> what ends it
    this._following = new Map();
    this._object = Gio.DBusExportedObject.wrapJSObject(ABOUT, this);
    this._object.export(Gio.DBus.session, PATH);
  }

  disable() {
    this._object.unexport();
    this._object = null;
    for (const all of [this._watching, this._following]) for (const name of [...all.keys()]) this._forget(all, name);
    this._watching = this._following = null;
  }

  // --- What the helper asks ---

  List() {
    return JSON.stringify(this._windows());
  }

  WatchAsync(_args, call) {
    this._remember(this._watching, call, () => this._startWatching());
    this._tell(call.get_sender(), 'Windows', this.List());
  }

  FollowAsync(_args, call) {
    this._remember(this._following, call, () => {
      this._pointer = getPointerWatcher().addWatch(33, () => {
        for (const name of this._following.keys()) this._tell(name, 'Cursor', this._cursor());
      });
    });
    this._tell(call.get_sender(), 'Cursor', this._cursor());
  }

  // --- Who listens ---

  _remember(all, call, start) {
    const name = call.get_sender();
    call.return_value(null);
    if (all.has(name)) return;
    if (!all.size) start();
    all.set(name, Gio.bus_watch_name(Gio.BusType.SESSION, name, Gio.BusNameWatcherFlags.NONE, null, () => this._forget(all, name)));
  }

  _forget(all, name) {
    if (!all.has(name)) return;
    Gio.bus_unwatch_name(all.get(name));
    all.delete(name);
    if (all.size) return;
    if (all === this._watching) return this._stopWatching();
    this._pointer?.remove();
    this._pointer = null;
  }

  _tell(name, signal, text) {
    Gio.DBus.session.emit_signal(name, PATH, 'local.ledgewick.Windows', signal, new GLib.Variant('(s)', [text]));
  }

  // --- The windows ---

  _startWatching() {
    const soon = () => this._soon();
    this._signals = [
      [global.display, global.display.connect('restacked', soon)],
      [global.display, global.display.connect('notify::focus-window', soon)],
      [global.display, global.display.connect('window-created', (_display, window) => { this._watchOne(window); soon(); })],
      [global.workspace_manager, global.workspace_manager.connect('active-workspace-changed', soon)],
    ];
    this._perWindow = new Map();
    for (const actor of global.get_window_actors()) if (actor.meta_window) this._watchOne(actor.meta_window);
  }

  _watchOne(window) {
    if (this._perWindow.has(window)) return;
    const ids = CHANGES.map((name) => window.connect(name, () => this._soon()));
    ids.push(window.connect('unmanaged', () => {
      this._dropOne(window);
      this._soon();
    }));
    this._perWindow.set(window, ids);
  }

  _dropOne(window) {
    for (const id of this._perWindow.get(window) ?? []) window.disconnect(id);
    this._perWindow.delete(window);
  }

  _stopWatching() {
    for (const [from, id] of this._signals ?? []) from.disconnect(id);
    for (const window of [...this._perWindow?.keys() ?? []]) this._dropOne(window);
    this._signals = this._perWindow = null;
    if (this._timer) GLib.source_remove(this._timer);
    this._timer = 0;
  }

  /** A window that is dragged changes many times in a second */
  _soon() {
    this._timer ||= GLib.timeout_add(GLib.PRIORITY_DEFAULT, SOON_MS, () => {
      this._timer = 0;
      const now = this.List();
      for (const name of this._watching.keys()) this._tell(name, 'Windows', now);
      return GLib.SOURCE_REMOVE;
    });
  }

  /** The shell may count in pixels of the screen; then this is what one point has of them */
  _scale() {
    return St.ThemeContext.get_for_stage(global.stage).scale_factor || 1;
  }

  _cursor() {
    const [x, y] = global.get_pointer();
    return `${Math.round(x / this._scale())} ${Math.round(y / this._scale())}`;
  }

  /** Front to back, in the order of the arguments of `window` in desktop.py */
  _windows() {
    const [here, scale] = [global.workspace_manager.get_active_workspace(), this._scale()];
    return global.get_window_actors().map((actor) => actor.meta_window).reverse()
      .filter((window) => window && !window.minimized && SHOWN.includes(window.get_window_type()) && window.located_on_workspace(here))
      .map((window) => {
        const { x, y, width, height } = window.get_frame_rect();
        const id = window.get_sandboxed_app_id() || window.get_gtk_application_id() || window.get_wm_class() || '';
        return [String(window.get_id()), id, window.get_title() ?? '', window.get_pid(),
          ...[x, y, width, height].map((v) => Math.round(v / scale)), window.has_focus(), window.is_fullscreen()];
      });
  }
}
