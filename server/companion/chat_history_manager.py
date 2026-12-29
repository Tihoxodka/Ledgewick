"""All talks and facts of one character live in memory/<conf_uid>.db (SQLite).

Forgotten rows stay for FORGET_DAYS so they can be restored, but nothing
except the memory page reads them.
"""

import os
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime
from pathlib import Path
from typing import Iterator, Literal, List, TypedDict, Optional
from loguru import logger

from . import language

MEMORY_DIR = Path("memory")

# role: human, ai, system, or event (a tease: told to her in words, but the user did not say it)
SCHEMA = """
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL,
    at TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    name TEXT,
    extracted INTEGER NOT NULL DEFAULT 0,
    forgotten TEXT,
    embedding BLOB
);
CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat, id);
CREATE INDEX IF NOT EXISTS messages_unextracted ON messages (id) WHERE extracted = 0;
CREATE INDEX IF NOT EXISTS messages_forgotten ON messages (forgotten) WHERE forgotten IS NOT NULL;
CREATE TABLE IF NOT EXISTS facts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    text TEXT NOT NULL,
    forgotten TEXT,
    embedding BLOB,
    kind TEXT,    -- about: always in the prompt, plan: until it is over, small: found by search; NULL: not sorted yet
    until TEXT,   -- the day of a plan
    done TEXT,    -- when he said the plan is done or cancelled
    raised TEXT   -- when she was last told to ask about the plan
);
CREATE INDEX IF NOT EXISTS facts_forgotten ON facts (forgotten) WHERE forgotten IS NOT NULL;
-- What each talk was about. An empty text: there was nothing worth keeping
CREATE TABLE IF NOT EXISTS diary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat TEXT NOT NULL,
    at TEXT NOT NULL,
    first_id INTEGER NOT NULL,  -- the messages it covers
    last_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    forgotten TEXT,
    embedding BLOB
);
CREATE INDEX IF NOT EXISTS diary_chat ON diary (chat, first_id);
-- Her own conclusions about him. Not facts until he confirms them
CREATE TABLE IF NOT EXISTS guesses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    text TEXT NOT NULL,
    offer TEXT NOT NULL,    -- what she can suggest or ask because of it
    sources TEXT NOT NULL,  -- JSON: ["facts:1", "diary:3"]
    state TEXT NOT NULL DEFAULT 'open',  -- open, confirmed, denied
    raised TEXT
);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS asked (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    question TEXT NOT NULL,
    message_id INTEGER
);
"""
# Added to facts after the first version
FACT_COLUMNS = ("kind", "until", "done", "raised")
_INITIALIZED_DBS: set[Path] = set()


class HistoryMessage(TypedDict):
    role: Literal["human", "ai", "system", "event"]
    timestamp: str
    content: str
    name: Optional[str]


def _is_safe_filename(filename: str) -> bool:
    """Validate filename for safety and allowed characters"""
    if not filename or len(filename) > 255:
        return False

    # Allow alphanumeric, hyphen, underscore, and common unicode characters
    # Block any filesystem special characters, control characters, and path separators
    pattern = re.compile(r"^[\w\-_ -~ -￿]+$")
    return bool(pattern.match(filename))


def _sanitize_path_component(component: str) -> str:
    """Sanitize and validate a path component"""
    # Remove any path components, get just the basename
    sanitized = os.path.basename(component.strip())

    if not _is_safe_filename(sanitized):
        raise ValueError(f"Invalid characters in path component: {component}")

    return sanitized


@contextmanager
def open_db(conf_uid: str) -> Iterator[sqlite3.Connection]:
    """Open the character's database; commits on success, rolls back on error."""
    path = MEMORY_DIR / f"{_sanitize_path_component(conf_uid)}.db"
    MEMORY_DIR.mkdir(exist_ok=True)
    resolved = path.resolve()
    need_init = resolved not in _INITIALIZED_DBS or not resolved.exists()
    db = sqlite3.connect(path, timeout=10)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA secure_delete = ON")  # overwrite what was deleted
        db.execute("PRAGMA synchronous = NORMAL")
        if need_init:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript(SCHEMA)
            present = {row["name"] for row in db.execute("PRAGMA table_info(facts)")}
            for column in FACT_COLUMNS:
                if column not in present:
                    db.execute(f"ALTER TABLE facts ADD COLUMN {column} TEXT")
            _INITIALIZED_DBS.add(resolved)
        with db:
            yield db
    finally:
        db.close()


def create_new_history(conf_uid: str) -> str:
    """Return the uid for a new chat; it appears in the database with its first message"""
    if not conf_uid:
        logger.warning("No conf_uid provided")
        return ""
    return f"{datetime.now().strftime('%Y-%m-%d_%H-%M-%S')}_{uuid.uuid4().hex}"


def store_message(
    conf_uid: str,
    history_uid: str,
    role: Literal["human", "ai", "system", "event"],
    content: str,
    name: str | None = None,
) -> int | None:
    """Store a message and return its id"""
    if not conf_uid or not history_uid:
        logger.warning("Missing conf_uid or history_uid")
        return None
    if not content.strip():
        return None

    with open_db(conf_uid) as db:
        return db.execute(
            "INSERT INTO messages (chat, at, role, content, name) VALUES (?, ?, ?, ?, ?)",
            (
                history_uid,
                datetime.now().isoformat(timespec="seconds"),
                role,
                content,
                name,
            ),
        ).lastrowid


def _is_event(row: sqlite3.Row) -> bool:
    """Old memories keep events as his words."""
    old = language.current().events.get("old-rows")
    return row["role"] == "event" or bool(
        old and row["role"] == "human" and re.fullmatch(old, row["content"].strip(), re.DOTALL)
    )


def _to_message(row: sqlite3.Row) -> HistoryMessage:
    message = {
        "role": "event" if _is_event(row) else row["role"],
        "timestamp": row["at"],
        "content": row["content"],
        "name": row["name"],
    }
    return {k: v for k, v in message.items() if v is not None}


def get_history(conf_uid: str, history_uid: str) -> List[HistoryMessage]:
    """Read chat history for the given conf_uid and history_uid"""
    if not conf_uid or not history_uid:
        logger.warning("Missing conf_uid or history_uid")
        return []
    with open_db(conf_uid) as db:
        rows = db.execute(
            "SELECT * FROM messages WHERE chat = ? AND forgotten IS NULL ORDER BY id",
            (history_uid,),
        ).fetchall()
    return [_to_message(row) for row in rows]


def drop_guesses(db: sqlite3.Connection, source: str) -> None:
    """A conclusion does not outlive what it was drawn from. source: "facts:1" or "diary:3" """
    db.execute(
        """DELETE FROM guesses WHERE state = 'open'
           AND EXISTS (SELECT 1 FROM json_each(guesses.sources) WHERE value = ?)""",
        (source,),
    )
