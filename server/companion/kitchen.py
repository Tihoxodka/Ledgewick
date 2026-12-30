"""Cooking together: a real recipe for what is at home, its steps one at a time, timers, and what was liked.

She does not invent recipes. The search names pages, recipes.py takes the words from them, and this code reads them out:
the model only understands what the person wants. Its answers about the dish get the recipe as a note.
Nothing of it is written to the disk, only "liked" and "did not like" go to the usual memory, and never from incognito.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import re
import time
from typing import Any, Awaitable, Callable
import uuid

import httpx
from loguru import logger

from . import ask_claude, debug_trace, language, recipes, user
from .chat_history_manager import open_db
from .long_term_memory import SMALL, memory, set_forgotten, tell_about
from .mac_tools import _wrap_untrusted
from .news import Reply
from .recipes import Recipe

ANSWER_TTL_S = 600.0  # a phrase later than this is no answer to her question
COOKING_TTL_S = 4 * 3600.0
UNDERSTAND_LIMIT_S = 20.0
OFFERED = 3
LONGEST_TIMER = 24 * 3600
SHORTEST_IN_STEP = 60  # "fry for 30 seconds" needs no timer
NOTE_CHARS = 1300

WISH_FORM = {
    "cook": {"type": "boolean"},
    "dish": {"type": "string"},
    "have": {"type": "array", "items": {"type": "string"}},
    "avoid": {"type": "array", "items": {"type": "string"}},
}

Send = Callable[[str], Awaitable[None]]


@dataclass
class Timer:
    ends: float  # by time.monotonic
    seconds: int
    step: int = 0  # of the recipe, counted from 1


@dataclass
class Table:
    """What is going on in the kitchen. Only in memory"""

    stage: str = ""  # asked, searching, offered, cooking, tasting
    at: float = 0.0  # when this was last spoken of
    passed: bool = False  # something else was said after her question
    search: str = ""  # the id of the question to the search
    wish: dict = field(default_factory=dict)
    found: list[Recipe] = field(default_factory=list)
    shown: int = 0  # how many of them were offered already
    offered: list[Recipe] = field(default_factory=list)
    recipe: Recipe | None = None
    step: int = 0  # the one read last, counted from 1. 0: the ingredients
    offered_timer: int = 0  # seconds: "shall I set it?"
    later: list[int] = field(default_factory=list)  # the other times in this step
    asks_time: float = -1e9  # when she asked for how long
    timers: dict[str, Timer] = field(default_factory=dict)
    saying: str = ""  # what is kept of the reply that sounds now

    def move(self, stage: str) -> None:
        self.stage, self.at, self.passed = stage, time.monotonic(), False


# One user, so one table is enough. It outlives a lost connection: the pan is still on the stove
table = Table()


def clear() -> None:
    """Nothing goes into incognito or comes out of it."""
    global table
    _drop_search()
    table = Table()


def _is(kind: str, text: str) -> bool:
    return bool(language.pattern(f"kitchen.{kind}").search(text))


def _note(name: str, **values: object):
    return language.note(f"kitchen.{name}", **values)


def _reply(text: str, kept: str = "") -> Reply:
    return Reply(f"[neutral] {text}", kept or text)


# --- Time ---


def durations(text: str) -> list[int]:
    """The lengths of time in the text, in seconds. Of "20 to 25 minutes" the first: look into the oven earlier."""
    text, words = language.rules().in_digits(text), language.words
    number = r"(\d+(?:[.,]\d+)?)"
    either = rf"(?:{words('kitchen.range')}\d+(?:[.,]\d+)?)?"
    units = "|".join(f"(?P<{name}>{words(f'kitchen.{name}')})" for name in ("hour", "minute", "second"))
    size = {"hour": 3600, "minute": 60, "second": 1}
    found, last, end = [], "", -1
    for m in re.finditer(rf"(?i)(?<![\d.,:])(?:{number}{either}\s*-?\s*)?(?<![^\W\d_])(?:{units})", text):
        unit = next(name for name in size if m[name])
        if not m[1] and not _is("alone", m[0].strip()):  # "in an hour", but not "many hours"
            continue
        value = int(float((m[1] or "1").replace(",", ".")) * size[unit])
        between = text[end : m.start()] if end >= 0 else "-"
        # "1 hour 20 minutes" is one time
        if found and size[unit] < size.get(last, 0) and re.fullmatch(rf"\s*(?:{words('kitchen.and')})?\s*", between):
            found[-1] += value
        else:
            found.append(value)
        last, end = unit, m.end()
        # "an hour twenty"
        if unit == "hour" and (more := re.match(r"\s+(\d{1,2})(?![\d:%°]|[.,]\d|\s*[^\W\d_]|\s*[-–]?\s*\d)", text[end:])):
            found[-1] += int(more[1]) * 60
            last, end = "minute", end + more.end()
    return [one for one in found if 0 < one <= LONGEST_TIMER]


def said_time(seconds: int) -> str:
    """1 hour 20 minutes"""
    forms, rule = _note("time"), language.rules().counted
    parts = [(seconds // 3600, "hour"), (seconds % 3600 // 60, "minute"), (seconds % 60, "second")]
    return " ".join(rule(n, forms[unit]) for n, unit in parts if n)


def _can_time(context: Any) -> bool:
    """An older app knows neither timers nor how to look for a recipe."""
    return bool((getattr(context, "mac_tools_status", None) or {}).get("timers"))


async def _set_timer(seconds: int, send: Send, step: int = 0) -> str:
    id = uuid.uuid4().hex
    table.timers[id] = Timer(time.monotonic() + seconds, seconds, step)
    table.offered_timer, table.asks_time = 0, -1e9
    await send(json.dumps({"type": "timer", "id": id, "seconds": seconds, "step": step}))
    return _note("timer.set", time=said_time(seconds))


async def _about_timer(phrase: str, send: Send) -> Reply | None:
    now = time.monotonic()
    running = {id: t for id, t in table.timers.items() if t.ends > now}
    said = durations(phrase)
    if _is("timer-off", phrase):
        if not running:
            return _reply(_note("timer.none"))
        chosen = [id for id, t in running.items() if said and t.seconds == said[0]] or [*running]
        for id in chosen:
            table.timers.pop(id, None)
        await send(json.dumps({"type": "timer-cancel", "ids": chosen}))
        return _reply(_note("timer.off"))
    if _is("timer-left", phrase) and not _is("timer-on", phrase):
        if not running:
            return _reply(_note("timer.none"))
        soon = sorted(running.values(), key=lambda t: t.ends)
        # Whole minutes are enough while there are many
        left = [max(1, round(t.ends - now)) for t in soon]
        times = [said_time(s if s < 120 else s // 60 * 60) for s in left]
        return _reply(" ".join(_note("timer.left", time=said_time(t.seconds), left=one) for t, one in zip(soon, times)))
    if not said and not _is("timer-on", phrase):
        return None
    step = table.step if table.stage == "cooking" else 0
    seconds = said[0] if said else table.offered_timer
    if not seconds:
        table.asks_time = now
        return _reply(_note("timer.how-long"))
    return _reply(await _set_timer(seconds, send, step))


def rang(about: dict) -> Reply:
    """The app says that a timer is over."""
    known = table.timers.pop(str(about.get("id") or ""), None)
    seconds, step = about.get("seconds"), about.get("step")
    lines = [_note("timer.over-after", time=said_time(seconds)) if isinstance(seconds, int) and 0 < seconds <= LONGEST_TIMER else _note("timer.over")]
    cooking = bool(known and table.stage == "cooking" and table.recipe)
    if cooking and isinstance(step, int) and step > 0:
        lines.append(_note("timer.of-step", step=step))
        if step == table.step and table.later:
            table.offered_timer = table.later.pop(0)
            lines.append(_note("timer.offer-next", time=said_time(table.offered_timer)))
        elif step == table.step:
            lines.append(_note("say-next"))
        table.at, table.passed = time.monotonic(), False
    return _reply(" ".join(lines), _note("kept.timer"))


# --- What to cook ---


def _tastes(conf_uid: str) -> list[str]:
    """What the memory knows about their food"""
    with open_db(conf_uid) as db:
        rows = db.execute("SELECT text FROM facts WHERE forgotten IS NULL ORDER BY id DESC").fetchall()
    return [row["text"] for row in rows if _is("taste", row["text"])][:40]


async def _understand(phrase: str, tastes: list[str], asked: str = "") -> dict | None:
    """The wish in the phrase. None: the person does not want to cook now."""
    known = "\n".join(f"- {one}" for one in tastes) or _note("nothing-known")
    try:
        reply = await asyncio.wait_for(
            memory._post_chat(
                messages=[
                    {"role": "system", "content": language.prompt("kitchen-wish")},
                    {"role": "user", "content": _note("phrase", known=known, asked=asked, phrase=phrase[:600])},
                ],
                num_predict=300, temperature=0, format={"type": "object", "properties": WISH_FORM, "required": list(WISH_FORM)},
            ),
            UNDERSTAND_LIMIT_S,
        )
        form = json.loads(reply)
    except (httpx.HTTPError, asyncio.TimeoutError, ValueError) as e:
        logger.warning(f"A wish about food was not understood: {type(e).__name__}")
        return None
    if not form.get("cook"):
        return None
    names = lambda key: [name for one in form.get(key) or [] if (name := " ".join(str(one).split())[:40])][:12]
    return {"dish": " ".join(str(form.get("dish") or "").split())[:80], "have": names("have"), "avoid": names("avoid")}


def _question(wish: dict, phrase: str) -> str:
    """What leaves the house: a dish and food, nothing about the person."""
    parts = [
        _note(f"question.{key}", what=what if isinstance(what, str) else ", ".join(what))
        for key in ("dish", "have", "avoid") if (what := wish[key])
    ]
    question, rules = " ".join(parts), language.rules()
    if private := rules.private_in(question, user.name(), phrase):
        question = ask_claude._cut(question, private)
        if rules.private_in(question, user.name(), phrase):
            return ""
    return question if len(question) <= ask_claude.MAX_LENGTH else question[: ask_claude.MAX_LENGTH].rsplit(",", 1)[0]


async def _look_for(wish: dict, phrase: str, context: Any, send: Send, message_id: int | None) -> Reply:
    if not (wish["dish"] or wish["have"]):
        table.wish = wish
        table.move("asked")
        liked = [m[1] for fact in _tastes(context.character.id) if (m := language.pattern("kitchen.liked-dish").search(fact))]
        return _reply(" ".join(filter(None, [_note("what-is-there"), liked and _note("or-again", title=liked[0])])))
    question = _question(wish, phrase)
    if not question:
        clear_talk()
        return _reply(_note("private"))
    _drop_search()
    ask = ask_claude.start(context.character.id, question, phrase, message_id, record=not context.unrestricted)
    table.wish, table.search, table.found, table.shown = wish, ask["id"], [], 0
    table.move("searching")
    await send(json.dumps({**ask, "about": "recipe"}))
    return Reply(f"[neutral] {_note('searching')}", "", waiting=True)


def _drop_search() -> None:
    """Its answer is a list of addresses: nobody but this code may read it out."""
    ask_claude.pending.pop(table.search, None)
    ask_claude.pending_context.pop(table.search, None)


def clear_talk() -> None:
    """The recipe is put away, the timers go on."""
    global table
    _drop_search()
    table = Table(timers=table.timers)


def _names(food: str, text: str, loosely: bool = False) -> bool:
    """Whether this food is in the text, whatever its ending. Loosely: chicken and what is of chicken"""
    words = [w[: max(3, len(w) - (2 if len(w) > (5 if loosely else 6) else 1))] for w in re.findall(r"\w{3,}", food.casefold())]
    there = re.findall(r"\w+", text.casefold())
    return bool(words) and all(any(one.startswith(word) for one in there) for word in words)


def is_ours(id: str) -> bool:
    return bool(id) and id == table.search


async def found(context: Any, id: str, answer: str, error: str) -> Reply:
    """The search has answered with addresses: read the pages and offer what is there."""
    ask_claude.pending.pop(id, None)
    ask_claude.pending_context.pop(id, None)
    context.last_search_answered_at = time.monotonic()
    here, wish = table, table.wish
    here.search = ""
    if error or not answer.strip():
        clear_talk()
        return _reply(ask_claude.failure(error, "gemini" if context.claude_provider == "gemini" else "claude"))
    urls = recipes.addresses(answer)
    read = await recipes.read_all(urls) if urls else []
    if here is not table:  # incognito began or ended meanwhile
        return _reply(_note("not-found"))
    allowed = [r for r in read if not any(_names(food, " ".join([r.title, *r.ingredients])) for food in wish["avoid"])]
    # First those that need what is at home and tell how much of it
    of_home = lambda r: sum(any(_names(food, one, loosely=True) for one in r.ingredients) for food in wish["have"])
    allowed.sort(key=lambda r: (-of_home(r), not any(re.search(r"\d", one) for one in r.ingredients)))
    debug_trace.emit(
        "search", "recipes", client_uid=context.client_uid,
        msg=f"{len(urls)} pages, {len(read)} recipes, {len(allowed)} fit", data={"pages": len(urls), "recipes": len(read), "fit": len(allowed)},
    )
    if not allowed:
        clear_talk()
        return _reply(_note("only-forbidden" if read else "not-found"))
    table.found = allowed
    return _offer()


def _offer() -> Reply:
    table.offered = table.found[table.shown : table.shown + OFFERED]
    table.shown += len(table.offered)
    table.move("offered")
    lines = []
    for n, r in enumerate(table.offered):
        how_long = _note("takes", time=said_time(r.minutes * 60)) if r.minutes else ""
        name = _note("dish", title=r.title, site=r.site, time=how_long)
        lines.append(name if len(table.offered) == 1 else f"{_note('ordinals')[n]}: {name}")
    one = len(table.offered) == 1
    if table.wish.get("avoid"):
        lines.append(_note("look-yourself", what=", ".join(table.wish["avoid"][:3])))
    return _reply(" ".join([_note("found-one" if one else "found"), *lines, _note("take-it" if one else "which")]))


def _chosen(phrase: str) -> Recipe | None:
    if table.passed and len(phrase) > 40:
        return None
    for n, r in enumerate(table.offered):
        if language.pattern("kitchen.number", n=language.words("kitchen.numbers")[n]).search(phrase):
            return r
    if len(table.offered) == 1 and not table.passed and _is("yes", phrase):
        return table.offered[0]
    # "The one with mushrooms": a word that is in one title only
    words = [w for w in re.findall(r"\w{4,}", phrase.casefold())]
    named = [r for r in table.offered if any(_names(w, r.title) for w in words)]
    return named[0] if len(named) == 1 and len(phrase) < 80 else None


# --- At the stove ---


def _ingredients() -> str:
    r = table.recipe
    lines = [language.rules().measures(one) for one in r.ingredients]
    # A few at a time, or the voice says all in one breath
    listed = " ".join(f"{', '.join(lines[i : i + 4])}." for i in range(0, len(lines), 4))
    head = _note("needed-for", count=r.servings) if r.servings else _note("needed")
    return f"{head} {listed}"


def _begin(recipe: Recipe) -> Reply:
    table.recipe, table.step, table.later, table.offered_timer = recipe, 0, [], 0
    table.move("cooking")
    return _reply(f"{_note('begins', title=recipe.title)} {_ingredients()} {_note('when-ready')}", _note("kept.ingredients", title=recipe.title))


def _read_step() -> Reply:
    r, n = table.recipe, table.step
    table.move("cooking")
    text = language.rules().measures(r.steps[n - 1])
    text += "" if text[-1] in ".!?…" else "."
    lines = [_note("step", number=n) if n < len(r.steps) else _note("last-step"), text]
    times = [s for s in durations(r.steps[n - 1]) if s >= SHORTEST_IN_STEP]
    table.offered_timer, table.later = (times[0], times[1:]) if times else (0, [])
    if times:
        lines.append(_note("timer.offer", time=said_time(times[0])))
    return _reply(" ".join(lines), _note("kept.step", title=r.title, number=n, count=len(r.steps)))


def _finish(context: Any) -> Reply:
    if context.unrestricted:
        clear_talk()
        return _reply(_note("enjoy"))
    table.move("tasting")
    return _reply(f"{_note('enjoy')} {_note('did-you-like')}")


async def _at_the_stove(phrase: str, context: Any, send: Send) -> Reply | None:
    r = table.recipe
    if _is("stop", phrase):
        clear_talk()
        return _reply(_note("stopped"))
    if table.offered_timer and not table.passed:
        if _is("yes", phrase):
            return _reply(f"{await _set_timer(table.offered_timer, send, table.step)} {_note('say-next')}")
        if _is("no", phrase):
            table.offered_timer = 0
            return _reply(_note("say-next"))
    if _is("next", phrase) or table.step == 0 and not table.passed and _is("yes", phrase):
        if table.step >= len(r.steps):
            return _finish(context)
        table.step += 1
        return _read_step()
    if _is("back", phrase):
        table.step = max(1, table.step - 1)
        return _read_step()
    if _is("ingredients", phrase) or table.step == 0 and _is("repeat", phrase):
        table.move("cooking")
        return _reply(_ingredients(), _note("kept.ingredients", title=r.title))
    if _is("repeat", phrase):
        return _read_step()
    return None


def _taste(phrase: str, context: Any) -> Reply | None:
    r = table.recipe
    about_it = not table.passed or _is("about-food", phrase) or any(_names(w, r.title) for w in re.findall(r"\w{4,}", phrase))
    bad = _is("disliked", phrase)
    if len(phrase) > 120 or not about_it or not (bad or _is("liked", phrase) or not table.passed and (_is("yes", phrase) or _is("no", phrase))):
        return None
    bad = bad or _is("no", phrase) and not _is("liked", phrase)
    uid = context.character.id
    with open_db(uid) as db:
        rows = db.execute("SELECT id, text FROM facts WHERE forgotten IS NULL").fetchall()
    old = [row["id"] for row in rows if r.title in row["text"] and _is("taste", row["text"])]
    set_forgotten(uid, facts=old)
    tell_about(uid, [_note("fact.disliked" if bad else "fact.liked", title=r.title, site=r.site)], SMALL)
    clear_talk()
    return _reply(_note("remembered-bad" if bad else "remembered-good", title=r.title))


# --- The talk ---


async def answered(context: Any, phrase: str, send: Send, message_id: int | None) -> Reply | None:
    """If the phrase is about cooking or a timer, does what it says. None: it is about something else."""
    if getattr(context, "teacher", None) or not _can_time(context):
        return None
    now = time.monotonic()
    if table.stage and now - table.at > (COOKING_TTL_S if table.stage in ("cooking", "tasting") else ANSWER_TTL_S):
        clear_talk()
    if _is("timer", phrase) and (reply := await _about_timer(phrase, send)):
        return reply
    if now - table.asks_time < 60 and (said := durations(phrase)):
        return _reply(await _set_timer(said[0], send, table.step if table.stage == "cooking" else 0))
    table.asks_time = -1e9
    reply = None
    if table.stage == "cooking":
        reply = await _at_the_stove(phrase, context, send)
    elif table.stage == "tasting":
        reply = _taste(phrase, context)
    elif table.stage == "offered":
        others = _is("others", phrase)
        if not others and (recipe := _chosen(phrase)):
            return _begin(recipe)
        if others:
            if table.shown < len(table.found):
                return _offer()
            clear_talk()
            return _reply(_note("no-others"))
        if not table.passed and _is("no", phrase):
            clear_talk()
            return _reply(_note("as-you-like"))
        if not table.passed and _is("yes", phrase):
            table.move("offered")
            return _reply(_note("which"))
    if reply:
        return reply
    may_search = context.claude != "off" and ask_claude.may_ask() and (not context.unrestricted or ask_claude.wants_external_search(phrase))
    answers = table.stage == "asked" and not table.passed
    if may_search and (answers or _is("wish", phrase)):
        asked = _note("what-is-there") if answers else ""
        wish = await _understand(phrase, _tastes(context.character.id), asked)
        if wish:
            wish["avoid"] = [*dict.fromkeys([*wish["avoid"], *(table.wish.get("avoid", []) if answers else [])])]
            return await _look_for(wish, phrase, context, send, message_id)
        if answers:
            clear_talk()
    return None


def pass_by() -> None:
    """Something else was said: a bare "yes" is not about the kitchen any more. "Next" still is."""
    table.passed = True


def note_about() -> str:
    """The recipe for the model, while the person cooks and asks something of their own."""
    if table.stage != "cooking" or not table.recipe:
        return ""
    r, n = table.recipe, table.step
    lines = [r.title, "; ".join(r.ingredients)[:600]]
    lines += [_note("step", number=i) + " " + r.steps[i - 1] for i in (n, n + 1) if 0 < i <= len(r.steps)]
    text = "\n".join(lines)[:NOTE_CHARS]
    return _note("now", step=n, count=len(r.steps), recipe=_wrap_untrusted("recipe", text))


def asks_of_it(phrase: str) -> bool:
    """A question about the dish on the stove. The recipe answers it better than the internet, which does not know the recipe."""
    if table.stage != "cooking" or not table.recipe:
        return False
    food = " ".join([table.recipe.title, *table.recipe.ingredients])
    return _is("about-dish", phrase) or any(_names(word, food) for word in re.findall(r"\w{3,}", phrase))


def interrupted(heard: str) -> str:
    """What to keep of an interrupted reply: the words of a page do not go into the talk."""
    return table.saying if heard and table.saying else heard
