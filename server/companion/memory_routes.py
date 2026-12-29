"""The page where the user sees, corrects and deletes what the character remembers."""

import json
from datetime import date
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from . import language
from .chat_history_manager import open_db
from .long_term_memory import (
    ABOUT,
    FORGET_DAYS,
    PLAN,
    clean,
    erase_diary,
    memory,
    reply_to,
    set_forgotten,
    settle_guess,
)
from .service_context import ServiceContext

PAGE = Path(__file__).with_name("memory_page.html")
SHOWN = 300


class Change(BaseModel):
    action: Literal[
        "edit", "forget", "restore", "delete", "about", "small", "done", "undone", "right", "wrong"
    ]
    text: str = ""


# What can be done with each kind of record
ACTIONS = {
    "facts": {"edit", "forget", "restore", "delete", "about", "small", "done", "undone"},
    "messages": {"forget", "restore", "delete"},
    "diary": {"forget", "restore", "delete"},
    "guesses": {"right", "wrong"},
}


def init_memory_routes(default_context_cache: ServiceContext) -> APIRouter:
    router = APIRouter()

    def character():
        return (memory.context or default_context_cache).character

    @router.get("/memory")
    def page():
        texts = json.dumps(language.note("memory-page"), ensure_ascii=False).replace("<", "\\u003c")
        page = PAGE.read_text("utf8").replace("{language}", language.current().id).replace("{texts}", texts)
        return HTMLResponse(page, headers={"X-Frame-Options": "DENY"})

    @router.get("/memory/data")
    def data(q: str = ""):
        def found(*texts: str) -> bool:
            # SQLite ignores case only in Latin letters, so the search is here
            return q.casefold() in " ".join(texts).casefold()

        def record(table: str, r, **more) -> dict:
            text = r["content"] if table == "messages" else r["text"]
            forgotten = None if table == "guesses" else r["forgotten"]
            return {"kind": table, "id": r["id"], "at": r["at"], "text": text, "forgotten": forgotten, **more}

        with open_db(character().id) as db:
            facts = [
                record("facts", r, sort=r["kind"] or ABOUT, until=r["until"], done=r["done"])
                for r in db.execute("SELECT * FROM facts ORDER BY id DESC")
                if found(r["text"])
            ]
            diary = [
                record("diary", r)
                for r in db.execute("SELECT * FROM diary WHERE text != '' ORDER BY at DESC")
                if found(r["text"])
            ]
            sources = {
                f"{table}:{r['id']}": r["text"]
                for table in ("facts", "diary")
                for r in db.execute(f"SELECT id, text FROM {table}")
            }
            guesses = [
                record("guesses", r, why=[sources[s] for s in json.loads(r["sources"]) if s in sources])
                for r in db.execute("SELECT * FROM guesses WHERE state = 'open' ORDER BY id DESC")
                if found(r["text"])
            ]
            phrases = []
            # shortcut: reads everything on each search, fine for tens of thousands of phrases
            for r in db.execute(
                "SELECT * FROM messages WHERE role = 'human' ORDER BY id DESC"
            ):
                reply = reply_to(db, r["id"])
                reply = clean(reply["content"]) if reply else ""
                if found(r["content"], reply):
                    phrases.append(record("messages", r, reply=reply))
            asked = [
                {"at": r["at"], "text": r["question"]}
                for r in db.execute("SELECT * FROM asked ORDER BY id DESC")
            ]
        kept = [p for p in phrases if not p["forgotten"]]
        return {
            "name": character().name,
            "days": FORGET_DAYS,
            "facts": [f for f in facts if not f["forgotten"]],
            "guesses": guesses,
            "diary": [d for d in diary if not d["forgotten"]],
            "messages": kept[:SHOWN],
            "total": len(kept),
            "asked": asked,
            "forgotten": [x for x in facts + diary + phrases if x["forgotten"]],
        }

    @router.post("/memory/{kind}/{id}")
    async def change(
        kind: Literal["facts", "messages", "diary", "guesses"],
        id: int,
        body: Change,
    ):
        conf_uid = character().id
        action = body.action
        if action not in ACTIONS[kind]:
            raise HTTPException(400, language.note("memory-page.not-possible"))
        if action == "edit":
            if not body.text.strip():
                raise HTTPException(400, language.note("memory-page.no-text"))
            with open_db(conf_uid) as db:
                # The day of a plan may be in the text: it is sorted again
                db.execute(
                    """UPDATE facts SET text = ?, embedding = NULL, raised = NULL,
                       until = NULL, kind = CASE WHEN kind = ? THEN NULL ELSE kind END WHERE id = ?""",
                    (body.text.strip(), PLAN, id),
                )
        elif action in ("about", "small"):
            with open_db(conf_uid) as db:
                db.execute(
                    "UPDATE facts SET kind = ?, until = NULL, done = NULL WHERE id = ?", (action, id)
                )
        elif action in ("done", "undone"):
            day = date.today().isoformat() if action == "done" else None
            with open_db(conf_uid) as db:
                db.execute("UPDATE facts SET done = ? WHERE id = ? AND kind = ?", (day, id, PLAN))
        elif action in ("right", "wrong"):
            settle_guess(conf_uid, id, right=action == "right")
        elif action == "delete":
            with open_db(conf_uid) as db:
                if kind == "diary":
                    erase_diary(db, "id = ?", id)
                else:
                    reply = reply_to(db, id) if kind == "messages" else None
                    for row_id in [id] + ([reply["id"]] if reply else []):
                        db.execute(
                            f"DELETE FROM {kind} WHERE id = ? AND forgotten IS NOT NULL",
                            (row_id,),
                        )
        else:
            set_forgotten(conf_uid, **{kind: [id]}, forget=action == "forget")
        memory.stale = True  # she must not go on using the old version
        return {"ok": True}

    return router
