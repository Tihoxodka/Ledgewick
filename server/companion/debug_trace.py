"""Structured JSONL debug tracing for the server.

Active ONLY while at least one connected client enables debugMode via WS
({"type": "debug-mode", "enabled": true}). When disabled, zero private
events are written to disk so production privacy stays intact.
"""

from __future__ import annotations

import asyncio
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable

LOG_DIR = Path("logs")
RETENTION_DAYS = 7
MAX_STR_LEN = 1200

_SECRET_RE = re.compile(
    r"(sk-ant-oat[\w-]{10,}|sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})"
)
_DATA_URI_RE = re.compile(r"^data:([^;]+);base64,(.+)$", re.DOTALL)
_B64_CHARS_RE = re.compile(r"^[A-Za-z0-9+/=\r\n]+$")

SendFn = Callable[[str], Awaitable[None]]

_client_enabled: dict[str, bool] = {}
_client_muted: dict[str, bool] = {}
_client_senders: dict[str, SendFn] = {}
_last_prune_day: str = ""


def new_trace_id(prefix: str = "t") -> str:
    return f"{prefix}-{secrets.token_hex(4)}"


def set_client_debug(
    client_uid: str, enabled: bool, send_fn: SendFn | None = None
) -> None:
    _client_enabled[client_uid] = bool(enabled)
    if send_fn is not None:
        _client_senders[client_uid] = send_fn
    elif not enabled:
        _client_senders.pop(client_uid, None)


def set_client_muted(client_uid: str, muted: bool) -> None:
    if muted:
        _client_muted[client_uid] = True
    else:
        _client_muted.pop(client_uid, None)


def remove_client_debug(client_uid: str) -> None:
    _client_enabled.pop(client_uid, None)
    _client_muted.pop(client_uid, None)
    _client_senders.pop(client_uid, None)


def is_debug_enabled(client_uid: str | None = None) -> bool:
    if client_uid is not None:
        if _client_muted.get(client_uid, False):
            return False
        return bool(_client_enabled.get(client_uid, False))
    return any(
        enabled and not _client_muted.get(uid, False)
        for uid, enabled in _client_enabled.items()
    )


def _sanitize_str(s: str, max_len: int = MAX_STR_LEN) -> str:
    m = _DATA_URI_RE.match(s)
    if m:
        return f"<data:{m.group(1)};base64 {len(m.group(2))} chars>"
    if len(s) > 300 and _B64_CHARS_RE.match(s[:256]):
        return f"<base64 {len(s)} chars>"
    cleaned = _SECRET_RE.sub("<REDACTED>", s).replace("\u2028", "\n").replace("\u2029", "\n")
    if len(cleaned) > max_len:
        extra = len(cleaned) - max_len
        return f"{cleaned[:max_len]}… (+{extra} chars)"
    return cleaned


def sanitize(value: Any, *, max_str: int = MAX_STR_LEN, depth: int = 0) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return _sanitize_str(value, max_str)
    if isinstance(value, (bytes, bytearray)):
        return f"<bytes {len(value)}>"
    if depth >= 5:
        return _sanitize_str(str(value), 200)
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for i, (k, v) in enumerate(value.items()):
            if i >= 30:
                out["__truncated__"] = f"+{len(value) - 30} keys"
                break
            key = str(k)
            if key in ("pcm16", "audio", "jpeg") and isinstance(v, str) and len(v) > 64:
                out[key] = f"<base64 {len(v)} chars>"
            elif key in ("token", "password", "api_key", "authorization"):
                out[key] = "<REDACTED>"
            else:
                out[key] = sanitize(v, max_str=max_str, depth=depth + 1)
        return out
    if isinstance(value, (list, tuple, set)):
        seq = list(value)
        out_list = [sanitize(item, max_str=max_str, depth=depth + 1) for item in seq[:25]]
        if len(seq) > 25:
            out_list.append(f"<+{len(seq) - 25} items>")
        return out_list
    return _sanitize_str(str(value), max_str)


def _prune_old_logs(today_str: str) -> None:
    global _last_prune_day
    if _last_prune_day == today_str:
        return
    _last_prune_day = today_str
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(days=RETENTION_DAYS)
        for path in LOG_DIR.glob("trace-*.jsonl"):
            try:
                day_str = path.stem.removeprefix("trace-")
                day = datetime.strptime(day_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)
                if day < cutoff:
                    path.unlink(missing_ok=True)
            except Exception:
                pass
    except Exception:
        pass


def _write_line(payload: dict[str, Any]) -> None:
    try:
        now = datetime.now(timezone.utc)
        day_str = now.strftime("%Y-%m-%d")
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        _prune_old_logs(day_str)
        path = LOG_DIR / f"trace-{day_str}.jsonl"
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass


async def _send_safe(send_fn: SendFn, payload: dict[str, Any]) -> None:
    try:
        await send_fn(json.dumps({"type": "debug-event", "event": payload}, ensure_ascii=False))
    except Exception:
        pass


def emit(
    cat: str,
    event: str,
    *,
    client_uid: str | None = None,
    trace_id: str | None = None,
    level: str = "info",
    ms: int | float | None = None,
    msg: str | None = None,
    data: Any = None,
    live: dict[str, Any] | None = None,
    send_fn: SendFn | None = None,
) -> dict[str, Any] | None:
    """Record a structured debug event and stream it to the client if debugMode is on.

    live: contents of letters, pages and files. The app shows them in its Live
    Inspector, they are never written to the disk on either side.
    """
    if not is_debug_enabled(client_uid):
        return None

    now = datetime.now(timezone.utc)
    payload: dict[str, Any] = {
        "ts": now.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
        "side": "server",
        "cat": cat,
        "event": event,
        "level": level,
    }
    if trace_id:
        payload["traceId"] = str(trace_id)
    if ms is not None:
        payload["ms"] = round(float(ms), 1)
    if msg:
        payload["msg"] = _sanitize_str(str(msg), 500)
    if data is not None:
        payload["data"] = sanitize(data)

    _write_line(payload)
    shown = {**payload, "live": sanitize(live)} if live else payload

    target_send = send_fn or (
        _client_senders.get(client_uid) if client_uid is not None else None
    )
    if target_send is not None:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(_send_safe(target_send, shown))
        except RuntimeError:
            pass
    elif client_uid is None:
        try:
            loop = asyncio.get_running_loop()
            for uid, enabled in list(_client_enabled.items()):
                if enabled and uid in _client_senders:
                    loop.create_task(_send_safe(_client_senders[uid], shown))
        except RuntimeError:
            pass

    return payload
