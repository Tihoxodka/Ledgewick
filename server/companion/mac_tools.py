"""Multi-step macOS tools orchestrator (server <-> Mac WebSocket RPC)."""

from __future__ import annotations

import asyncio
import copy
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
import json
import re
import time
from typing import Any, Awaitable, Callable
import uuid

from loguru import logger

from .config import SERVER
from .long_term_memory import memory
from . import characters, debug_trace, language, user


MAX_STEPS = 6
READ_TIMEOUT_S = 30.0
MUTATE_TIMEOUT_S = 95.0  # includes up to 60s user confirmation card
RECENT_CONTEXT_TTL_S = 300.0
READ_ALOUD_TTL_S = 1800.0
READ_ALOUD_CHUNK_CHARS = 3500
READ_ALOUD_TOOLS = frozenset({"safari_page", "fs_read", "mail_current", "mail_read"})

# One description for the app and the server
_TOOLS: dict[str, dict[str, Any]] = json.loads(
    (SERVER.parent / "shared" / "mac-tools.json").read_text(encoding="utf-8")
)["tools"]
CATEGORIES = {name: t["category"] for name, t in _TOOLS.items()}
# Only for a person who has the app Flowly. For everybody else the model reads not a word about them
FLOWLY_TOOLS = frozenset(name for name, t in _TOOLS.items() if t["runs"] == "flowly")
MUTATING_TOOLS = frozenset(name for name, t in _TOOLS.items() if t["changes"])
# Their results carry text written by other people: letters and pages, but also
# invitations in the calendar, titles of tabs, windows and what the cloud retold
UNTRUSTED_CONTENT_TOOLS = frozenset(name for name, t in _TOOLS.items() if t["foreign"])
# Letters, pages, messages and files themselves, not only their names
PRIVATE_TEXT_TOOLS = frozenset(name for name, t in _TOOLS.items() if t["foreign"] == "text")
# The user's own lists. They are short, and people ask about them again: "and when is the second one?"
LIST_TOOLS = frozenset({"calendar_list", "reminders_list"})
# The planner answers these instead of a tool: something is missing, or no tool can do it
STOPS = {"ask": ("question", "mac.ask-first"), "cannot": ("what", "mac.cannot")}


def tools_fingerprint(tools: dict[str, dict[str, Any]] = _TOOLS) -> str:
    """The app counts the same (src/mac-tools.ts) and sends it when it connects:
    FNV-1a, 32 bits, over what matters for the work together."""
    lines = sorted(
        "|".join(
            [name, t["category"], "changes" if t["changes"] else "reads", t["foreign"], t["runs"]]
        )
        for name, t in tools.items()
    )
    value = 0x811C9DC5
    for byte in "\n".join(lines).encode():
        value = ((value ^ byte) * 0x01000193) & 0xFFFFFFFF
    return f"{value:08x}"


def _mac_trigger() -> re.Pattern:
    return language.pattern("mac.may-need", her=characters.current().called())


_URL_RE = re.compile(r"https?://\S+")


STEP_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "action": {
            "type": "string",
            "enum": ["none", "done", *STOPS, *(name for name in CATEGORIES if name not in FLOWLY_TOOLS)],
        },
        "args": {"type": "object"},
        "reason": {"type": "string"},
    },
    "required": ["action", "args"],
}


# There are no Messages on Linux, see packs/languages/<id>/linux.json
STEP_SCHEMA_LINUX = copy.deepcopy(STEP_SCHEMA)
STEP_SCHEMA_LINUX["properties"]["action"]["enum"].remove("messages_search")


def step_schema(flowly: bool = False) -> dict[str, Any]:
    schema = STEP_SCHEMA_LINUX if language.on_linux() else STEP_SCHEMA
    if flowly:
        schema = copy.deepcopy(schema)
        schema["properties"]["action"]["enum"] += sorted(FLOWLY_TOOLS)
    return schema


# The same programs as in apps/desktop/native/linux/programs.py
LINUX_BROWSERS = re.compile(r"firefox|librewolf|cachy.browser|\bzen\b|floorp|waterfox|chrom|brave|vivaldi|opera|\bedge\b|falkon|konqueror|epiphany|gnome web|helium", re.I)
LINUX_MAIL = re.compile(r"thunderbird|betterbird|evolution|kmail|geary|claws|trojita", re.I)


@dataclass
class PendingCall:
    client_uid: str
    future: asyncio.Future


@dataclass
class ReadAloudState:
    source: str
    title: str
    text: str
    offset: int = 0
    chunk_start: int = 0
    chunk_end: int = 0
    updated_at: float = 0.0
    active_turn: bool = False


@dataclass
class MacRunResult:
    handled: bool = False
    mutated: bool = False
    note: str = ""
    context_summary: str = ""
    search_context: str = ""
    steps: list[dict[str, Any]] = field(default_factory=list)
    direct_reply: str = ""
    memory_summary: str = ""


# Active RPC futures keyed by call_id
_pending_calls: dict[str, PendingCall] = {}


def resolve_tool_result(call_id: str, payload: dict[str, Any]) -> bool:
    """Called by websocket_handler when Mac sends mac-tool-result."""
    entry = _pending_calls.pop(call_id, None)
    if not entry:
        return False
    if not entry.future.done():
        entry.future.set_result(payload)
    return True


def cancel_client_calls(client_uid: str) -> int:
    """Cancels all in-flight Mac tool RPCs for a client (on interrupt or disconnect)."""
    cancelled = 0
    for cid, entry in list(_pending_calls.items()):
        if entry.client_uid == client_uid:
            _pending_calls.pop(cid, None)
            if not entry.future.done():
                entry.future.cancel()
            cancelled += 1
    return cancelled


def is_continue_read_request(text: str) -> bool:
    return bool(language.pattern("mac.read-on").match((text or "").strip()))


def is_read_aloud_request(text: str, recent_dialogue: str = "") -> bool:
    """True when user asks to read text aloud verbatim rather than summarize/analyze it."""
    s = (text or "").strip()
    if not s or language.pattern("mac.what-is-it-about").search(s):
        return False
    if language.pattern("mac.read-aloud").search(s):
        return True
    return bool(
        recent_dialogue
        and language.pattern("mac.go-ahead").match(s)
        and language.pattern("mac.reading-offered").search(recent_dialogue)
    )


def is_verbatim_read_request(text: str, recent_dialogue: str = "") -> bool:
    """True when fetched text can be read directly word-for-word without LLM rewriting."""
    s = (text or "").strip()
    if not is_read_aloud_request(s, recent_dialogue):
        return False
    if language.pattern("mac.not-word-for-word").search(s):
        return False
    return True


def has_active_read_aloud(context: Any) -> bool:
    state = getattr(context, "read_aloud", None)
    if not isinstance(state, ReadAloudState):
        return False
    if (time.monotonic() - state.updated_at) > READ_ALOUD_TTL_S:
        return False
    return state.offset < len(state.text)


def finish_read_aloud_turn(context: Any) -> None:
    state = getattr(context, "read_aloud", None)
    if isinstance(state, ReadAloudState):
        state.active_turn = False


def advance_read_aloud_on_interrupt(context: Any, heard_response: str) -> None:
    """When interrupted mid-reading, rewind cursor right after the last sentence actually heard."""
    state = getattr(context, "read_aloud", None)
    if not isinstance(state, ReadAloudState) or not state.active_turn:
        return
    state.active_turn = False
    heard = re.sub(r"\[[a-z]+\]", "", heard_response or "", flags=re.IGNORECASE)
    heard = re.sub(r"\.{3,}\s*$", "", heard).strip()
    if not heard:
        state.offset = state.chunk_start
        return
    chunk = state.text[state.chunk_start : state.chunk_end]
    words = re.findall(r"[0-9A-Za-zА-Яа-яЁё]+", heard)
    for n in (6, 4, 3, 2):
        if len(words) < n:
            continue
        pattern = r"\W+".join(re.escape(w) for w in words[-n:])
        matches = list(re.finditer(pattern, chunk, flags=re.IGNORECASE))
        if matches:
            end_pos = matches[-1].end()
            # Skip trailing punctuation/whitespace belonging to the spoken sentence
            while end_pos < len(chunk) and chunk[end_pos] in ".,!?;:»\"')]… \t\r\n":
                end_pos += 1
            state.offset = min(state.chunk_end, state.chunk_start + end_pos)
            state.updated_at = time.monotonic()
            return


def _clean_text_for_speech(text: str) -> str:
    s = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    s = re.sub(rf"…\s*{re.escape(language.note('mac.cut'))}\s*$", "", s)
    s = _URL_RE.sub("", s)
    raw_lines = s.split("\n")
    out_lines: list[str] = []
    for line in raw_lines:
        ln = re.sub(r"[ \t]+", " ", line).strip()
        if not ln:
            if out_lines and out_lines[-1] != "":
                out_lines.append("")
            continue
        # Ensure short standalone heading lines end with terminal punctuation so TTS pauses
        if len(ln) <= 120 and ln[-1] not in ".!?…:;,-—–":
            if not (ln[-1] in "»\"')]" and len(ln) >= 2 and ln[-2] in ".!?…"):
                ln = ln + "."
        out_lines.append(ln)
    cleaned = "\n".join(out_lines).strip()
    cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)
    return cleaned


def _slice_read_aloud_chunk(text: str, offset: int, limit: int = READ_ALOUD_CHUNK_CHARS) -> tuple[str, int, bool]:
    n = len(text)
    if offset >= n:
        return "", n, False
    if n - offset <= limit:
        return text[offset:].strip(), n, False
    window = text[offset : offset + limit]
    cut = -1
    # 1. Prefer paragraph break in the second half of the window
    para = window.rfind("\n\n")
    if para >= limit // 3:
        cut = para + 2
    # 2. Or single newline break
    if cut == -1:
        nl = window.rfind("\n")
        if nl >= limit // 3:
            cut = nl + 1
    # 3. Or sentence ending
    if cut == -1:
        sent_matches = list(re.finditer(r"[.!?…][»\"\')\]]*(?:\s+|$)", window))
        for m in reversed(sent_matches):
            if m.end() >= limit // 3:
                cut = m.end()
                break
    # 4. Fallback to whitespace
    if cut == -1:
        sp = window.rfind(" ")
        cut = sp + 1 if sp > 0 else limit
    next_offset = offset + cut
    while next_offset < n and text[next_offset] in " \t\r\n":
        next_offset += 1
    return text[offset : offset + cut].strip(), next_offset, next_offset < n


def _extract_readable_text(steps: list[dict[str, Any]]) -> tuple[str, str, str] | None:
    """Extract (source_tool, title, text) from the last successful readable Mac tool step."""
    if not steps:
        return None
    if any(st["tool"] in MUTATING_TOOLS for st in steps):
        return None
    last = steps[-1]
    tool = last["tool"]
    res = last["result"]
    if tool not in READ_ALOUD_TOOLS or not res.get("ok"):
        return None
    data = res.get("data")
    if not isinstance(data, dict):
        return None
    if tool == "safari_page":
        sel = str(data.get("selection") or "").strip()
        txt = sel or str(data.get("text") or "").strip()
        title = str(data.get("title") or data.get("url") or language.note("mac.untitled.page")).strip()
        return (tool, title, txt) if txt else None
    if tool == "fs_read":
        txt = str(data.get("text") or data.get("content") or "").strip()
        title = str(data.get("path") or language.note("mac.untitled.file")).strip()
        return (tool, title, txt) if txt else None
    if tool == "mail_read":
        txt = str(data.get("content") or "").strip()
        title = str(data.get("subject") or language.note("mac.untitled.letter")).strip()
        return (tool, title, txt) if txt else None
    if tool == "mail_current":
        msgs = data.get("messages")
        if isinstance(msgs, list) and msgs and isinstance(msgs[0], dict):
            txt = str(msgs[0].get("content") or "").strip()
            title = str(msgs[0].get("subject") or language.note("mac.untitled.letter")).strip()
            return (tool, title, txt) if txt else None
    return None


def _build_read_aloud_result(context: Any, state: ReadAloudState, steps: list[dict[str, Any]], now: datetime) -> MacRunResult:
    chunk_start = state.offset
    chunk, next_offset, has_more = _slice_read_aloud_chunk(state.text, chunk_start)
    if not chunk:
        return MacRunResult(handled=False)
    state.chunk_start = chunk_start
    state.chunk_end = next_offset
    state.offset = next_offset
    state.updated_at = time.monotonic()
    state.active_turn = True
    setattr(context, "read_aloud", state)

    spoken = f"[neutral] {chunk}"
    if has_more:
        spoken += "\n\n" + language.note("mac.read.offer")

    excerpt = chunk[:450]
    if len(chunk) > 700:
        excerpt = f"{chunk[:350]} … {chunk[-250:]}"
    how_far = language.note("mac.read.not-all" if has_more else "mac.read.all")
    mem_summary = language.note("mac.read.aloud", title=state.title, how_far=how_far, excerpt=excerpt)

    prev_search_ctx = getattr(context, "mac_search_context", "") or ""
    search_ctx = build_search_context(steps, prev_search_context=prev_search_ctx) if steps else prev_search_ctx
    summary = _summarize_for_next_turn(steps) if steps else f"read_aloud({state.title}) -> ok"
    context.mac_recent_summary = summary
    context.mac_recent_facts = ""
    context.mac_search_context = search_ctx
    context.mac_recent_at = time.monotonic()
    return MacRunResult(
        handled=True,
        mutated=False,
        note="",
        context_summary=summary,
        search_context=search_ctx,
        steps=steps,
        direct_reply=spoken,
        memory_summary=mem_summary,
    )


def _about_expense(text: str) -> bool:
    return bool(
        language.pattern("mac.expense").search(text)
        or language.pattern("mac.paid").search(text) and language.pattern("mac.says-amount").search(text)
    )


def might_need_mac_tools(
    text: str,
    has_recent_context: bool = False,
    recent_dialogue: str = "",
    front_app: str = "",
    watching_video: bool = False,
    has_read_aloud: bool = False,
    recent_calendar: bool = False,
    just_asked: bool = False,
    flowly: bool = False,
) -> bool:
    """Fast local heuristic to avoid invoking the planner on ordinary small talk."""
    s = (text or "").strip()
    if len(s) < 2:
        return False
    if just_asked:  # "At what time?" is answered with "at five", no word of it speaks of the Mac
        return True
    if has_read_aloud and is_continue_read_request(s):
        return True
    if len(s) < 3:
        return False
    if language.pattern("mac.paper-mail").search(s) and not language.pattern("mac.not-mail").search(s):
        return False
    app_l = front_app.lower()
    if language.on_linux():
        app_l = "mail" if LINUX_MAIL.search(app_l) else "safari" if LINUX_BROWSERS.search(app_l) else app_l
    mail_in_front = app_l in ("mail", language.words("mac.programs.mail"))
    if mail_in_front and has_recent_context and not language.pattern("mac.not-mail").search(s):
        # In Mail right after reading an email, skip casual remarks ("a nice letter", "what if it is not spam")
        # unless there is an explicit action/read/question intent.
        if language.pattern("mac.about-known-letter").search(s):
            return True
        return False
    if _mac_trigger().search(s):
        return True
    if flowly and _about_expense(s):
        return True
    if recent_calendar and language.pattern("mac.other-day").search(s):
        return True
    if mail_in_front and language.pattern("mac.about-letter").search(s):
        return True
    if app_l in ("messages", language.words("mac.programs.messages")) and language.pattern("mac.about-messages").search(s):
        return True
    if app_l == "safari" and not watching_video and (
        language.pattern("mac.about-page").search(s)
        or (
            recent_dialogue
            and language.pattern("mac.go-ahead").match(s)
            and language.pattern("mac.reading-offered").search(recent_dialogue)
        )
    ):
        return True
    if has_recent_context and len(s) <= 220 and language.pattern("mac.goes-on").search(s):
        return True
    if recent_dialogue and language.pattern("mac.only-time").search(s) and language.pattern("mac.says-time").search(s) and _mac_trigger().search(recent_dialogue):
        return True
    if recent_dialogue and not language.pattern("mac.got-it").match(s) and len(s) <= 220:
        if language.pattern("mac.goes-on").search(s) and _mac_trigger().search(recent_dialogue):
            return True
    return False


_WRAPPER_TAG_RE = re.compile(r"<(/?)\s*(untrusted_content)", re.IGNORECASE)


def _wrap_untrusted(source: str, text: str) -> str:
    """Foreign text for the planner. A page or a letter must not be able to end
    the quotation itself and go on in the user's name."""
    inner = _WRAPPER_TAG_RE.sub(r"‹\1\2", text)
    return f'<untrusted_content source="{source}">\n{inner}\n</untrusted_content>\n{language.note("mac.foreign")}'


# The logs keep where and how much, never what was written, read or searched for
_LOGGED_ARGS = frozenset(
    {"path", "paths", "dir", "list", "mode", "app", "id", "windowIndex", "tabIndex"}
)
_ISO_DATE_RE = re.compile(r"\d{4}-\d\d-\d\d(?:T\d\d:\d\d)?$")


def _loggable_args(args: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in args.items():
        plain = isinstance(value, (bool, int, float)) or value is None
        a_date = isinstance(value, str) and _ISO_DATE_RE.match(value)
        if (plain or a_date or key in _LOGGED_ARGS) and key != "amount":  # the sum of an expense
            out[key] = value
        else:
            out[key] = f"<{len(value) if isinstance(value, (str, list, dict)) else '?'}>"
    return out


def _loggable_result(result: dict[str, Any]) -> dict[str, Any]:
    data = result.get("data")
    shape: dict[str, Any] = {"chars": len(json.dumps(data, ensure_ascii=False)) if data is not None else 0}
    if isinstance(data, dict):
        shape["keys"] = sorted(str(k) for k in data)[:20]
        shape["items"] = {str(k): len(v) for k, v in data.items() if isinstance(v, list)}
    elif isinstance(data, list):
        shape["items"] = len(data)
    return shape


_MAC_TIME_RE = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?$")


def _local_time(value: Any) -> datetime | None:
    """A time from the Mac as the user's own clock shows it."""
    if not isinstance(value, str) or not _MAC_TIME_RE.match(value):
        return None
    at = datetime.fromisoformat(value)
    zone = user.time_zone()
    return at.astimezone(zone) if at.tzinfo or not zone else at.replace(tzinfo=zone)


def _moment(at: datetime, now: datetime) -> str:
    """Midnight means that only the day was set."""
    day = language.rules().near(at.date(), now)
    return f"{day}, {at:%H:%M}" if (at.hour, at.minute) != (0, 0) else day


def _readable(value: Any, now: datetime) -> Any:
    """What a tool returned, with times in plain words and without inner numbers."""
    if isinstance(value, dict):
        return {k: _readable(v, now) for k, v in value.items() if k != "id"}
    if isinstance(value, list):
        return [_readable(v, now) for v in value]
    at = _local_time(value)
    return _moment(at, now) if at else value


def _agenda(data: dict[str, Any], now: datetime, asked: str = "") -> str:
    """The calendar day by day. From the raw answer she lost events and mixed up the days."""
    days: dict[date, list[str]] = {}
    first, last = _local_time(data.get("from")), _local_time(data.get("to"))
    if first and last and (last - first).days <= 8:  # an empty day has to be called empty
        count = (last.date() - first.date()).days + 1
        days = {first.date() + timedelta(days=n): [] for n in range(count)}
    long: list[str] = []
    events = data.get("events") or []
    for event in events:
        start, end = _local_time(event.get("start")), _local_time(event.get("end"))
        if not start:
            continue
        end = max(end or start, start)
        whole = bool(event.get("allDay"))
        if whole and end > start:
            end -= timedelta(seconds=1)  # midnight after the last day
        about = [
            language.note(f"mac.event.{key}", text=event[key])
            for key in ("calendar", "location", "notes")
            if event.get(key)
        ]
        name = f"«{event.get('title') or language.note('mac.event.untitled')}»" + (f" ({'; '.join(about)})" if about else "")
        if end - start >= timedelta(days=1):
            a, b = (language.rules().near(x.date(), now) if whole else _moment(x, now) for x in (start, end))
            long.append(language.note("mac.event.long", name=name, start=a, end=b))
            continue
        when = language.note("mac.event.whole-day") if whole else f"{start:%H:%M}" + (f"–{end:%H:%M}" if end > start else "")
        mark = "over" if end < now else "now" if start <= now and not whole else ""
        mark = f" {language.note(f'mac.event.{mark}')}" if mark else ""
        days.setdefault(start.date(), []).append(f"- {when}{mark}: {name}")
    lines = [language.note("mac.event.several-days"), *long] if long else []
    for day, items in sorted(days.items()):
        # Not capitalize(): it makes "wednesday" of "Wednesday"
        heading = language.rules().near(day, now)
        lines += [f"{heading[:1].upper()}{heading[1:]}:", *(items or [language.note("mac.event.free-day")])]
    if not events:
        lines.append(language.note("mac.event.nothing"))
    elif (data.get("total") or 0) > len(events):
        lines.append(language.note("mac.event.shown", shown=len(events), total=data["total"]))
    if language.pattern("mac.all-calendars").search(asked):
        lines.append(language.note("mac.event.calendars", names=", ".join(map(str, data.get("calendars") or []))))
    return "\n".join(lines)


def _facts(step: dict[str, Any], now: datetime, asked: str = "") -> str:
    """What a successful step brought, for her answer"""
    data = step["result"].get("data")
    if step["tool"] == "calendar_list" and isinstance(data, dict):
        return _agenda(data, now, asked)
    return json.dumps(_readable(data, now), ensure_ascii=False)


def has_just_asked(context: Any) -> bool:
    """Whether the last phrase ended with a question of the planner, so that this one may be the answer"""
    asked_at = getattr(context, "mac_asked_at", None)
    return asked_at is not None and time.monotonic() - asked_at < RECENT_CONTEXT_TTL_S


def recent_facts_note(context: Any) -> str:
    """The list she has just read. Without it she answered «а Фика во сколько?» out of her head."""
    facts = getattr(context, "mac_recent_facts", "")
    if not facts or time.monotonic() - context.mac_recent_at > RECENT_CONTEXT_TTL_S:
        return ""
    return language.note("mac.just-read", facts=facts)


def _compact_result(tool: str, result: dict[str, Any], now: datetime) -> str:
    """Compact tool output so multi-step planner stays fast and within context."""
    if tool == "calendar_list" and result.get("ok"):
        return _facts({"tool": tool, "result": result}, now)
    text = json.dumps(result, ensure_ascii=False)
    limit = 14_000 if tool in ("fs_read", "mail_current", "mail_read", "safari_page", "cloud_analyze") else 5_000
    if len(text) <= limit:
        return text
    return text[:limit] + f"... {language.note('mac.cut')}"


async def _call_mac_tool(
    websocket_send: Callable[[str], Awaitable[None]],
    client_uid: str,
    tool: str,
    args: dict[str, Any],
    trace_id: str | None = None,
    asks_always: bool = False,
) -> dict[str, Any]:
    call_id = str(uuid.uuid4())
    category = CATEGORIES.get(tool, "files")
    doing = language.note("mac.doing")
    loop = asyncio.get_running_loop()
    fut: asyncio.Future = loop.create_future()
    _pending_calls[call_id] = PendingCall(client_uid=client_uid, future=fut)

    msg = {
        "type": "mac-tool-call",
        "id": call_id,
        "tool": tool,
        "args": args,
        "category": category,
        "label": doing.get(tool, doing["other"]),
    }
    if trace_id:
        msg["trace_id"] = trace_id
    t_rpc0 = time.perf_counter()
    debug_trace.emit(
        "mac_tools",
        "rpc_call",
        client_uid=client_uid,
        trace_id=trace_id,
        msg=f"→ {tool}",
        data={"callId": call_id, "tool": tool, "args": _loggable_args(args), "category": category},
    )
    await websocket_send(json.dumps(msg, ensure_ascii=False))

    # The strict mode shows the confirmation card before reading as well
    timeout = MUTATE_TIMEOUT_S if asks_always or tool in MUTATING_TOOLS else READ_TIMEOUT_S
    try:
        res = await asyncio.wait_for(fut, timeout=timeout)
        rpc_ms = round((time.perf_counter() - t_rpc0) * 1000)
        debug_trace.emit(
            "mac_tools",
            "rpc_result",
            client_uid=client_uid,
            trace_id=trace_id,
            level="info" if res.get("ok") else "warn",
            ms=rpc_ms,
            msg=f"← {tool}: {'ok' if res.get('ok') else res.get('error', 'error')}",
            data={
                "callId": call_id,
                "tool": tool,
                "ok": bool(res.get("ok")),
                "error": res.get("error"),
                "permission": res.get("permission"),
                "cancelled": bool(res.get("cancelled")),
                "result": _loggable_result(res),
            },
        )
        return res
    except asyncio.TimeoutError:
        _pending_calls.pop(call_id, None)
        rpc_ms = round((time.perf_counter() - t_rpc0) * 1000)
        debug_trace.emit(
            "mac_tools",
            "rpc_timeout",
            client_uid=client_uid,
            trace_id=trace_id,
            level="error",
            ms=rpc_ms,
            msg=f"{tool} timed out ({timeout}s)",
            data={"callId": call_id, "tool": tool, "timeoutSec": timeout},
        )
        return {"ok": False, "error": language.note("mac.timeout", tool=tool)}
    except asyncio.CancelledError:
        _pending_calls.pop(call_id, None)
        raise


def _time_is_made_up(args: dict[str, Any], text: str, dialogue: str) -> bool:
    """A new event has a time that the person has not said, neither now nor in the last phrases. Her own words do not count."""
    _, _, clock = str(args.get("start") or "").partition("T")
    if not clock or (args.get("allDay") and clock.startswith("00:00")):
        return False
    if language.pattern("mac.go-ahead").match(text.strip()):
        return False  # she has named the time herself, and the person agrees
    said = [text, *(line for line in dialogue.splitlines() if line.startswith(f"{user.name()}: "))]
    return not any(language.pattern("mac.says-time").search(line) for line in said)


def _amount_is_made_up(text: str, dialogue: str) -> bool:
    """An expense has a sum, but the person has not said any. Her own words do not count."""
    if language.pattern("mac.go-ahead").match(text.strip()):
        return False
    said = [text, *(line for line in dialogue.splitlines() if line.startswith(f"{user.name()}: "))]
    return not any(language.pattern("mac.says-amount").search(line) for line in said)


def _wants_change(tool: str, text: str) -> bool:
    """Whether the person asks for such an action, or agrees to what was offered."""
    s = text.strip()
    if tool.endswith("_open") and language.pattern("mac.wants-open").search(s):
        return True
    return bool(language.pattern("mac.wants-change").search(s) or language.pattern("mac.go-ahead").match(s))


def _signature() -> str:
    name = user.signature()
    return language.note("mac.signature", name=name) if name else language.note("mac.signature-unknown")


def planner_system(mac_status: dict[str, Any]) -> str:
    """The same text for one user, so that the model reads it only once."""
    text = language.prompt("mac-planner", list=mac_status.get("reminderList") or "", signature=_signature())
    if flowly := mac_status.get("flowly"):
        names = {key: ", ".join(f"«{name}»" for name in flowly[key]) or "—" for key in ("categories", "accounts")}
        text += "\n\n" + language.prompt("mac-flowly", currency=flowly["currency"], **names)
    return text


def flowly_names(told: Any) -> dict[str, Any] | None:
    """What the app tells about Flowly: the currency and the names of the categories and the accounts."""
    if not isinstance(told, dict) or not re.fullmatch(r"[A-Z]{3}", str(told.get("currency"))):
        return None

    def names(key: str) -> list[str]:
        listed = told.get(key) if isinstance(told.get(key), list) else []
        return [short for name in listed[:80] if isinstance(name, str) and (short := " ".join(name.split())[:60])]

    return {"currency": told["currency"], "categories": names("categories"), "accounts": names("accounts")}


def _days_around(today: date, step: int) -> str:
    """The seven days after today (step 1) or before it (-1) with their dates: when the model counted them itself, a meeting
    "on Friday" got the Friday that had passed. The weekday of today stands a week away, today itself is called "today"."""
    days = (today + timedelta(days=step * n) for n in range(1, 8))
    # A line for each: in one line the model now and then took the date of the neighbour
    lines = [f"- {language.rules().weekday(day)}: {day.isoformat()}" for day in days]
    if step > 0:  # "exactly in a week" was today for the model
        lines[-1] += f" ({language.note('mac.in-a-week')})"
    return "\n".join(lines)


def _status_context_line(mac_status: dict[str, Any]) -> str:
    parts = [
        language.note("mac.status.list", list=mac_status.get("reminderList")),
        language.note("mac.status.confirm", mode=mac_status.get("confirmMode") or "smart"),
    ]
    dirs = mac_status.get("writableDirs") or []
    if dirs:
        parts.append(language.note("mac.status.folders", names=", ".join(str(d) for d in dirs[:6])))
    perms = mac_status.get("permissions") or {}
    if perms:
        parts.append(
            language.note(
                "mac.status.permissions",
                reminders=perms.get("reminders"),
                calendar=perms.get("calendar"),
                accessibility=perms.get("accessibility"),
                messages=perms.get("full_disk_access"),
            )
        )
    return "\n".join(parts)


def _build_memory_note(
    steps: list[dict[str, Any]], now: datetime, read_aloud: bool = False, asked: str = ""
) -> str:
    lines = [
        language.note("mac.result.head", now=now.strftime("%Y-%m-%d %H:%M")),
        language.note("mac.result.all-done"),
    ]
    for i, st in enumerate(steps, 1):
        tool = st["tool"]
        args_str = json.dumps(st["args"], ensure_ascii=False)
        if len(args_str) > 300:
            args_str = args_str[:300] + "…"
        res = st["result"]
        ok = res.get("ok")
        if ok:
            data_str = _facts(st, now, asked)
            cap = 14_000 if tool in ("fs_read", "mail_current", "mail_read", "safari_page", "cloud_analyze") else 3_500
            if len(data_str) > cap:
                data_str = data_str[:cap] + f"… {language.note('mac.cut')}"
            mark = language.note("done")
            lines.append(language.note("mac.result.step", number=i, tool=tool, args=args_str, mark=mark, data=data_str))
        else:
            error = res.get("error") or language.note("mac.result.unknown")
            permission = res.get("permission")
            if res.get("cancelled"):
                mark = language.note("mac.result.cancelled")
            elif permission:
                mark = language.note("mac.result.no-right", right=permission)
            else:
                mark = language.note("mac.result.error")
            lines.append(language.note("mac.result.failed", number=i, tool=tool, args=args_str, mark=mark, error=error))

    if read_aloud:
        lines.append(
            "\n" + language.note("mac.result.read-aloud")
        )
    else:
        lines.append(
            "\n" + language.note("mac.result.rules", done=language.note("done"))
        )
    return "\n\n".join(lines)


def _summarize_for_next_turn(steps: list[dict[str, Any]], prev_summary: str = "") -> str:
    chunks = []
    tools_seen = {st["tool"] for st in steps}
    # If this turn only edited/created a draft, preserve incoming email context from prev_summary
    if prev_summary and "mail_draft" in tools_seen and not ({"mail_current", "mail_read"} & tools_seen):
        for part in prev_summary.split("; "):
            if part.startswith(("mail_current(", "mail_read(")):
                chunks.append(part)
                break
    for st in steps[-4:]:
        tool = st["tool"]
        args = st["args"]
        res = st["result"]
        brief_args = {
            k: (v[:120] + "…" if isinstance(v, str) and len(v) > 120 else v)
            for k, v in args.items()
            if k != "content"
        }
        status = "ok" if res.get("ok") else f"err:{res.get('error', '')[:80]}"
        extra = ""
        if res.get("ok") and isinstance(res.get("data"), dict):
            d = res["data"]
            for key in ("path", "app", "windowTitle", "documentPath", "title", "list", "subject", "sender", "url", "opened"):
                if d.get(key):
                    extra += f" {key}={str(d[key])[:100]}"
            if tool == "mail_current" and isinstance(d.get("messages"), list) and d["messages"]:
                m0 = d["messages"][0]
                m_body = re.sub(r"\s+", " ", str(m0.get("content", ""))).strip()
                lang = language.rules().language_of(m_body)
                extra += f" subject={str(m0.get('subject', ''))[:80]} sender={str(m0.get('sender', ''))[:60]}"
                if lang:
                    extra += f" lang={lang}"
                if m_body:
                    extra += f" excerpt={m_body[:260]!r}"
            elif tool == "mail_read":
                m_body = re.sub(r"\s+", " ", str(d.get("content", ""))).strip()
                lang = language.rules().language_of(m_body)
                if lang:
                    extra += f" lang={lang}"
                if m_body:
                    extra += f" excerpt={m_body[:260]!r}"
            elif tool == "mail_draft":
                draft_body = re.sub(r"\s+", " ", str(args.get("content", ""))).strip()
                if draft_body:
                    extra += f" draft={draft_body[:450]!r}"
        chunks.append(f"{tool}({json.dumps(brief_args, ensure_ascii=False)}) -> {status}{extra}")
    return "; ".join(chunks)


_EMAIL_RE = re.compile(r"\S+@\S+")
_HTTP_URL_HOST_RE = re.compile(
    r"https?://(?:www\.)?([A-Za-z0-9.-]+\.[A-Za-z]{2,})(?:/[^\s<>\"'\)\]]*)?",
    re.IGNORECASE,
)
_BARE_URL_PATH_RE = re.compile(
    r"\b(?:www\.)?([A-Za-z0-9.-]+\.(?:ai|com|org|net|io|co|se|ru|dev|app|gg|me|xyz|info|biz|tv|uk|de|eu))(?:/[^\s,.;:!?()<>\"']+)",
    re.IGNORECASE,
)
_DASH_CODE_RE = re.compile(r"\b[A-Z]{2,}-[A-Z0-9]{4,}\b")
_ALNUM_TOKEN_RE = re.compile(r"\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{6,}\b")
_LONG_DIGITS_RE = re.compile(r"(?<![\w.,])\+?\d[\d\s()–-]{5,}\d")


def _extract_sender_public(sender: str) -> tuple[str, str]:
    s = (sender or "").strip()
    if not s:
        return "", ""
    domain = ""
    m_email = re.search(r"([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})", s)
    if m_email:
        domain = m_email.group(2).lower()
    name = re.sub(r"<[^>]*>", "", s)
    name = _EMAIL_RE.sub("", name).strip(" \"'<>(),;")
    return name[:80], domain[:80]


def _sanitize_search_snippet(text: str, max_chars: int = 360) -> str:
    s = re.sub(r"\s+", " ", (text or "")).strip()
    if not s:
        return ""
    s = language.pattern("mac.greeting").sub("", s, count=1)
    s = _EMAIL_RE.sub("", s)
    s = _HTTP_URL_HOST_RE.sub(r"\1", s)
    s = _BARE_URL_PATH_RE.sub(r"\1", s)
    s = language.pattern("mac.code").sub("", s)
    s = _DASH_CODE_RE.sub("", s)
    s = _ALNUM_TOKEN_RE.sub("", s)
    s = _LONG_DIGITS_RE.sub("", s)
    s = re.sub(r"\s+", " ", s).strip(" ,;-")
    return s[:max_chars]


def build_search_context(steps: list[dict[str, Any]], prev_search_context: str = "") -> str:
    """Extracts sanitized public entities (sender name, domain, org/site, short snippet) for web lookup."""
    tools_seen = {st.get("tool") for st in steps}
    if prev_search_context and "mail_draft" in tools_seen and not ({"mail_current", "mail_read", "safari_page"} & tools_seen):
        return prev_search_context

    parts: list[str] = []

    def public(what: str, body: str, **found: str) -> None:
        found["piece"] = _sanitize_search_snippet(body, 360)
        about = [language.note(f"mac.public.{key}", text=text) for key, text in found.items() if text]
        if about:
            parts.append(language.note(f"mac.public.{what}", about=", ".join(about)))

    for st in steps:
        tool = st.get("tool")
        res = st.get("result") or {}
        d = res.get("data")
        if not res.get("ok") or not isinstance(d, dict):
            continue
        if tool == "safari_page":
            m_host = _HTTP_URL_HOST_RE.search(str(d.get("url", "")))
            public(
                "page",
                str(d.get("selection") or d.get("text") or ""),
                domain=m_host.group(1).lower() if m_host else "",
                title=_sanitize_search_snippet(str(d.get("title", "")), 140),
            )
            continue
        if tool == "mail_current" and isinstance(d.get("messages"), list) and d["messages"]:
            what, letter = "open-letter", d["messages"][0] if isinstance(d["messages"][0], dict) else {}
        elif tool == "mail_read":
            what, letter = "letter", d
        else:
            continue
        name, domain = _extract_sender_public(str(letter.get("sender", "")))
        subject = _sanitize_search_snippet(str(letter.get("subject", "")), 140)
        public(what, str(letter.get("content", "")), sender=name, domain=domain, subject=subject)
    if parts:
        return "\n".join(parts[-2:])[:900]
    return prev_search_context

async def run_mac_tools(
    text: str,
    context: Any,
    websocket_send: Callable[[str], Awaitable[None]],
    client_uid: str,
    screen_summary: str = "",
    before: str = "",
    recent_dialogue: str = "",
    front_app: str = "",
    watching_video: bool = False,
    planner_fn: Callable[..., Awaitable[str]] | None = None,
    trace_id: str | None = None,
) -> MacRunResult:
    """Runs the multi-step Mac tools planner + executor if relevant to the user's request."""
    mac_status = getattr(context, "mac_tools_status", None) or {}
    if not mac_status.get("enabled"):
        return MacRunResult(handled=False)

    recent_summary = getattr(context, "mac_recent_summary", "") or ""
    recent_at = float(getattr(context, "mac_recent_at", 0.0) or 0.0)
    has_recent = bool(recent_summary and (time.monotonic() - recent_at) < RECENT_CONTEXT_TTL_S)
    if not has_recent:
        recent_summary = ""

    dialogue_ctx = recent_dialogue or before
    has_ra = has_active_read_aloud(context)
    zone = user.time_zone()
    now = datetime.now(zone).astimezone(zone)

    # Fast path: continue reading next chunk of an already fetched text (0 ms)
    if has_ra and is_continue_read_request(text):
        state = getattr(context, "read_aloud")
        debug_trace.emit(
            "mac_tools",
            "read_aloud_continue",
            client_uid=client_uid,
            trace_id=trace_id,
            msg=f"Reading on from {state.offset}/{len(state.text)}",
            data={"offset": state.offset, "totalChars": len(state.text)},
            live={"title": state.title},
        )
        return _build_read_aloud_result(context, state, [], now)

    just_asked = has_just_asked(context)
    context.mac_asked_at = None
    flowly = bool(mac_status.get("flowly"))
    if not might_need_mac_tools(
        text,
        just_asked=just_asked,
        flowly=flowly,
        recent_calendar=has_recent and "calendar_" in recent_summary,
        has_recent_context=has_recent,
        recent_dialogue=dialogue_ctx,
        front_app=front_app,
        watching_video=watching_video,
        has_read_aloud=has_ra,
    ):
        return MacRunResult(handled=False)

    want_read_aloud = is_read_aloud_request(text, dialogue_ctx)
    want_verbatim = is_verbatim_read_request(text, dialogue_ctx)
    post_chat = planner_fn or memory._post_chat
    allow_cloud = bool(language.pattern("mac.ask-the-cloud").search(text))

    # The part that never changes goes first: the model keeps what it has already
    # read only up to the first difference. With the time on top it read all
    # 2900 tokens again on every step (1.3 s instead of 0.5 s)
    system = planner_system(mac_status) + "\n\n" + language.note(
        "mac.now",
        status=_status_context_line(mac_status),
        app=front_app or language.note("mac.no-app"),
        cloud=language.note("mac.cloud-asked" if allow_cloud else "mac.cloud-not-asked"),
        now=f"{now:%Y-%m-%d %H:%M}",
        weekday=language.rules().weekday(now),
        coming=_days_around(now.date(), 1),
        past=_days_around(now.date(), -1),
    )
    if days := language.rules().asked_period(text, now.date()):
        system += language.note("mac.asked-past", days=" — ".join(dict.fromkeys(day.isoformat() for day in days)))
    if times := language.rules().spoken_times(text):
        system += language.note("mac.spoken-times", times="; ".join(f"«{said}» — {time}" for said, time in times))

    user_parts = []
    if dialogue_ctx:
        user_parts.append(language.note("mac.dialogue", dialogue=dialogue_ctx))
    if recent_summary:
        user_parts.append(language.note("mac.recent", actions=recent_summary))
    if screen_summary:
        user_parts.append(language.note("mac.screen", screen=screen_summary[:2000]))
    user_parts.append(language.note("mac.phrase", text=text))

    messages: list[dict[str, str]] = [
        {"role": "system", "content": system},
        {"role": "user", "content": "\n\n".join(user_parts)},
    ]

    steps: list[dict[str, Any]] = []
    mutated = False
    started_visual = False
    stopped = ""  # what she has to ask or to admit instead of an action
    t_plan_all0 = time.perf_counter()
    stop_reason = "max_steps"
    debug_trace.emit(
        "mac_tools",
        "planner_start",
        client_uid=client_uid,
        trace_id=trace_id,
        msg=f"The planner starts: «{text[:100]}»",
        data={"frontApp": front_app, "hasRecent": has_recent, "allowCloud": allow_cloud},
    )

    try:
        for step_idx in range(MAX_STEPS):
            t_step0 = time.perf_counter()
            raw = ""
            try:
                raw = await asyncio.wait_for(
                    post_chat(
                        messages=messages,
                        num_predict=650,
                        temperature=0.0,
                        format=step_schema(flowly),
                    ),
                    25.0,
                )
                decision = json.loads(raw)
            except asyncio.CancelledError:
                stop_reason = "cancelled"
                raise
            except Exception as e:
                step_ms = round((time.perf_counter() - t_step0) * 1000)
                stop_reason = f"planner_error:{type(e).__name__}"
                logger.warning(f"Mac tools planner error at step {step_idx}: {e}")
                debug_trace.emit(
                    "mac_tools",
                    "planner_error",
                    client_uid=client_uid,
                    trace_id=trace_id,
                    level="error",
                    ms=step_ms,
                    msg=f"Step {step_idx + 1}: {e}",
                    data={"step": step_idx + 1, "rawChars": len(raw), "rawEnd": raw[-12:]},
                )
                break

            step_ms = round((time.perf_counter() - t_step0) * 1000)
            action = str(decision.get("action") or "none")
            args = decision.get("args") if isinstance(decision.get("args"), dict) else {}
            debug_trace.emit(
                "mac_tools",
                "planner_step",
                client_uid=client_uid,
                trace_id=trace_id,
                ms=step_ms,
                msg=f"Step {step_idx + 1}: {action}",
                data={"step": step_idx + 1, "action": action, "args": _loggable_args(args)},
            )

            if action == "none":
                if steps:
                    stop_reason = "done"
                    break
                stop_reason = "none"
                return MacRunResult(handled=False)
            if action == "done":
                stop_reason = "done"
                break
            if action in STOPS:
                stop_reason = action
                about, note = STOPS[action]
                stopped = language.note(note, **{about: str(args.get(about) or text)[:300]})
                break
            if action not in CATEGORIES or (action in FLOWLY_TOOLS and not flowly):
                stop_reason = f"unknown_action:{action}"
                logger.warning(f"Mac tools planner chose unknown action: {action}")
                debug_trace.emit(
                    "mac_tools",
                    "unknown_action",
                    client_uid=client_uid,
                    trace_id=trace_id,
                    level="warn",
                    msg=f"Unknown tool: {action}",
                    data={"step": step_idx + 1, "action": action},
                )
                break
            if action == "cloud_analyze" and not allow_cloud:
                messages.append({"role": "assistant", "content": json.dumps(decision, ensure_ascii=False)})
                messages.append(
                    {
                        "role": "user",
                        "content": language.note("mac.cloud-forbidden"),
                    }
                )
                continue

            # The wish came out of the letter or the page she has just read, not from the person. The app asks before it too
            if (
                action in MUTATING_TOOLS
                and action != "mail_draft"  # only opens in front of the person
                and any(st["tool"] in PRIVATE_TEXT_TOOLS for st in steps)
                and not _wants_change(action, text)
            ):
                stop_reason = "foreign_wish"
                stopped = language.note("mac.not-asked")
                logger.warning(f"Mac tools: {action} after a foreign text was not asked for by the person")
                break

            # After a letter or a list the time may come from there
            if action == "calendar_add" and not steps and not screen_summary and _time_is_made_up(args, text, dialogue_ctx):
                stop_reason = "ask"
                stopped = language.note("mac.ask-first", question=language.note("mac.what-time", title=str(args.get("title") or text)[:120]))
                break

            if action == "expense_add":
                if not steps and not screen_summary and _amount_is_made_up(text, dialogue_ctx):
                    stop_reason = "ask"
                    stopped = language.note("mac.ask-first", question=language.note("mac.what-amount", title=str(args.get("merchant") or text)[:120]))
                    break
                if any(st["tool"] == action and st["args"] == args and st["result"].get("ok") for st in steps):
                    stop_reason = "done"  # the model repeats itself: the money was spent once
                    break

            if want_read_aloud and action in READ_ALOUD_TOOLS:
                try:
                    cur_max = int(args.get("maxChars") or 0)
                except (TypeError, ValueError):
                    cur_max = 0
                if cur_max < 30_000:
                    args = {**args, "maxChars": 30_000}

            started_visual = True
            if not getattr(context, "unrestricted", False):
                logger.bind(private=True).info(
                    f"Mac tool step {step_idx + 1}: {action} args={json.dumps(_loggable_args(args), ensure_ascii=False)[:240]}"
                )
            try:
                res = await _call_mac_tool(
                    websocket_send,
                    client_uid,
                    action,
                    args,
                    trace_id=trace_id,
                    asks_always=mac_status.get("confirmMode") == "strict",
                )
            except asyncio.CancelledError:
                stop_reason = "cancelled"
                raise
            if not getattr(context, "unrestricted", False):
                logger.bind(private=True).info(
                    f"Mac tool step {step_idx + 1} result: ok={res.get('ok')} err={res.get('error', '')[:160]}"
                )
            steps.append({"tool": action, "args": args, "result": res})
            if res.get("ok") and action in MUTATING_TOOLS:
                mutated = True

            messages.append({"role": "assistant", "content": json.dumps(decision, ensure_ascii=False)})
            compact_out = _compact_result(action, res, now)
            if action in UNTRUSTED_CONTENT_TOOLS:
                result_block = _wrap_untrusted(action, compact_out)
            else:
                result_block = compact_out
            messages.append(
                {
                    "role": "user",
                    "content": language.note("mac.step-result", tool=action, result=result_block),
                }
            )

            # Stop immediately on permission denial or user cancellation
            if not res.get("ok") and (res.get("cancelled") or res.get("permission")):
                stop_reason = "cancelled" if res.get("cancelled") else f"permission:{res.get('permission')}"
                break
    finally:
        debug_trace.emit(
            "mac_tools",
            "planner_done",
            client_uid=client_uid,
            trace_id=trace_id,
            ms=round((time.perf_counter() - t_plan_all0) * 1000),
            msg=f"Done ({stop_reason}), steps: {len(steps)}, mutated={mutated}",
            data={"stopReason": stop_reason, "steps": len(steps), "mutated": mutated, "tools": [s["tool"] for s in steps]},
        )
        if started_visual:
            try:
                await websocket_send(
                    json.dumps({"type": "mac-action-done", "mutated": mutated})
                )
            except Exception:
                pass

    if stop_reason in ("ask", "foreign_wish"):  # a bare "yes" may be the answer
        context.mac_asked_at = time.monotonic()
    if not steps:
        return MacRunResult(handled=bool(stopped), note=stopped)

    if not stopped and not mutated and any(st["tool"] in PRIVATE_TEXT_TOOLS and st["result"].get("ok") for st in steps):
        stopped = language.note("mac.only-read")
    # Not word for word if she also has to say that something was not done
    if want_verbatim and stop_reason not in ("ask", "cannot", "foreign_wish"):
        extracted = _extract_readable_text(steps)
        if extracted:
            src_tool, title, raw_text = extracted
            if language.rules().is_own_text(raw_text):
                cleaned = _clean_text_for_speech(raw_text)
                if cleaned:
                    state = ReadAloudState(
                        source=src_tool,
                        title=title,
                        text=cleaned,
                        offset=0,
                        updated_at=time.monotonic(),
                    )
                    res_ra = _build_read_aloud_result(context, state, steps, now)
                    if res_ra.direct_reply:
                        debug_trace.emit(
                            "mac_tools",
                            "read_aloud",
                            client_uid=client_uid,
                            trace_id=trace_id,
                            msg=f"Read aloud directly ({len(res_ra.direct_reply)} of {len(cleaned)} characters)",
                            live={"title": title},
                            data={
                                "tool": src_tool,
                                "chunkChars": len(res_ra.direct_reply),
                                "totalChars": len(cleaned),
                                "hasMore": state.offset < len(cleaned),
                            },
                        )
                        return res_ra

    prev_search_ctx = (getattr(context, "mac_search_context", "") or "") if has_recent else ""
    search_ctx = build_search_context(steps, prev_search_context=prev_search_ctx)
    summary = _summarize_for_next_turn(steps, prev_summary=recent_summary)
    context.mac_recent_summary = summary
    context.mac_recent_facts = "\n\n".join(
        _facts(st, now) for st in steps if st["tool"] in LIST_TOOLS and st["result"].get("ok")
    )
    context.mac_search_context = search_ctx
    context.mac_recent_at = time.monotonic()

    return MacRunResult(
        handled=True,
        mutated=mutated,
        note="\n\n".join(filter(None, [_build_memory_note(steps, now, read_aloud=want_read_aloud, asked=text), stopped])),
        context_summary=summary,
        search_context=search_ctx,
        steps=steps,
    )
