"""Long-term memory: facts about the user, a diary of the talks, conclusions, search.

All of it lives in memory/<conf_uid>.db, see chat_history_manager.
- facts are what he said himself. "about" facts and current plans are part of the
  system prompt, small ones and past plans are found by search;
- the diary tells in a few words what each talk was about and what was left open;
- once a day she compares facts and diary and draws conclusions. They are kept
  apart as guesses until he confirms them: a guess must never pass for his words.
Pieces of old talks that resemble the user's phrase are added to that one request.
Everything slow runs between turns and stops as soon as the user speaks.
"""

import asyncio
import json
import re
import sqlite3
import textwrap
from datetime import date, datetime, timedelta

import httpx
import numpy as np
from loguru import logger

from . import language, user
from .chat_history_manager import drop_guesses, open_db
from .pictures.studio import studio

EMBED_MODEL = "qwen3-embedding:0.6b"
EMBED_TIMEOUT = 1.0  # seconds; a late memory is worse than none
# The processor reads about 700 characters a second
QUERY_CHARS = 150  # the end of the phrase, usually the question itself
STORED_CHARS = 300  # the beginning, it tells the topic
ABOUT, PLAN, SMALL = KINDS = ("about", "plan", "small")
FACTS_IN_PROMPT = 80  # about him, the newest ones; the others are found by search
PLAN_DAYS = 14  # a plan without a date is remembered on her own this long
PLAN_PASSED = 2  # days after a plan when she may still ask how it went
DIARY_DAYS, DIARY_CHARS = 7, 2500  # what of the diary is always in the prompt
GUESSES_IN_PROMPT = 5
GUESS_DAYS = 21  # a conclusion that never came up is dropped
FOUND_NOW, FOUND_BEFORE = 6, 1  # pieces for this phrase and for the previous one
IDLE_BEFORE_WORK = 2  # seconds of silence
# Ollama can step back about 512 tokens in what it has read. A longer addition
# (notes and the phrase) makes it read the whole talk again next time: 2 s per 6000 tokens.
LONG_ADDITION = 1500  # characters
IDLE_BEFORE_EXTRACT = 60
PURGE_INTERVAL = 3600  # seconds between periodic DB purges
MESSAGES_PER_REQUEST = 80
FACTS_PER_REQUEST = 40  # to sort
TALK_OVER = 30 * 60  # seconds without a word: the talk goes to the diary
IDLE_BEFORE_REVIEW = 10 * 60
CHORES_INTERVAL = 20
RAISE_INTERVAL = timedelta(hours=3)  # between questions about his plans
FORGET_DAYS = 7
# A shared rare word adds about 0.1 to the similarity. Among 1000 phrases the right
# one was in the first six for 16 questions of 20, by meaning alone for 13.
WORD_WEIGHT = 0.02


def _ids(name):
    return {name: {"type": "array", "items": {"type": "integer"}}}


def _object(**properties) -> dict:
    return {"type": "object", "properties": properties, "required": list(properties)}


def _list(**properties) -> dict:
    return {"type": "array", "items": _object(**properties)}


STRING, NUMBER = {"type": "string"}, {"type": "integer"}
KIND = {"type": "string", "enum": list(KINDS)}
STATE = {"type": "string", "enum": ["open", "finished", "cancelled"]}

EXTRACT_SCHEMA = _object(
    facts=_list(quote=STRING, text=STRING, kind=KIND, until=STRING, **_ids("replaces")),
    plans=_list(quote=STRING, id=NUMBER, state=STATE),
    checked=_list(quote=STRING, id=NUMBER, right={"type": "boolean"}),
)
SORT_SCHEMA = _object(records=_list(id=NUMBER, kind=KIND, until=STRING))
DIARY_SCHEMA = _object(text=STRING, unfinished=STRING)
CLOSE_SCHEMA = _object(
    plans=_list(id=NUMBER, entry=NUMBER, quote=STRING, state=STATE)
)
TIDY_SCHEMA = _object(extra=_list(id=NUMBER, instead=NUMBER))
CHECK_SCHEMA = _object(
    checked=_list(id=NUMBER, why=STRING, likely={"type": "boolean"}, concrete={"type": "boolean"})
)
GUESS_SCHEMA = _object(guesses=_list(why=STRING, text=STRING, offer=STRING, **_ids("sources")))
FORGET_SCHEMA = _object(
    topic=STRING, found=_list(id=NUMBER, quote=STRING, same={"type": "boolean"})
)


def as_date(text: str | None) -> date | None:
    try:
        return date.fromisoformat((text or "")[:10])
    except ValueError:
        return None


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _plain(text: str) -> str:
    """Letters and digits only, to compare phrases"""
    return re.sub(r"[\W_]+", " ", re.sub(r"\[\w+\]", "", text)).strip().casefold()


def clean(text: str) -> str:
    """Her reply without emotion tags"""
    return re.sub(r"\s+", " ", re.sub(r"\[\w+\]", "", text)).strip()


def _mentions(text: str, quote: str) -> bool:
    """Most words of the quote are in the text, whatever their endings"""
    words = [word[: max(4, len(word) - 2)] for word in _plain(quote).split() if len(word) >= 3]
    text = f" {_plain(text)}"
    return bool(words) and sum(f" {word}" in text for word in words) * 3 >= len(words) * 2


def _dialog(rows, his: str = "", hers: str = "") -> str:
    his, hers = his or language.note("memory.person"), hers or language.note("memory.companion")
    return "\n".join(
        f"{his if row['role'] == 'human' else hers}: {textwrap.shorten(clean(row['content']), 600, placeholder='…')}"
        for row in rows
    )


def _fact(row: sqlite3.Row) -> str:
    """A fact with its day, and whether it is already over"""
    over = ""
    if row["done"]:
        over = " " + language.note("memory.done", day=row["done"])
    elif row["until"] and row["until"] < date.today().isoformat():
        over = " " + language.note("memory.passed", day=row["until"])
    return f"({row['at'][:10]}) {row['text']}{over}"


def _numbered(rows) -> str:
    return "\n".join(f"{i}. ({row['at'][:10]}) {row['text']}" for i, row in enumerate(rows, 1))


ONBOARDING_FACTS_MIN = 5


def active_facts_count(conf_uid: str) -> int:
    """How many non-forgotten facts are currently stored for this character."""
    if not conf_uid:
        return 0
    with open_db(conf_uid) as db:
        row = db.execute(
            "SELECT count(*) AS n FROM facts WHERE forgotten IS NULL"
        ).fetchone()
    return int(row["n"]) if row else 0


def _in_prompt(db: sqlite3.Connection, today: date) -> dict[str, list[sqlite3.Row]]:
    """What is always before her eyes; everything else is found by search."""
    recent = (today - timedelta(days=PLAN_DAYS)).isoformat()
    passed = (today - timedelta(days=PLAN_PASSED)).isoformat()
    about = db.execute(
        """SELECT * FROM facts WHERE forgotten IS NULL AND (kind IS NULL OR kind = ?)
           ORDER BY id DESC LIMIT ?""",
        (ABOUT, FACTS_IN_PROMPT),
    ).fetchall()
    plans = db.execute(
        """SELECT * FROM facts WHERE forgotten IS NULL AND done IS NULL AND kind = ?
           AND CASE WHEN until IS NULL THEN substr(at, 1, 10) >= ? ELSE until >= ? END
           ORDER BY until IS NULL, until, id""",
        (PLAN, recent, passed),
    ).fetchall()
    diary, size = [], 0
    for row in db.execute(
        """SELECT * FROM diary WHERE forgotten IS NULL AND text != '' AND substr(at, 1, 10) >= ?
           ORDER BY at DESC""",
        ((today - timedelta(days=DIARY_DAYS)).isoformat(),),
    ):
        size += len(row["text"])
        if diary and size > DIARY_CHARS:
            break
        diary.insert(0, row)
    guesses = db.execute(
        "SELECT * FROM guesses WHERE state = 'open' ORDER BY id DESC LIMIT ?",
        (GUESSES_IN_PROMPT,),
    ).fetchall()
    return {"about": about[::-1], "plans": plans, "diary": diary, "guesses": guesses}


def _plan_line(row: sqlite3.Row, today: date) -> str:
    until = as_date(row["until"])
    if until is None:
        return language.note("memory.plan-without-day", day=row["at"][:10], text=row["text"])
    return f"- ({language.rules().distance(until, today)}, {until}) {row['text']}"


def load_memory(conf_uid: str, today: date | None = None) -> str:
    """Return the block to append to the persona prompt."""
    today = today or date.today()
    with open_db(conf_uid) as db:
        shown = _in_prompt(db, today)
    blocks = []
    if any(shown.values()):
        blocks.append("\n\n" + language.note("memory.today", day=language.rules().named(today)))
    if shown["about"]:
        blocks.append(
            "\n\n" + language.note("memory.about") + "\n"
            + "\n".join(f"- ({row['at'][:10]}) {row['text']}" for row in shown["about"])
        )
    if shown["plans"]:
        blocks.append(
            "\n\n" + language.note("memory.plans") + "\n"
            + "\n".join(_plan_line(row, today) for row in shown["plans"])
        )
    if shown["diary"]:
        blocks.append(
            "\n\n" + language.note("memory.diary") + "\n"
            + "\n".join(f"- ({row['at'][:16].replace('T', ' ')}) {row['text']}" for row in shown["diary"])
        )
    if shown["guesses"]:
        blocks.append(
            "\n\n" + language.note("memory.guesses") + "\n"
            + "\n".join(language.note("memory.guess", text=row["text"], offer=row["offer"]) for row in shown["guesses"])
        )
    if len(shown["about"]) + len(shown["plans"]) < ONBOARDING_FACTS_MIN:
        blocks.append(
            "\n\n" + language.note("memory.getting-to-know")
        )
    return "".join(blocks) + "\n\n" + language.note("memory.pieces") + "\n\n"


def set_forgotten(
    conf_uid: str,
    facts=(),
    messages=(),
    diary=(),
    forget: bool = True,
) -> None:
    """Hide rows from her memory, or bring them back. Replies go with the phrase."""
    at = _now() if forget else None
    with open_db(conf_uid) as db:
        for id in facts:
            db.execute("UPDATE facts SET forgotten = ? WHERE id = ?", (at, id))
            drop_guesses(db, f"facts:{id}")
        for id in diary:
            db.execute("UPDATE diary SET forgotten = ? WHERE id = ?", (at, id))
            drop_guesses(db, f"diary:{id}")
        for id in messages:
            db.execute("UPDATE messages SET forgotten = ? WHERE id = ?", (at, id))
            # The diary may retell the phrase: that entry is written anew without it
            for row in db.execute(
                """SELECT diary.id FROM diary JOIN messages ON messages.chat = diary.chat
                   AND messages.id BETWEEN first_id AND last_id
                   WHERE messages.id = ? AND diary.forgotten IS NULL""",
                (id,),
            ).fetchall():
                db.execute("DELETE FROM diary WHERE id = ?", (row["id"],))
                drop_guesses(db, f"diary:{row['id']}")
            if forget:  # what search was asked about it, at once and for good
                db.execute("DELETE FROM asked WHERE message_id = ?", (id,))
            reply = reply_to(db, id)
            if reply:
                db.execute(
                    "UPDATE messages SET forgotten = ? WHERE id = ?",
                    (at, reply["id"]),
                )


def erase_diary(db: sqlite3.Connection, where: str, *args) -> None:
    """Delete the words of forgotten entries. The row stays, or the entry would be written again."""
    db.execute(
        f"UPDATE diary SET text = '', embedding = NULL, forgotten = NULL WHERE forgotten IS NOT NULL AND {where}",
        args,
    )


def settle_guess(conf_uid: str, id: int, right: bool) -> None:
    """He confirmed her conclusion: now it is a fact. Or denied: she will not repeat it."""
    with open_db(conf_uid) as db:
        row = db.execute(
            "SELECT text FROM guesses WHERE id = ? AND state = 'open'", (id,)
        ).fetchone()
        if not row:
            return
        db.execute(
            "UPDATE guesses SET state = ? WHERE id = ?",
            ("confirmed" if right else "denied", id),
        )
        known = db.execute("SELECT text FROM facts WHERE forgotten IS NULL").fetchall()
        if right and _plain(row["text"]) not in {_plain(fact["text"]) for fact in known}:
            db.execute(
                "INSERT INTO facts (at, text, kind) VALUES (?, ?, ?)",
                (date.today().isoformat(), row["text"], ABOUT),
            )


def purge(conf_uid: str) -> None:
    """Delete for good what was forgotten long ago and truncate WAL so secure_delete takes effect."""
    limit = (datetime.now() - timedelta(days=FORGET_DAYS)).isoformat(timespec="seconds")
    with open_db(conf_uid) as db:
        for table in ("facts", "messages"):
            db.execute(f"DELETE FROM {table} WHERE forgotten < ?", (limit,))
        db.execute("DELETE FROM asked WHERE at < ?", (limit,))
        erase_diary(db, "forgotten < ?", limit)
        old = (datetime.now() - timedelta(days=GUESS_DAYS)).isoformat(timespec="seconds")
        db.execute("DELETE FROM guesses WHERE state = 'open' AND at < ?", (old,))
    with open_db(conf_uid) as db:
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")


def reply_to(db: sqlite3.Connection, message_id: int) -> sqlite3.Row | None:
    """Her answer to this message of the user"""
    return db.execute(
        """SELECT next.* FROM messages AS next, messages AS this
            WHERE this.id = ? AND this.role = 'human' AND next.role = 'ai'
            AND next.id = (SELECT min(id) FROM messages WHERE chat = this.chat AND id > this.id)""",
        (message_id,),
    ).fetchone()


def _until(kind: str | None, text: str | None) -> str | None:
    day = as_date(text) if kind == PLAN else None
    return day.isoformat() if day else None


def save_facts(conf_uid: str, date: str, answer: dict, said: str) -> int:
    """Store what he really said: facts, finished plans, answers to guesses. Returns how many."""
    said, saved = f" {_plain(said)} ", 0

    def really_said(item: dict) -> bool:
        quote = _plain(item["quote"])
        return bool(quote) and f" {quote} " in said

    with open_db(conf_uid) as db:
        known = {
            row["id"]: _plain(row["text"])
            for row in db.execute("SELECT id, text FROM facts WHERE forgotten IS NULL")
        }
        for item in answer.get("plans", ()):
            if item["state"] != "open" and really_said(item) and item["id"] in known:
                saved += db.execute(
                    "UPDATE facts SET done = ? WHERE id = ? AND kind = ? AND done IS NULL",
                    (date, item["id"], PLAN),
                ).rowcount
        for fact in answer["facts"]:
            text = fact["text"].strip()
            if not really_said(fact) or not text or _plain(text) in known.values():
                continue
            for old in set(fact["replaces"]) & known.keys():
                # Restorable for a week, in case the model got it wrong
                db.execute("UPDATE facts SET forgotten = ? WHERE id = ?", (_now(), old))
                drop_guesses(db, f"facts:{old}")
                del known[old]
            kind = fact.get("kind") if fact.get("kind") in KINDS else None
            id = db.execute(
                "INSERT INTO facts (at, text, kind, until) VALUES (?, ?, ?, ?)",
                (date, text, kind, _until(kind, fact.get("until"))),
            ).lastrowid
            known[id] = _plain(text)
            saved += 1
    for item in answer.get("checked", ()):
        if really_said(item):
            settle_guess(conf_uid, item["id"], item["right"])
            saved += 1
    return saved


def tell_about(conf_uid: str, facts: list[str], kind: str = ABOUT) -> int:
    """What the person wrote about themselves in the window of the first start, or answered to a plain question. Returns how many are new."""
    with open_db(conf_uid) as db:
        known = {_plain(row["text"]) for row in db.execute("SELECT text FROM facts WHERE forgotten IS NULL")}
        lines = {_plain(text): text for fact in facts if (text := " ".join(fact.split()))}
        new = [text for plain, text in lines.items() if plain not in known]
        db.executemany("INSERT INTO facts (at, text, kind) VALUES (?, ?, ?)", [(_now(), text, kind) for text in new])
    memory.stale = True
    return len(new)


class LongTermMemory:
    """What the server keeps between turns. One user, so one instance is enough."""

    def __init__(self):
        self.context = None  # ServiceContext of the current talk
        self.stale = False  # facts or history were changed not by talking
        self._worker: asyncio.Task | None = None
        self._job: asyncio.Task | None = None
        self._turns = 0
        self._last_turn = 0.0
        self._last_purge = 0.0
        self._last_chores = 0.0
        self._day: date | None = None  # the prompt counts deadlines from this day
        self.cold = False  # let Ollama read the prompt in advance
        # keys, vectors, texts, days
        self._index: tuple[list[tuple[str, int]], np.ndarray, list[str], list[str]] | None = None
        self._indexed_uid: str | None = None
        self._previous: list[tuple[str, int]] = []
        self._http = httpx.AsyncClient(timeout=120, trust_env=False)

    @property
    def conf_uid(self) -> str:
        return self.context.character.id

    @property
    def _llm(self):
        return self.context.config.llm_config

    @property
    def talks(self) -> bool:
        """Whether somebody is being answered now."""
        return self._turns > 0

    # --- Called by the conversation ---

    def attach(self, context) -> None:
        """A talk starts or continues after a lost connection: load fresh facts."""
        self.context = context
        self._previous = []
        self.stale = True
        if self._worker is None:
            self._worker = asyncio.create_task(self._work())

    async def begin_turn(self) -> None:
        self._turns += 1
        if self._job and not self._job.done():
            self._job.cancel()  # closing the request frees the video card
        await self.refresh()
        self.cold = False  # this turn reads the prompt itself

    def end_turn(self) -> None:
        self._turns -= 1
        self._last_turn = asyncio.get_running_loop().time()

    def clear_ephemeral(self) -> None:
        """Drop transient recall cache when leaving an incognito session."""
        self._previous = []

    async def refresh(self) -> None:
        if self._day != date.today():
            self.stale = True
        if self.stale and self.context:
            self.stale = False
            self._day = date.today()
            self._index = None
            await self.context.reload_memory()
            self.cold = True

    async def note_for(self, text: str, message_id: int | None) -> tuple[str, bool]:
        """What to add to the request for this phrase, and whether something was forgotten.

        message_id: None in an incognito talk, where phrases are not stored.
        """
        if language.pattern("memory.forget").search(text):
            try:
                note, forgot = await self._forget_by_voice(text, message_id)
            except (httpx.HTTPError, ValueError) as e:
                logger.error(f"Forgetting by voice failed: {e!r}")
                note, forgot = (
                    language.note("memory.forgetting-failed"),
                    False,
                )
            return note, forgot
        return await self._recall(text), False

    async def _recall(self, text: str) -> str:
        """Note with pieces of old talks for this phrase, or an empty string."""
        if days := language.rules().asked_period(text, date.today()):
            return await self._recall_days(text, *days)
        try:
            found = await self._search(text)
        except Exception as e:
            logger.warning(f"Answering without old talks: {e!r}")
            return ""
        keys = found[:FOUND_NOW]
        keys += [k for k in self._previous[:FOUND_BEFORE] if k not in keys]
        self._previous = found
        lines = self._describe(keys)
        if not lines:
            return ""
        return language.note("memory.found") + "\n" + "\n".join(lines)

    async def _recall_days(self, text: str, first: date, last: date) -> str:
        """What there is about the days he asks about: the diary, facts, his phrases."""
        days = language.rules().named(first) if first == last else f"{language.rules().named(first)} — {language.rules().named(last)}"
        since, till = first.isoformat(), last.isoformat()
        with open_db(self.conf_uid) as db:
            diary = db.execute(
                """SELECT * FROM diary WHERE forgotten IS NULL AND text != ''
                   AND substr(at, 1, 10) BETWEEN ? AND ? ORDER BY at""",
                (since, till),
            ).fetchall()
            facts = db.execute(
                """SELECT * FROM facts WHERE forgotten IS NULL AND (substr(at, 1, 10) BETWEEN ? AND ?
                   OR until BETWEEN ? AND ?) ORDER BY id DESC LIMIT 10""",
                (since, till, since, till),
            ).fetchall()
        lines = [language.note("memory.from-diary", day=row["at"][:16].replace("T", " "), text=row["text"]) for row in diary[-12:]]
        for row in reversed(facts):
            planned = "" if since <= row["at"][:10] <= till else language.note("memory.said-before") + " "
            lines.append(f"- {planned}{_fact(row)}")
        try:
            found = [k for k in await self._search(text, (since, till)) if k[0] == "messages"]
            self._previous = found
            lines += self._describe(found[:FOUND_NOW])
        except Exception as e:
            logger.warning(f"Answering without old phrases: {e!r}")
        if not lines:
            return language.note("memory.no-such-days", days=days)
        return (
            language.note("memory.these-days", days=days) + "\n" + "\n".join(lines)
        )

    async def _forget_by_voice(
        self, text: str, message_id: int | None
    ) -> tuple[str, bool]:
        """Forget what the user asked for. Returns a note and whether it was done."""
        incognito = message_id is None
        if incognito and language.pattern("memory.this").search(text):
            self.context.agent_engine.drop_last_exchange()
            return (
                language.note("memory.forgotten-incognito"),
                True,
            )
        talk = self.context.history_uid
        with open_db(self.conf_uid) as db:
            # In an incognito talk "the last phrase" of the database is from another talk
            recent = [] if incognito else db.execute(
                """SELECT * FROM messages WHERE chat = ? AND role = 'human'
                    AND forgotten IS NULL AND id < ? ORDER BY id DESC LIMIT 3""",
                (talk, message_id),
            ).fetchall()
        this = recent[0] if recent and language.pattern("memory.this").search(text) else None
        about = this["content"] if this else text
        keys = (await self._search(about))[:FOUND_NOW]
        with open_db(self.conf_uid) as db:
            ids = {row["id"] for row in recent} | {id for kind, id in keys if kind == "messages"}
            found_diary = {id for kind, id in keys if kind == "diary"} | {
                row["id"] for row in _in_prompt(db, date.today())["diary"]
            }
            # One numbering for all tables: with two the model mixes them up
            records = [
                ("facts", row["id"], row["text"], language.note("memory.record.fact", text=row["text"]))
                for row in db.execute(
                    "SELECT id, text FROM facts WHERE forgotten IS NULL ORDER BY id"
                )
            ] + [
                (
                    "messages",
                    row["id"],
                    row["content"],
                    language.note("memory.record.this-talk", text=row["content"])
                    if row["chat"] == talk
                    else language.note("memory.record.talk", day=row["at"][:10], text=row["content"]),
                )
                for row in db.execute(
                    f"""SELECT * FROM messages WHERE role = 'human' AND forgotten IS NULL
                        AND id IN ({",".join(map(str, ids)) or "NULL"}) ORDER BY id"""
                )
                if not language.pattern("memory.forget").search(row["content"])  # earlier requests like this
            ] + [
                (
                    "diary",
                    row["id"],
                    language.note("memory.record.diary-of", day=row["at"][:10]),
                    language.note("memory.record.diary", day=row["at"][:10], text=row["text"]),
                )
                for row in db.execute(
                    f"""SELECT * FROM diary WHERE forgotten IS NULL AND text != ''
                        AND id IN ({",".join(map(str, found_diary)) or "NULL"}) ORDER BY id"""
                )
            ] + [
                ("guesses", row["id"], *[language.note("memory.record.guess", text=row["text"])] * 2)
                for row in db.execute("SELECT * FROM guesses WHERE state = 'open' ORDER BY id")
            ]
        answer = await self._ask(
            language.prompt(
                "memory-forget",
                text=language.note("memory.forget-that", text=about) if this else text,
                records="\n".join(f"{i}. {r[3]}" for i, r in enumerate(records, 1))
                or language.note("memory.nothing"),
            ),
            FORGET_SCHEMA,
        )
        about_it = {
            item["id"]
            for item in answer["found"]
            if item["same"]
            and 1 <= item["id"] <= len(records)
            # Not in the record: she has made the likeness up
            and _mentions(records[item["id"] - 1][3], item["quote"])
        }
        chosen = [
            r
            for i, r in enumerate(records, 1)
            if i in about_it or (this and r[:2] == ("messages", this["id"]))
        ]
        request = [] if incognito else [message_id]
        logger.info(f"Asked to forget: {len(chosen)} of {len(records)} record(s)")
        if not chosen:
            if answer["topic"].strip():
                set_forgotten(self.conf_uid, messages=request)
            return (
                language.note("memory.nothing-to-forget"),
                False,
            )
        ids = {kind: [r[1] for r in chosen if r[0] == kind] for kind in ("facts", "messages", "diary", "guesses")}
        # The request repeats what must be forgotten
        set_forgotten(
            self.conf_uid,
            facts=ids["facts"],
            messages=[*ids["messages"], *request],
            diary=ids["diary"],
        )
        for id in ids["guesses"]:
            settle_guess(self.conf_uid, id, right=False)
        return (
            language.note(
                "memory.forgotten",
                what="; ".join(f"«{textwrap.shorten(r[2], 160, placeholder='…')}»" for r in chosen),
            ),
            True,
        )

    def matter_to_raise(self, now: datetime | None = None) -> str:
        """For the moments when she speaks first: a plan or a guess to ask about, or nothing.

        Each plan comes up once before its day and once after, a guess once.
        """
        now = now or datetime.now()
        today = now.date()
        with open_db(self.conf_uid) as db:
            last = db.execute("SELECT value FROM state WHERE key = 'raised'").fetchone()
            if last and now - datetime.fromisoformat(last["value"]) < RAISE_INTERVAL:
                return ""
            note = ""
            for row in _in_prompt(db, today)["plans"]:
                until, raised = as_date(row["until"]), as_date(row["raised"])
                # He has just said it, there is nothing to ask yet
                if row["at"][:10] == today.isoformat() and until != today:
                    continue
                if until is None:
                    due = raised is None and as_date(row["at"]) <= today - timedelta(days=2)
                elif until < today:
                    due = raised is None or raised <= until
                else:
                    due = raised is None and until <= today + timedelta(days=3)
                if due:
                    when = language.rules().distance(until, today) if until else language.note("memory.raise.no-day")
                    ask = language.note("memory.raise.how-was-it") if until and until < today else language.note("memory.raise.how-is-it")
                    note = language.note("memory.raise.plan", when=when, text=row["text"], ask=ask)
                    db.execute("UPDATE facts SET raised = ? WHERE id = ?", (today.isoformat(), row["id"]))
                    break
            else:
                row = db.execute(
                    "SELECT * FROM guesses WHERE state = 'open' AND raised IS NULL ORDER BY id LIMIT 1"
                ).fetchone()
                if row:
                    note = language.note("memory.raise.guess", text=row["text"], offer=row["offer"])
                    db.execute("UPDATE guesses SET raised = ? WHERE id = ?", (today.isoformat(), row["id"]))
            if note:
                db.execute(
                    "INSERT OR REPLACE INTO state (key, value) VALUES ('raised', ?)",
                    (now.isoformat(timespec="seconds"),),
                )
        return note

    # --- Search ---

    async def _embed(self, text: str, timeout: float = 120) -> np.ndarray:
        response = await self._http.post(
            self._llm.base_url.replace("/v1", "") + "/api/embed",
            json={
                "model": EMBED_MODEL,
                "input": text,
                "dimensions": 512,
                # On the video card it would push the chat model out
                "options": {"num_gpu": 0, "num_ctx": 2048},
                "keep_alive": self._llm.keep_alive,
            },
            timeout=timeout,
        )
        response.raise_for_status()
        return np.array(response.json()["embeddings"][0], dtype=np.float32)

    def _load_index(self) -> None:
        # shortcut: reread after every turn, append instead when it takes over 100 ms (tens of thousands of phrases)
        with open_db(self.conf_uid) as db:
            shown = _in_prompt(db, date.today())
            before_her_eyes = {("facts", row["id"]) for row in (*shown["about"], *shown["plans"])} | {
                ("diary", row["id"]) for row in shown["diary"]
            }
            rows = db.execute(
                """SELECT 'messages' AS kind, id, embedding, content AS text, at FROM messages
                   WHERE embedding IS NOT NULL AND forgotten IS NULL
                   UNION ALL SELECT 'facts', id, embedding, text, at FROM facts
                   WHERE embedding IS NOT NULL AND forgotten IS NULL
                   UNION ALL SELECT 'diary', id, embedding, text, at FROM diary
                   WHERE embedding IS NOT NULL AND forgotten IS NULL"""
            ).fetchall()
        rows = [
            row
            for row in rows
            if (row["kind"], row["id"]) not in before_her_eyes and not language.pattern("memory.forget").search(row["text"])
        ]
        self._indexed_uid = self.conf_uid
        self._index = (
            [(row["kind"], row["id"]) for row in rows],
            np.frombuffer(
                b"".join(row["embedding"] for row in rows), dtype=np.float32
            ).reshape(len(rows), -1 if rows else 512),
            [f" {_plain(row['text'])}" for row in rows],
            [row["at"][:10] for row in rows],
        )

    async def _search(
        self, text: str, days: tuple[str, str] | None = None
    ) -> list[tuple[str, int]]:
        """Records closest in meaning and words, best first. days: only from these days"""
        if self._index is None or self._indexed_uid != self.conf_uid:
            self._load_index()
        keys, vectors, texts, at = self._index
        if days:
            chosen = [i for i, day in enumerate(at) if days[0] <= day <= days[1]]
            keys, vectors, texts = [keys[i] for i in chosen], vectors[chosen], [texts[i] for i in chosen]
        if not keys:
            return []
        query = await self._embed(text[-QUERY_CHARS:], EMBED_TIMEOUT)
        score = vectors @ query
        for word in {w for w in _plain(text).split() if len(w) >= 4}:
            stem = f" {word[: max(4, len(word) - 2)]}"  # endings differ in Russian
            found = [i for i, t in enumerate(texts) if stem in t]
            if found:
                score[found] += WORD_WEIGHT * np.log(len(texts) / len(found))
        return [keys[i] for i in np.argsort(-score)[:20]]

    def _describe(self, keys: list[tuple[str, int]]) -> list[str]:
        """The records as dated quotes, skipping what is in the current talk anyway."""
        in_context = {_plain(m) for m in self.context.agent_engine.texts_in_context()}
        facts, talks = [], {}
        with open_db(self.conf_uid) as db:
            for kind, id in keys:
                if kind not in ("facts", "messages", "diary"):
                    continue
                row = db.execute(f"SELECT * FROM {kind} WHERE id = ?", (id,)).fetchone()
                if not row or row["forgotten"]:
                    continue
                if kind == "facts":
                    facts.append(f"- {_fact(row)}")
                    continue
                if kind == "diary":
                    facts.append(language.note("memory.found-in-diary", day=row["at"][:10], text=row["text"]))
                    continue
                if _plain(row["content"]) in in_context:
                    continue
                # Out of its talk a phrase misleads: whose weight, whose trip.
                # His phrases before and after tell that. Her replies are left out:
                # what she made up must not come back as the truth.
                talk = talks.setdefault((kind, row["chat"]), {})
                for near in db.execute(
                    f"""SELECT * FROM (SELECT * FROM {kind} WHERE chat = :chat AND id < :id
                            AND role = 'human' AND forgotten IS NULL ORDER BY id DESC LIMIT 1)
                        UNION ALL
                        SELECT * FROM (SELECT * FROM {kind} WHERE chat = :chat AND id > :id
                            AND role = 'human' AND forgotten IS NULL ORDER BY id LIMIT 1)""",
                    {"chat": row["chat"], "id": id},
                ):
                    talk[near["id"]] = near
                talk[id] = row
        lines = facts
        for talk in sorted(talks.values(), key=min):
            said = [
                textwrap.shorten(talk[id]["content"], 160, placeholder="…")
                for id in sorted(talk)
            ]
            said = " ".join(t if t[-1] in ".!?…" else f"{t}." for t in said)
            lines.append(language.note("memory.he-told", day=talk[min(talk)]["at"][:10], said=said))
        return lines

    # --- Work between turns ---

    async def _work(self) -> None:
        while True:
            await asyncio.sleep(1)
            # Reading ahead has to be in time for his next phrase
            if self._turns or (self._quiet() < IDLE_BEFORE_WORK and not self.cold):
                continue
            self._job = asyncio.create_task(self._between_turns())
            try:
                await self._job
            except asyncio.CancelledError:
                if asyncio.current_task().cancelling():
                    raise
            except Exception as e:
                # Nothing is marked as done, so the next pass tries again
                logger.warning(f"Memory work failed, will retry: {e!r}")
                await asyncio.sleep(30)

    def _quiet(self) -> float:
        return asyncio.get_running_loop().time() - self._last_turn

    async def _between_turns(self) -> None:
        await self.refresh()
        if self.context.agent_engine.trim_context():
            self.cold = True
        if self.cold:
            await self._warm_up()
            self.cold = False
        now = asyncio.get_running_loop().time()
        if now - self._last_purge >= PURGE_INTERVAL:
            purge(self.conf_uid)
            self._last_purge = now
        await self._embed_new()
        if self._quiet() < IDLE_BEFORE_EXTRACT:
            return
        while await self._extract():
            pass
        if now - self._last_chores < CHORES_INTERVAL:
            return
        while await self._sort_facts():
            pass
        while await self._write_diary():
            pass
        if self._quiet() >= IDLE_BEFORE_REVIEW:
            await self._review()
        self._last_chores = asyncio.get_running_loop().time()

    async def _warm_up(self) -> None:
        """Ollama reads the changed prompt now, not while the user waits."""
        await self._post_chat(
            messages=self.context.agent_engine.context_messages(), num_predict=1
        )
        await self._embed(language.note("hello"))

    async def _embed_new(self) -> None:
        with open_db(self.conf_uid) as db:
            # Questions hold no memories, but resemble the same question asked later
            rows = db.execute(
                """SELECT 'messages' AS kind, id, content AS text, at FROM messages
                   WHERE role = 'human' AND embedding IS NULL AND forgotten IS NULL
                   AND content NOT LIKE '%?'
                   UNION ALL
                   SELECT 'facts', id, text, at FROM facts
                   WHERE embedding IS NULL AND forgotten IS NULL
                   UNION ALL
                   SELECT 'diary', id, text, at FROM diary
                   WHERE embedding IS NULL AND forgotten IS NULL AND text != ''"""
            ).fetchall()
        # One at a time: a search has to wait for the request in progress
        for row in rows:
            vector = await self._embed(row["text"][:STORED_CHARS])
            with open_db(self.conf_uid) as db:
                db.execute(
                    f"UPDATE {row['kind']} SET embedding = ? WHERE id = ?",
                    (vector.tobytes(), row["id"]),
                )
            self._append_to_index(row["kind"], row["id"], vector, row["text"], row["at"])
        if self._index is None:
            self._load_index()

    def _append_to_index(
        self, kind: str, row_id: int, vector: np.ndarray, text: str, at: str
    ) -> None:
        """Incrementally update in-memory index for newly embedded messages."""
        if self._index is None:
            return
        if self._indexed_uid != self.conf_uid:
            self._index = None
            return
        if kind in ("facts", "diary"):
            self._index = None  # what is in the prompt has changed too
            return
        if kind != "messages":
            return
        if language.pattern("memory.forget").search(text):
            return
        keys, vectors, texts, days = self._index
        keys.append((kind, row_id))
        vec_row = vector.reshape(1, -1)
        vectors = np.vstack([vectors, vec_row]) if vectors.shape[0] else vec_row
        texts.append(f" {_plain(text)}")
        days.append(at[:10])
        self._index = (keys, vectors, texts, days)

    async def _extract(self) -> bool:
        """Find new facts in one piece of a talk. Returns False when nothing is left."""
        with open_db(self.conf_uid) as db:
            rows = db.execute(
                """SELECT * FROM messages WHERE extracted = 0 AND chat =
                    (SELECT chat FROM messages WHERE extracted = 0 ORDER BY id LIMIT 1)
                    ORDER BY id LIMIT ?""",
                (MESSAGES_PER_REQUEST,),
            ).fetchall()
            known = db.execute(
                """SELECT * FROM facts WHERE forgotten IS NULL AND done IS NULL
                   AND (until IS NULL OR until >= ?) ORDER BY id DESC LIMIT 200""",
                ((date.today() - timedelta(days=PLAN_DAYS)).isoformat(),),
            ).fetchall()[::-1]
            guesses = db.execute(
                "SELECT id, text FROM guesses WHERE state = 'open' ORDER BY id"
            ).fetchall()
            # What a short "yes, done" answers to
            before = db.execute(
                """SELECT * FROM (SELECT * FROM messages WHERE chat = ? AND id < ? AND forgotten IS NULL
                   AND role IN ('human', 'ai') ORDER BY id DESC LIMIT 4) ORDER BY id""",
                (rows[0]["chat"], rows[0]["id"]),
            ).fetchall() if rows else []
        if not rows:
            return False
        talk = [
            row
            for row in rows
            if row["role"] in ("human", "ai") and not row["forgotten"]
        ]
        # The answer to a question is the model's guess, not his words
        said = [
            row["content"]
            for row in talk
            if row["role"] == "human" and not row["content"].rstrip().endswith("?")
        ]
        if said:
            day = rows[0]["at"][:10]
            # One numbering for facts and guesses: with two the model mixes them up
            records = [*known, *guesses]
            lines = [f"{i}. ({r['at'][:10]}) {r['text']}" for i, r in enumerate(known, 1)]
            lines += [
                language.note("memory.record.her-guess", number=i, text=r["text"])
                for i, r in enumerate(guesses, len(known) + 1)
            ]
            prompt = language.prompt(
                "memory-extract",
                date=day,
                weekday=language.rules().weekday(as_date(day)),
                name=user.name(),
                kinds=language.prompt("memory-kinds"),
                known="\n".join(lines) or language.note("memory.nothing-yet"),
                before="\n" + language.note("memory.before", dialog=_dialog(before)) + "\n" if before else "",
                dialog=_dialog(talk),
            )

            def ids(numbers, first: int, last: int) -> list[int]:
                return [records[n - 1]["id"] for n in numbers if first <= n <= last]

            try:
                answer = await self._ask(prompt, EXTRACT_SCHEMA)
                for fact in answer["facts"]:
                    fact["replaces"] = ids(fact["replaces"], 1, len(known))
                answer["plans"] = [
                    {**item, "id": id}
                    for item in answer["plans"]
                    for id in ids([item["id"]], 1, len(known))
                ]
                answer["checked"] = [
                    {**item, "id": id}
                    for item in answer["checked"]
                    for id in ids([item["id"]], len(known) + 1, len(records))
                ]
                saved = save_facts(self.conf_uid, day, answer, "\n".join(said))
                logger.info(f"Long-term memory: {saved} new or changed record(s)")
                if saved:
                    self.stale = True
            except ValueError:
                # Broken answer; asking again forever would keep the PC busy.
                # The talk itself can still be found by search.
                logger.warning("Facts from a piece of talk were not understood")
        with open_db(self.conf_uid) as db:
            db.executemany(
                "UPDATE messages SET extracted = 1 WHERE id = ?",
                [(row["id"],) for row in rows],
            )
        return True

    async def _sort_facts(self) -> bool:
        """Decide what stays in the prompt. Returns False when nothing is left."""
        with open_db(self.conf_uid) as db:
            rows = db.execute(
                "SELECT * FROM facts WHERE kind IS NULL AND forgotten IS NULL ORDER BY id LIMIT ?",
                (FACTS_PER_REQUEST,),
            ).fetchall()
        if not rows:
            return False
        kinds = {}
        try:
            answer = await self._ask(
                language.prompt(
                    "memory-sort",
                    name=user.name(),
                    kinds=language.prompt("memory-kinds"),
                    records=_numbered(rows),
                ),
                SORT_SCHEMA,
                num_predict=3000,
            )
            for item in answer["records"]:
                if 1 <= item["id"] <= len(rows):
                    kinds[rows[item["id"] - 1]["id"]] = (item["kind"], item["until"])
        except ValueError:
            logger.warning("The kinds of facts were not understood")
        with open_db(self.conf_uid) as db:
            for row in rows:
                # Not understood: rather too much in the prompt than something lost
                kind, until = kinds.get(row["id"], (ABOUT, ""))
                db.execute(
                    "UPDATE facts SET kind = ?, until = ? WHERE id = ? AND kind IS NULL",
                    (kind, _until(kind, until), row["id"]),
                )
        self.stale = True
        return True

    async def _write_diary(self) -> bool:
        """Retell one finished piece of a talk. Returns False when nothing is left."""
        over = (datetime.now() - timedelta(seconds=TALK_OVER)).isoformat(timespec="seconds")
        with open_db(self.conf_uid) as db:
            first = db.execute(
                """SELECT * FROM messages AS m WHERE role IN ('human', 'ai') AND at < ? AND NOT EXISTS
                   (SELECT 1 FROM diary WHERE chat = m.chat AND m.id BETWEEN first_id AND last_id)
                   ORDER BY id LIMIT 1""",
                (over,),
            ).fetchone()
            if not first:
                return False
            covered = db.execute(
                "SELECT min(first_id) AS id FROM diary WHERE chat = ? AND first_id > ?",
                (first["chat"], first["id"]),
            ).fetchone()["id"]
            rows = db.execute(
                """SELECT * FROM messages WHERE chat = ? AND id >= ? AND id < ? AND role IN ('human', 'ai')
                   ORDER BY id LIMIT ?""",
                (first["chat"], first["id"], covered or 1 << 60, MESSAGES_PER_REQUEST),
            ).fetchall()
        piece = rows[:1]
        for row in rows[1:]:
            pause = datetime.fromisoformat(row["at"]) - datetime.fromisoformat(piece[-1]["at"])
            if pause.total_seconds() >= TALK_OVER:
                break
            piece.append(row)
        if len(piece) == len(rows) < MESSAGES_PER_REQUEST and piece[-1]["at"] >= over:
            return False  # he may still come back to this talk
        talk = [row for row in piece if not row["forgotten"]]
        text = ""
        if sum(row["role"] == "human" for row in talk) >= 2:
            day = as_date(piece[0]["at"])
            her_name = self.context.character.name
            try:
                answer = await self._ask(
                    language.prompt(
                        "memory-diary",
                        character=her_name,
                        name=user.name(),
                        date=language.rules().named(day),
                        dialog=_dialog(talk, user.name(), her_name),
                    ),
                    DIARY_SCHEMA,
                )
                text = clean(answer["text"])
                if text and answer["unfinished"].strip():
                    text += " " + language.note("memory.left-open", what=clean(answer["unfinished"]))
            except ValueError:
                logger.warning("A piece of talk was not retold for the diary")
        with open_db(self.conf_uid) as db:
            db.execute(
                "INSERT INTO diary (chat, at, first_id, last_id, text) VALUES (?, ?, ?, ?, ?)",
                (first["chat"], piece[0]["at"], piece[0]["id"], piece[-1]["id"], text),
            )
        if text:
            logger.info("Diary: 1 new entry")
            self.stale = True
        return True

    async def _review(self) -> None:
        """Once a day: put the facts in order and think about what follows from them."""
        today = date.today().isoformat()
        with open_db(self.conf_uid) as db:
            newest = db.execute(
                "SELECT (SELECT max(id) FROM facts) || '/' || (SELECT max(id) FROM diary WHERE text != '')"
            ).fetchone()[0]
            state = {row["key"]: row["value"] for row in db.execute("SELECT * FROM state")}
        if not newest or state.get("review", "") >= today or state.get("reviewed") == newest:
            return
        closed = await self._close_plans()
        extra = await self._tidy()
        new = await self._conclude()
        with open_db(self.conf_uid) as db:
            db.executemany(
                "INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)",
                (("review", today), ("reviewed", newest)),
            )
        logger.info(
            f"Memory review: {closed} plan(s) done, {extra} repeated fact(s) put away, {new} new conclusion(s)"
        )
        if closed or extra or new:
            self.stale = True

    async def _close_plans(self) -> int:
        """Plans that are done by what the diary says. He can open them again on the memory page."""
        with open_db(self.conf_uid) as db:
            plans = db.execute(
                "SELECT * FROM facts WHERE kind = ? AND forgotten IS NULL AND done IS NULL ORDER BY id LIMIT 40",
                (PLAN,),
            ).fetchall()
            diary = db.execute(
                """SELECT * FROM diary WHERE forgotten IS NULL AND text != '' AND substr(at, 1, 10) >= ?
                   ORDER BY at DESC LIMIT 40""",
                (min((p["at"][:10] for p in plans), default=""),),
            ).fetchall()[::-1]
        if not plans or not diary:
            return 0
        try:
            answer = await self._ask(
                language.prompt(
                    "memory-close",
                    name=user.name(), plans=_numbered(plans), diary=_numbered(diary)
                ),
                CLOSE_SCHEMA,
            )
        except ValueError:
            logger.warning("Finished plans were not understood")
            return 0
        closed = 0
        with open_db(self.conf_uid) as db:
            for item in answer["plans"]:
                if not (1 <= item["id"] <= len(plans) and 1 <= item["entry"] <= len(diary)):
                    continue
                plan, entry = plans[item["id"] - 1], diary[item["entry"] - 1]
                if (
                    item["state"] != "open"
                    and entry["at"][:10] >= plan["at"][:10]
                    and _mentions(entry["text"], item["quote"])
                ):
                    closed += db.execute(
                        "UPDATE facts SET done = ? WHERE id = ? AND done IS NULL",
                        (entry["at"][:10], plan["id"]),
                    ).rowcount
        return closed

    async def _tidy(self) -> int:
        """Put away facts that repeat others. They can be brought back for a week."""
        with open_db(self.conf_uid) as db:
            rows = db.execute(
                "SELECT * FROM facts WHERE forgotten IS NULL AND done IS NULL ORDER BY id DESC LIMIT 200"
            ).fetchall()[::-1]
        if len(rows) < 2:
            return 0
        try:
            answer = await self._ask(
                language.prompt("memory-tidy", name=user.name(), records=_numbered(rows)),
                TIDY_SCHEMA,
            )
        except ValueError:
            logger.warning("Repeated facts were not understood")
            return 0
        away = {}
        for item in answer["extra"]:
            if item["id"] != item["instead"] and {item["id"], item["instead"]} <= set(range(1, len(rows) + 1)):
                away[item["id"]] = item["instead"]
        # What stays has to stay
        away = {id for id, instead in away.items() if instead not in away}
        if len(away) > max(3, len(rows) // 4):
            logger.warning(f"Too many facts called repeated ({len(away)} of {len(rows)}), nothing changed")
            return 0
        set_forgotten(self.conf_uid, facts=[rows[n - 1]["id"] for n in away])
        return len(away)

    async def _conclude(self) -> int:
        """Conclusions that follow from several records together."""
        since = (date.today() - timedelta(days=PLAN_DAYS)).isoformat()
        with open_db(self.conf_uid) as db:
            facts = db.execute(
                "SELECT * FROM facts WHERE forgotten IS NULL ORDER BY id DESC LIMIT 120"
            ).fetchall()[::-1]
            diary = db.execute(
                """SELECT * FROM diary WHERE forgotten IS NULL AND text != '' AND at >= ?
                   ORDER BY at DESC LIMIT 40""",
                (since,),
            ).fetchall()[::-1]
            old = db.execute("SELECT * FROM guesses ORDER BY id DESC LIMIT 40").fetchall()
        records = [("facts", row) for row in facts] + [("diary", row) for row in diary]
        if len(records) < 5:
            return 0
        character = self.context.character
        states = language.note("memory.guess-is")
        about_her = re.compile(character.called(), re.IGNORECASE)
        known = {_plain(row["text"]) for row in (*facts, *old)}
        found = []
        try:
            answer = await self._ask(
                language.prompt(
                    "memory-guess",
                    character=character.name,
                    name=user.name(),
                    today=language.rules().named(date.today()),
                    records="\n".join(
                        language.note("memory.record.diary-numbered", number=i, day=row["at"][:10], text=row["text"])
                        if table == "diary"
                        else f"{i}. {_fact(row)}"
                        for i, (table, row) in enumerate(records, 1)
                    ),
                    guesses="\n".join(f"- {g['text']} ({states[g['state']]})" for g in old) or language.note("memory.no-guesses"),
                ),
                GUESS_SCHEMA,
            )
            for guess in answer["guesses"][:3]:
                text = clean(guess["text"])
                sources = [records[n - 1] for n in sorted(set(guess["sources"])) if 1 <= n <= len(records)]
                if text and len(sources) >= 2 and _plain(text) not in known and not about_her.search(text):
                    known.add(_plain(text))
                    found.append((text, clean(guess["offer"]), sources))
            if not found:
                return 0
            # The one who invents is a poor judge of it: each conclusion is checked apart
            answer = await self._ask(
                language.prompt(
                    "memory-check",
                    name=user.name(),
                    guesses="\n\n".join(
                        f"{i}. {text}\n" + "\n".join(f"   - ({row['at'][:10]}) {row['text']}" for _, row in sources)
                        for i, (text, _, sources) in enumerate(found, 1)
                    ),
                ),
                CHECK_SCHEMA,
            )
        except ValueError:
            logger.warning("Conclusions were not understood")
            return 0
        good = {item["id"] for item in answer["checked"] if item["likely"] and item["concrete"]}
        new = [guess for i, guess in enumerate(found, 1) if i in good]
        with open_db(self.conf_uid) as db:
            db.executemany(
                "INSERT INTO guesses (at, text, offer, sources) VALUES (?, ?, ?, ?)",
                [
                    (_now(), text, offer, json.dumps([f"{table}:{row['id']}" for table, row in sources]))
                    for text, offer, sources in new
                ],
            )
        return len(new)

    # shortcut: no thinking even for the work nobody waits for. It took 15-70 s and now and then
    # ran out of tokens; a "why" or "quote" field before the answer does as well in 1-5 s
    async def _ask(self, prompt: str, schema: dict, num_predict: int = 1500) -> dict:
        reply = await self._post_chat(
            messages=[{"role": "user", "content": prompt}],
            num_predict=num_predict,
            format=schema,
        )
        return json.loads(reply)

    async def _post_chat(
        self,
        messages: list[dict],
        num_predict: int,
        temperature: float = 0.2,
        **extra,
    ) -> str:
        await studio.over()
        response = await self._http.post(
            self._llm.base_url.replace("/v1", "") + "/api/chat",
            json={
                "model": self._llm.model,
                "messages": messages,
                "stream": False,
                "think": False,
                "keep_alive": self._llm.keep_alive,
                "options": {"num_predict": num_predict, "temperature": temperature},
                **extra,
            },
        )
        response.raise_for_status()
        return response.json()["message"]["content"]


memory = LongTermMemory()
