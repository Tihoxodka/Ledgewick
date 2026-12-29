"""Windows of other programs through accessibility (AT-SPI): what is in them, the text of a page or a letter, filling in fields.

It is what screen readers use, and it works on Wayland and on X11. Nothing is typed or clicked with a made-up keyboard or mouse: the program
itself is asked to do it. Firefox, Chromium and the programs of Qt show their contents only when accessibility is on for the session.
"""

import os
import re
import time

import gi

gi.require_version("Atspi", "2.0")
from gi.repository import Atspi, Gio, GLib  # noqa: E402

import desktop  # noqa: E402
from refusal import Refusal  # noqa: E402

R, S = Atspi.Role, Atspi.StateType
Atspi.set_timeout(1500, 3000)

# The names are those of the Mac, the server knows them
ROLES = {
    R.ENTRY: "AXTextField", R.TEXT: "AXTextArea", R.PASSWORD_TEXT: "AXSecureTextField", R.COMBO_BOX: "AXComboBox", R.PUSH_BUTTON: "AXButton",
    R.TOGGLE_BUTTON: "AXButton", R.CHECK_BOX: "AXCheckBox", R.RADIO_BUTTON: "AXRadioButton", R.SPIN_BUTTON: "AXIncrementor",
    R.SLIDER: "AXSlider", R.PAGE_TAB: "AXTab", R.LINK: "AXLink", R.DATE_EDITOR: "AXDateField", R.PARAGRAPH: "AXTextArea",
}
WORDS = {R.LABEL, R.STATIC, R.HEADING}
WEB = {R.DOCUMENT_WEB, R.DOCUMENT_EMAIL, R.DOCUMENT_FRAME, R.DOCUMENT_TEXT}
FRAMES = {R.FRAME, R.DIALOG, R.WINDOW, R.ALERT, R.FILE_CHOOSER}
SKIPPED = {R.MENU_BAR, R.SCROLL_BAR, R.REDUNDANT_OBJECT}
PRESSED = ("click", "press", "activate", "jump", "toggle", "check", "uncheck", "select")
BLOCKS = {R.PARAGRAPH, R.HEADING, R.LIST_ITEM, R.TABLE_ROW, R.SECTION, R.BLOCK_QUOTE, R.ARTICLE, R.DESCRIPTION_TERM, R.DESCRIPTION_VALUE}
# The server has the same two, see companion/mac_tools.py
BROWSERS = re.compile(r"firefox|librewolf|cachy.browser|\bzen\b|floorp|waterfox|chrom|brave|vivaldi|opera|\bedge\b|falkon|konqueror|epiphany|gnome web|helium", re.I)
MAILERS = re.compile(r"thunderbird|betterbird|evolution|kmail|geary|claws|trojita", re.I)
DOTS = re.compile(r"[\u2022\u25cf\u2981*]+")
SECRET = re.compile(r"passwor|passphrase|парол|lösenord|kennwort|passwort|contraseña|mot de passe|\bpin\b|\bcvv?c?\b", re.I)
DEEP, MOST_NODES, READ_S = 60, 30_000, 12


def quiet(ask, *args, other=None):
    """A window may close or hang while it is asked."""
    try:
        found = ask(*args)
    except GLib.Error:
        return other
    return other if found is None else found


# --- The switch of accessibility ---


def _status(method, types, *values):
    bus = Gio.bus_get_sync(Gio.BusType.SESSION)
    return bus.call_sync("org.a11y.Bus", "/org/a11y/bus", "org.freedesktop.DBus.Properties", method, GLib.Variant(types, values), None,
                         Gio.DBusCallFlags.NONE, 3000).unpack()


def is_on():
    try:
        return bool(_status("Get", "(ss)", "org.a11y.Status", "IsEnabled")[0])
    except GLib.Error:
        return False


def turn_on():
    try:
        _status("Set", "(ssv)", "org.a11y.Status", "IsEnabled", GLib.Variant("b", True))
    except GLib.Error:
        pass
    return is_on()


# --- Looking ---


def name(node):
    return (quiet(node.get_name, other="") or "").strip()


def role(node):
    return quiet(node.get_role, other=R.INVALID)


def has(node, state):
    states = quiet(node.get_state_set)
    return bool(states and states.contains(state))


def kids(node):
    for i in range(min(quiet(node.get_child_count, other=0), 5000)):
        kid = quiet(node.get_child_at_index, i)
        if kid is not None:
            yield kid


def pid(node):
    return quiet(node.get_process_id, other=0)


def frames():
    """The windows of other programs: (program, window)."""
    for app in kids(Atspi.get_desktop(0)):
        if pid(app) == desktop.APP:
            continue
        for frame in kids(app):
            if role(frame) in FRAMES:
                yield app, frame


def program(app):
    return desktop.program_name(name(app))


def active_window():
    for app, frame in frames():
        if has(frame, S.ACTIVE):
            return {"app": program(app), "title": name(frame), "pid": pid(app)}
    return None


def find_window(args):
    """The program already asked about (pid), the one named, or the one in front now."""
    if not is_on():
        raise Refusal("windows-closed", permission="accessibility")
    wanted, called = args.get("pid"), str(args.get("app") or "").strip().lower()
    found = list(frames())
    # The most exact first: the same name, a part of it, a word of the title ("Kate" is "notes.txt — Kate")
    if wanted:
        fits = [f for f in found if pid(f[0]) == wanted]
    elif called:
        names = [(f, program(f[0]).lower(), name(f[0]).lower()) for f in found]
        fits = [f for f, *both in names if called in both] or [f for f, *both in names if any(called in one for one in both)]
    else:
        fits = [f for f in found if has(f[1], S.ACTIVE)] or _in_front(found)
    if not fits:
        raise Refusal("app-not-running", app=args.get("app")) if called else Refusal("no-active-window")
    return next((f for f in fits if has(f[1], S.ACTIVE)), fits[0])


def _in_front(found):
    """Ledgewick itself is active: the window behind it."""
    source = desktop.connect()
    windows = desktop.others(source.list())
    if isinstance(source, desktop.KWin):
        source.close()
    return [f for w in windows[:1] for f in found if pid(f[0]) == w["pid"]]


def is_password(node):
    """GTK 4 does not always say so. Then the name of the field does, or the dots in it."""
    if role(node) == R.PASSWORD_TEXT:
        return True
    if role(node) not in (R.ENTRY, R.TEXT) or quiet(node.get_text_iface) is None:
        return False
    inside = quiet(Atspi.Text.get_text, node, 0, 100, other="")
    return bool(DOTS.fullmatch(inside)) or bool(SECRET.search(label(node)))


def is_editable(node):
    return not is_password(node) and has(node, S.EDITABLE) and quiet(node.get_text_iface) is not None


def lets_write(node):
    """Browsers made from Chromium show their fields but let nobody fill them. Firefox does."""
    return is_editable(node) and quiet(node.get_editable_text_iface) is not None


def text_of(node, most=300):
    if is_password(node):
        return "***"
    if quiet(node.get_text_iface) is None:
        return ""
    return quiet(Atspi.Text.get_text, node, 0, min(quiet(Atspi.Text.get_character_count, node, other=0), most), other="")


def value(node):
    kind = role(node)
    if kind in (R.CHECK_BOX, R.RADIO_BUTTON, R.TOGGLE_BUTTON):
        return "1" if has(node, S.CHECKED) or has(node, S.PRESSED) else "0"
    if kind in (R.SLIDER, R.SPIN_BUTTON) and quiet(node.get_value_iface) is not None:
        return f"{quiet(Atspi.Value.get_current_value, node, other=0):g}"
    return text_of(node) if is_editable(node) or is_password(node) else ""


def label(node):
    """What is written on it or beside it."""
    if own := name(node):
        return own
    for relation in quiet(node.get_relation_set, other=[]):
        if relation.get_relation_type() == Atspi.RelationType.LABELLED_BY and relation.get_n_targets():
            if found := name(relation.get_target(0)):
                return found
    return (quiet(node.get_description, other="") or "").strip()


def shown_label(node):
    def inner(node, depth):
        for kid in list(kids(node))[:12]:
            if role(kid) in WORDS and (found := name(kid) or text_of(kid).strip()):
                return found
            if depth < 3 and (found := inner(kid, depth + 1)):
                return found
        return ""

    return (label(node) or ("" if is_editable(node) else inner(node, 0)))[:120]


def elements(root):
    """Everything a person can use in the window: (node, path, label). A field without a label has the words before it."""
    words, seen = "", 0

    def walk(node, path, depth):
        nonlocal words, seen
        seen += 1
        kind = role(node)
        if depth > DEEP or seen > MOST_NODES or kind in SKIPPED or not (has(node, S.SHOWING) or depth == 0):
            return
        if kind in WORDS:
            found = name(node) or text_of(node).strip()
            words = found if found and len(found) <= 100 else words
        elif (kind in ROLES and kind not in (R.TEXT, R.PARAGRAPH)) or is_editable(node):
            own, editable = label(node), is_editable(node)
            yield node, path, own or (words if editable else shown_label(node))
            if editable:
                words = ""
                return
        for i, kid in enumerate(kids(node)):
            yield from walk(kid, [*path, i], depth + 1)

    return walk(root, [], 0)


def locate(frame, spec, editable_only):
    """The element by its path from ui_inspect or, without a path, by its label."""
    if path := str(spec.get("path") or ""):
        node = frame
        for step in path.split("."):
            node = quiet(node.get_child_at_index, int(step)) if step.isdigit() else None
            if node is None:
                break
        else:
            return node
    called = str(spec.get("label") or "").strip().lower()
    if called:
        fits = [(n, own.lower()) for n, _, own in elements(frame) if own and (is_editable(n) or role(n) in (R.CHECK_BOX, R.COMBO_BOX) or not editable_only)]
        return next((n for n, own in fits if own == called), None) or next((n for n, own in fits if called in own), None)
    return None


def about(node):
    return {"label": shown_label(node), "role": "AXTextArea" if is_editable(node) and role(node) not in ROLES else ROLES.get(role(node), "")}


def focused(frame):
    return next((node for node, _, _ in elements(frame) if has(node, S.FOCUSED)), None)


# --- The tools ---


def ui_target(args):
    app, frame = find_window(args)
    out = {"app": program(app), "bundleId": name(app), "pid": pid(app), "windowTitle": name(frame)}
    if isinstance(args.get("fields"), list):
        found = [locate(frame, one, True) for one in args["fields"]]
        out["fields"] = [{"found": True, **about(node)} if node else {"found": False} for node in found]
    elif "path" in args or "label" in args:
        node = locate(frame, args, False)
        if node is None:
            raise Refusal("no-element")
        out["element"] = about(node)
    elif node := focused(frame):
        out["focused"] = shown_label(node)
    return out


def ui_inspect(args):
    app, frame = find_window(args)
    most = max(10, min(int(args.get("maxElements") or 90), 150))
    found, active = [], {}
    for node, path, own in elements(frame):
        if len(found) == most:
            break
        one = {"ref": f"e{len(found) + 1}", "path": ".".join(map(str, path)), **about(node), "label": own[:120], "editable": lets_write(node)}
        if now := value(node):
            one["value"] = now
        if has(node, S.FOCUSED):
            active = {k: one.get(k, "") for k in ("role", "label", "editable", "value")}
        found.append(one)
    return {"app": program(app), "pid": pid(app), "windowTitle": name(frame), "documentPath": "", "focused": active, "elements": found}


def put(node, text):
    """Replaces the text of a field and looks whether that has worked. If not, the earlier text is put back.

    Never insert_text: in programs of Qt it loses everything after the place where it inserts.
    """
    before = quiet(Atspi.Text.get_text, node, 0, quiet(Atspi.Text.get_character_count, node, other=0), other="")
    if "\ufffc" in before or not lets_write(node):  # a picture or a table stands here, plain text would destroy it
        return ""
    quiet(Atspi.EditableText.set_text_contents, node, text)
    after = None
    for _ in range(10):
        time.sleep(0.03)
        after = quiet(Atspi.Text.get_text, node, 0, quiet(Atspi.Text.get_character_count, node, other=0), other="")
        if after.rstrip("\n") == text.rstrip("\n"):
            return "done"
    if after != before:
        quiet(Atspi.EditableText.set_text_contents, node, before)
    return "password" if after and DOTS.fullmatch(after) else ""


def press(node):
    actions = [(quiet(Atspi.Action.get_action_name, node, i, other="") or "").lower() for i in range(quiet(node.get_n_actions, other=0) if hasattr(node, "get_n_actions") else 0)]
    order = [i for word in PRESSED for i, one in enumerate(actions) if word in one] or list(range(len(actions)))[:1]
    return bool(order) and quiet(Atspi.Action.do_action, node, order[0], other=False)


def ui_set_values(args):
    app, frame = find_window(args)
    fields = args.get("fields")
    if not isinstance(fields, list) or not fields:
        raise Refusal("no-fields")
    yes = {"true", "1", "yes", *(str(w).lower() for w in args.get("yesWords") or [])}
    results = []
    for field in fields:
        wanted = str(field.get("value", ""))
        node, code, method = locate(frame, field, True), "", ""
        if node is None:
            code = "no-element"
        elif is_password(node):
            code = "password-field"
        elif field.get("expectLabel") is not None and shown_label(node) != field["expectLabel"]:
            code = "field-changed"
        elif role(node) == R.CHECK_BOX:
            method = "checkbox"
            if (wanted.lower() in yes) != has(node, S.CHECKED) and not press(node):
                code = "field-refused"
        elif is_editable(node):
            method = "set_text"
            code = {"done": "", "password": "password-field"}.get(put(node, wanted), "field-refused")
        else:
            code = "field-refused"
        results.append({"label": field.get("label") or "", "path": field.get("path") or "", "ok": not code, **({"code": code} if code else {"method": method})})
    return {"app": program(app), "results": results}


def ui_type_text(args):
    text, mode = str(args.get("text") or ""), str(args.get("mode") or "insert").lower()
    if not text:
        raise Refusal("no-text")
    app, frame = find_window(args)
    node = focused(frame)
    if node is not None and is_password(node):
        raise Refusal("no-typing-password")
    if node is None or not is_editable(node):
        node = next((n for n, _, _ in elements(frame) if is_editable(n) and has(n, S.MULTI_LINE)), None)
    if node is None:
        raise Refusal("window-refused", app=program(app))
    before = quiet(Atspi.Text.get_text, node, 0, quiet(Atspi.Text.get_character_count, node, other=0), other="")
    at = len(before) if mode == "append" else max(0, min(quiet(Atspi.Text.get_caret_offset, node, other=0), len(before)))
    if mode == "append" and before.strip():
        text = f"\n{text}" if not before.endswith("\n") else text
    whole = text if mode == "replace" else before[:at] + text + before[at:]
    done = put(node, whole)
    if done != "done":
        raise Refusal("no-typing-password") if done else Refusal("window-refused", app=program(app))
    quiet(Atspi.Text.set_caret_offset, node, len(text) if mode == "replace" else at + len(text))
    return {"app": program(app), "mode": mode, "chars": len(text)}


def ui_click(args):
    if not args.get("path") and not args.get("label"):
        raise Refusal("no-button-name")
    app, frame = find_window(args)
    node = locate(frame, args, False)
    if node is None:
        raise Refusal("no-element")
    shown, expected = shown_label(node), args.get("expectLabel")
    # The question was about one button, and the window may have changed since
    if expected is not None and shown != expected:
        raise Refusal("button-changed", shown=shown, expected=expected)
    if not press(node):
        raise Refusal("not-pressed")
    return {"app": program(app), "clicked": True, "method": "action"}


# --- Pages and letters ---


def whole_text(root):
    """The text of a page as it is read. An object inside a text stands in it as one character."""
    until, seen = time.monotonic() + READ_S, 0

    def read(node, depth):
        nonlocal seen
        seen += 1
        if depth > DEEP or seen > MOST_NODES or time.monotonic() > until or is_password(node):
            return ""
        text = text_of(node, 100_000)
        if "\ufffc" in text:
            inside = kids(node)
            parts = text.split("\ufffc")
            text = parts[0] + "".join(read(kid, depth + 1) + part for part, kid in zip(parts[1:], inside, strict=False))
        elif not text:
            text = "".join(read(kid, depth + 1) for kid in kids(node)) or (name(node) if role(node) in WORDS | {R.LINK, R.PUSH_BUTTON} else "")
        return f"\n{text}\n" if role(node) in BLOCKS else text

    lines = [" ".join(line.split()) for line in read(root, 0).replace("\ufffc", "").split("\n")]
    out = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    return "\n".join(out).strip()


def documents(frame):
    """Pages that can be seen in this window now, the biggest first. Hidden tabs and frames inside a page are left out."""
    found, seen = [], 0

    def walk(node, depth):
        nonlocal seen
        seen += 1
        if depth > DEEP or seen > MOST_NODES:
            return
        for kid in kids(node):
            if role(kid) in SKIPPED or not has(kid, S.SHOWING):
                continue
            if role(kid) in WEB:
                found.append(kid)
            else:
                walk(kid, depth + 1)

    walk(frame, 0)

    def size(node):
        at = quiet(Atspi.Component.get_extents, node, Atspi.CoordType.WINDOW)
        return at.width * at.height if at else 0

    return sorted(found, key=size, reverse=True)


def address(document):
    about = quiet(Atspi.Document.get_document_attributes, document, other={})
    return next((v for k, v in about.items() if k.lower() in ("docurl", "uri", "url")), "")


def windows_of(kinds):
    """Windows of browsers or of mail programs, the active one first."""
    if not is_on():
        raise Refusal("windows-closed", permission="accessibility")
    found = [(app, frame) for app, frame in frames() if kinds.search(f"{program(app)} {name(app)}")]
    return sorted(found, key=lambda f: not has(f[1], S.ACTIVE))


def tabs_of(frame):
    """The tabs of a browser. The lists of tabs on the page itself are not they."""
    def walk(node, depth):
        if depth > 25:
            return []
        for kid in kids(node):
            if role(kid) in WEB:
                continue
            if role(kid) == R.PAGE_TAB_LIST:
                tabs = [t for t in kids(kid) if role(t) == R.PAGE_TAB]
                if tabs:
                    return tabs
            if found := walk(kid, depth + 1):
                return found
        return []

    return walk(frame, 0)


def is_running(kinds):
    for folder in os.listdir("/proc"):
        if folder.isdigit():
            try:
                with open(f"/proc/{folder}/comm") as file:
                    if kinds.search(file.read()):
                        return True
            except OSError:
                continue
    return False
