"""New messages and letters: what is worth telling, how it is told, and what becomes of "shall I put it in the calendar?".

The app brings what has come (apps/desktop/src/main/news.ts) and says when to speak. Their text goes only to the talking model,
which has no tools here. It fills in a form, and this code makes the sentences and the question of it. An event or a reminder is
written only after the person's own yes, exactly as it stood in the question. No text of theirs gets into a log, the kept talk
or a search on the internet.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
from datetime import date, datetime, timedelta
import json
import random
import re
import time
from typing import Any, Awaitable, Callable

import httpx
from loguru import logger

from . import debug_trace, language, user
from .long_term_memory import memory
from .mac_tools import _call_mac_tool, _days_around, _local_time, _wrap_untrusted, _LONG_DIGITS_RE

OFFER_TTL_S = 300.0  # a "yes" later than this is about something else
ABOUT_TTL_S = 300.0
JUDGE_LIMIT_S = 25.0
MOST_JUDGED = 12
MOST_TOLD = 4
FARTHEST = timedelta(days=550)
SILENT = {"code", "advert", "routine"}

JUDGE_FORM = {
    "gist": {"type": "string"},
    "kind": {"type": "string", "enum": ["person", "visit", "matter", "trifle", "code", "advert", "routine"]},
    "offer": {"type": "string", "enum": ["none", "event", "reminder"]},
    "title": {"type": "string"},
    "date": {"type": "string"},
    "time": {"type": "string"},
    "place": {"type": "string"},
}
ANSWER_FORM = {
    "answer": {"type": "string", "enum": ["yes", "no", "other"]},
    "where": {"type": "string", "enum": ["same", "calendar", "reminders"]},
    "date": {"type": "string"},
    "time": {"type": "string"},
    "whole_day": {"type": "boolean"},
}

Send = Callable[[str], Awaitable[None]]


@dataclass
class Item:
    """What the app has brought, messages of one chat together"""

    source: str
    ids: list[int]
    sender: str
    text: str
    at: datetime
    subject: str = ""
    group: str = ""
    is_group: bool = False
    bulk: bool = False
    attachment: bool = False


@dataclass
class Offer:
    where: str  # calendar or reminders
    title: str
    day: date | None = None
    time: str = ""
    place: str = ""
    whole_day: bool = False


@dataclass
class Told:
    item: Item
    gist: str
    offer: Offer | None = None


@dataclass
class Desk:
    """The state of one talk. Only in memory"""

    judged: list[Told] = field(default_factory=list)
    more: int = 0
    job: asyncio.Task | None = None
    told: list[Told] = field(default_factory=list)  # for the questions about them
    told_at: float = 0.0
    offers: list[Offer] = field(default_factory=list)  # the first one is asked about now
    question: str = ""
    asked_at: float = 0.0
    saying: str = ""  # what is kept of the reply that sounds now
    passed: bool = False  # something else was said after the question: a bare "yes" is not about it any more

    def stop(self) -> None:
        if self.job and not self.job.done():
            self.job.cancel()


@dataclass
class Reply:
    text: str
    kept: str  # stays in the talk and in the memory instead of the text
    waiting: bool = False  # "I'll find out" and the like: the real reply comes later


def desk_of(context: Any) -> Desk | None:
    return getattr(context, "news", None)


# --- What the app has brought ---


def _plain(text: object, most: int) -> str:
    """One line that is safe to say and to show: without marks of emotions, links and invisible characters."""
    s = re.sub(r"[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]", "", str(text or ""))
    s = re.sub(r"https?://\S+|\[[^\]]*\]|[<>{}\[\]*_#`|]", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" ,;")
    return s if len(s) <= most else s[:most].rsplit(" ", 1)[0] + "…"


def read_items(raw: object, now: datetime) -> list[Item]:
    """Several messages in a row from one person are one piece of news."""
    items: dict[tuple, Item] = {}
    for n, one in enumerate(raw if isinstance(raw, list) else []):
        if not isinstance(one, dict) or one.get("source") not in ("messages", "mail"):
            continue
        source, sender = one["source"], str(one.get("from") or "")
        if source == "mail":  # "Anna Berg" <anna@example.com>
            sender = re.sub(r"<[^>]*>", "", sender).strip(" \"'") or sender.strip("<> ")
        text = str(one.get("text") or "").strip()
        id = one["id"] if isinstance(one.get("id"), int) else 0
        key = (source, one.get("chat"), sender) if source == "messages" and one.get("chat") else (n,)
        if known := items.get(key):
            known.text = "\n".join(filter(None, [known.text, text]))[-4000:]
            known.ids.append(id)
            known.attachment |= bool(one.get("attachment"))
            known.at = _local_time(one.get("at")) or known.at
            continue
        items[key] = Item(
            source, [id], _plain(sender, 60), text[:4000], _local_time(one.get("at")) or now, _plain(one.get("subject"), 200),
            _plain(one.get("group"), 60), bool(one.get("isGroup")), bool(one.get("bulk")), bool(one.get("attachment")),
        )
    return [*items.values()]


_CARD = re.compile(r"(?<!\w)\d(?:[ -]?\d){12,18}(?!\w)")
_CODE = r"(?=[\w-]*\d)[A-Za-z0-9][A-Za-z0-9-]{3,}"


def without_secrets(text: str) -> str:
    """Codes, passwords and numbers of cards are taken out before the model sees them, so it has nothing to say aloud."""
    hidden, word = language.note("news.secret"), language.words("news.secret-word")
    text = _CARD.sub(hidden, text)
    # "Your code is 4821", "password: abc12"
    text = re.sub(rf"(?i)(\b{word}\b\W{{0,3}}(?:\w{{1,12}}\W{{1,3}}){{0,3}}?)(?!\d{{4}}-\d\d-\d\d)({_CODE}|\d{{3}}[ -]\d{{3}})\b", rf"\g<1>{hidden}", text)
    text = re.sub(rf"(?i)(\b{language.words('news.password')}\b\s*(?:[:=]|is\b)\s*)\S+", rf"\g<1>{hidden}", text)
    # "4821 is your code", "482 113 – din kod". A year may stand there, a clock has a colon
    text = re.sub(
        rf"(?i)(?<![\w:.,/-])(?:[a-z]{{1,3}}-)?(?!(?:19|20)\d\d\b)(?:\d{{4,8}}|\d{{3}}[ -]\d{{3}})(?![\w:/-]|[.,]\d)(?=[^\n]{{0,40}}\b{word}\b)", hidden, text
    )
    return text


# --- The judgement ---


def _days(day: date) -> str:
    return _days_around(day, 1)


def _clock(value: object) -> str:
    m = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)(?::\d\d)?", str(value or "").strip())
    return f"{int(m[1]):02}:{m[2]}" if m else ""


def _day(value: object) -> date | None:
    try:
        return date.fromisoformat(str(value or "").strip()[:10])
    except ValueError:
        return None


def _time_was_said(clock: str, text: str) -> bool:
    """The model likes to fill in a time. The hour has to stand in the text, in digits or in words."""
    hour = int(clock[:2])
    if {hour, hour % 12, hour % 12 or 12} & {int(n) for n in re.findall(r"(?<!\d)\d{1,2}(?!\d)", text)}:
        return True
    if re.search(rf"(?<!\d){clock[:2]}{clock[3:]}(?!\d)", text):  # 1500
        return True
    return bool(language.pattern("mac.says-time").search(re.sub(r"\d", "", text)))


def make_offer(form: dict, text: str, now: datetime) -> Offer | None:
    """What the form offers, if it can be true: nothing from the past and no time that is not in the text."""
    title = _plain(form.get("title"), 80)
    if form.get("offer") not in ("event", "reminder") or not title or form.get("kind") in ("code", "advert"):
        return None
    day, clock = _day(form.get("date")), _clock(form.get("time"))
    if clock and not _time_was_said(clock, text):
        clock = ""
    if day and (day < now.date() or day - now.date() > FARTHEST):
        return None
    if not day:
        clock = ""
    if day == now.date() and clock and clock <= f"{now:%H:%M}":
        return None
    where = "calendar" if form["offer"] == "event" and day else "reminders"
    place = _plain(form.get("place"), 80)
    return Offer(where, title, day, clock, place if _alike(place, text) or place.casefold() in text.casefold() else "")


async def judge(item: Item, now: datetime, may_offer: bool = True) -> Told | None:
    """What to tell about one message, None if nothing."""
    text = without_secrets("\n".join(filter(None, [item.subject, item.text])))
    if not item.text:
        return Told(item, language.note("news.file")) if item.attachment and not item.is_group else None
    # Most mailings do not cost a question to the model
    if item.bulk and not (language.pattern("news.visit").search(text) and re.search(r"\d", text)):
        return None
    note, at = language.note, item.at
    about = [item.source, *(name for name, is_so in (("group", item.is_group), ("bulk", item.bulk), ("attachment", item.attachment)) if is_so)]
    inside = [note("news.sender", name=item.sender or note("news.nobody"))]
    if item.subject:
        inside.append(note("news.subject", subject=without_secrets(item.subject)))
    messages = [
        {"role": "system", "content": language.prompt("news-judge")},
        {"role": "user", "content": note(
            "news.item", weekday=language.rules().weekday(at.date()), at=f"{at:%Y-%m-%d %H:%M}", today=at.date().isoformat(),
            about=" ".join(note(f"news.about.{name}") for name in about), coming=_days(at.date()),
            text=_wrap_untrusted(item.source, "\n".join([*inside, "", without_secrets(item.text)])),
        )},
    ]
    reply = await asyncio.wait_for(
        memory._post_chat(
            messages=messages, num_predict=300, temperature=0,
            format={"type": "object", "properties": JUDGE_FORM, "required": list(JUDGE_FORM)},
        ),
        JUDGE_LIMIT_S,
    )
    form = json.loads(reply)
    offer = make_offer(form, text, now)
    kind = form.get("kind")
    if kind in SILENT and not (offer and kind == "routine") or item.bulk and not offer or item.is_group and kind == "trifle" and not offer:
        return None
    gist = _LONG_DIGITS_RE.sub("", without_secrets(_plain(form.get("gist"), 260)))
    return Told(item, gist, offer if may_offer else None) if gist else None


async def judge_all(context: Any, raw: object, more: int, client_uid: str) -> int:
    """Leaves on the desk what is worth telling. Returns how much of it there is. Without the model it raises: later, then."""
    desk, now = context.news, datetime.now(user.time_zone())
    items = read_items(raw, now)
    may_offer = bool((context.mac_tools_status or {}).get("enabled"))
    judged: list[Told] = []
    began = time.perf_counter()
    for item in items[-MOST_JUDGED:]:
        try:
            if told := await judge(item, now, may_offer):
                judged.append(told)
        except (ValueError, TypeError, AttributeError) as e:
            # The error may quote the text, its name does not
            logger.warning(f"A new message was not understood: {type(e).__name__}")
    desk.judged, desk.more = judged, more + max(0, len(items) - MOST_JUDGED)
    debug_trace.emit(
        "turn", "news_judged", client_uid=client_uid, ms=round((time.perf_counter() - began) * 1000),
        msg=f"{len(items)} new, {len(judged)} worth telling",
        data={"items": len(items), "worth": len(judged), "offers": sum(bool(t.offer) for t in judged)},
        live={"gists": [t.gist for t in judged]},
    )
    return len(judged)


# --- Telling ---


def _when(offer: Offer, now: datetime) -> str:
    if not offer.day:
        return ""
    day = language.rules().near(offer.day, now)
    if offer.time:
        return language.note("news.at", day=day, time=offer.time)
    return language.note("news.whole-day", day=day) if offer.whole_day else day


def ask_about(offer: Offer, now: datetime) -> str:
    if offer.where == "calendar":
        key = "calendar" if offer.time or offer.whole_day else "calendar-no-time"
    else:
        key = "reminders" if offer.day else "reminders-no-day"
    place = f", {offer.place}" if offer.place else ""
    return language.note(f"news.ask.{key}", what=offer.title, when=_when(offer, now), place=place)


def _sentence(told: Told) -> str:
    item, note = told.item, language.note
    name = item.sender or note("news.nobody")
    gist = told.gist if told.gist[-1] in ".!?…" else f"{told.gist}."
    if item.source == "mail":
        return note("news.letter", name=name, gist=gist)
    if item.is_group:
        return note("news.in-group", group=item.group, name=name, gist=gist) if item.group else note("news.in-some-group", name=name, gist=gist)
    return note("news.message", name=name, gist=gist)


def _alike(a: str, b: str) -> bool:
    """Whether two titles have a word in common, whatever its ending."""
    first, second = ({w[:5] for w in re.findall(r"\w{4,}", s.casefold())} for s in (a, b))
    return bool(first & second)


async def _in_calendar(offer: Offer, context: Any, send: Send, client_uid: str, trace_id: str) -> tuple[str, str]:
    """("known", title): the event is there already, ("busy", title): something else is at that time."""
    status = context.mac_tools_status or {}
    # Only a silent look: neither a question of macOS nor the window of the strict mode
    if offer.where != "calendar" or status.get("confirmMode") == "strict" or (status.get("permissions") or {}).get("calendar") != "granted":
        return "", ""
    day = offer.day.isoformat()
    res = await _call_mac_tool(send, client_uid, "calendar_list", {"from": day, "to": day, "limit": 50}, trace_id=trace_id)
    await send(json.dumps({"type": "mac-action-done", "mutated": False}))
    busy = ""
    for event in ((res.get("data") or {}).get("events") or []) if res.get("ok") else []:
        start, title = _local_time(event.get("start")), str(event.get("title") or "")
        if not start or start.date() != offer.day:
            continue
        if not offer.time or event.get("allDay"):
            if _alike(title, offer.title):
                return "known", title
            continue
        hour, minute = map(int, offer.time.split(":"))
        apart = abs(start.hour * 60 + start.minute - hour * 60 - minute)
        if apart <= 30 and _alike(title, offer.title):
            return "known", title
        if apart == 0:
            busy = title
    return ("busy", busy) if busy else ("", "")


async def tell(context: Any, send: Send, client_uid: str, trace_id: str) -> Reply | None:
    """Everything that was judged, at once, and the question about the first matter in it."""
    desk, now, note = context.news, datetime.now(user.time_zone()), language.note
    judged, desk.judged = desk.judged, []
    if not judged:
        return None
    # What has a matter in it is told first, then the letters written by people
    first = sorted(judged, key=lambda t: not t.offer)[:MOST_TOLD]
    told = [t for t in judged if t in first]
    others = [t for t in judged if t not in first]
    lines = [note("news.several", count=len(judged)) if len(judged) > 1 else random.choice(note("news.opening"))]
    offers, extra = [], ""
    for one in told:
        lines.append(_sentence(one))
        if not one.offer:
            continue
        state, title = await _in_calendar(one.offer, context, send, client_uid, trace_id)
        if state == "known":
            lines.append(note("news.known", title=_plain(title, 80), when=_when(one.offer, now)))
            continue
        if state == "busy" and not offers:
            extra = note("news.busy", title=_plain(title, 80))
        offers.append(one.offer)
    if others:
        lines.append(note("news.others", names=", ".join(dict.fromkeys(t.item.sender or note("news.nobody") for t in others))))
    if desk.more:
        lines.append(note("news.more", count=desk.more))
    if offers:
        lines += filter(None, [extra, ask_about(offers[0], now)])
    desk.told, desk.told_at, desk.more = judged, time.monotonic(), 0
    _ask(desk, offers, lines[-1] if offers else "")
    # For "read it in full": the planner finds the letter by its number. Only who and which, not what
    context.mac_recent_summary = "; ".join(
        f"{'mail_read' if t.item.source == 'mail' else 'messages_search'}({json.dumps({'id': t.item.ids[-1]} if t.item.source == 'mail' else {'sender': t.item.sender}, ensure_ascii=False)})"
        for t in told
    )
    context.mac_recent_facts = context.mac_search_context = ""
    context.mac_recent_at = time.monotonic()
    return Reply("[neutral] " + " ".join(lines), note("news.kept.asked" if offers else "news.kept.told"))


def _ask(desk: Desk, offers: list[Offer], question: str) -> None:
    desk.offers, desk.question, desk.asked_at, desk.passed = offers, question, time.monotonic(), False


# --- The answer ---


def pass_by(context: Any) -> None:
    """Something else was said or has happened: from now on only words about the calendar or the reminders bring the offer back."""
    if desk := desk_of(context):
        desk.passed = True


def interrupted(context: Any, heard: str) -> str:
    """Returns what to keep of an interrupted reply. If the question has not sounded, a "yes" is about something else."""
    desk = desk_of(context)
    if desk and desk.saying:
        if desk.question[:25] not in heard:
            desk.passed = True
        return desk.saying if heard else heard
    return heard


def stop(context: Any) -> None:
    if desk := desk_of(context):
        desk.stop()


def _names_time(phrase: str) -> bool:
    """Wider than "at five": after a question about the time a bare "five" is one too."""
    return any(language.pattern(name).search(phrase) for name in ("mac.says-time", "news.hour"))


async def _understand(offer: Offer, phrase: str, now: datetime) -> dict | None:
    """What the person has answered. The model does not get the title: it comes from a text by someone else."""
    says = {name: bool(language.pattern(f"news.{name}").search(phrase)) for name in ("agrees", "refuses", "where", "day", "only-agrees", "only-refuses")}
    says["time"] = _names_time(phrase)
    if says["only-refuses"]:
        return {"answer": "no"}
    if says["only-agrees"]:
        return {"answer": "yes"}
    if len(phrase) > 200 or not any(says.values()):
        return None
    times = language.rules().spoken_times(phrase)
    note = language.note
    asked = note(
        "news.offer", now=f"{now:%Y-%m-%d %H:%M}", weekday=language.rules().weekday(now.date()), coming=_days(now.date()),
        where=note(f"news.offer-where.{offer.where}"), day=offer.day.isoformat() if offer.day else note("news.nothing-set"),
        time=offer.time or note("news.nothing-set"), phrase=phrase,
        times="".join(f"\n«{said}» — {clock}" for said, clock in times),
    )
    try:
        reply = await asyncio.wait_for(
            memory._post_chat(
                messages=[{"role": "system", "content": language.prompt("news-answer")}, {"role": "user", "content": asked}],
                num_predict=120, temperature=0, format={"type": "object", "properties": ANSWER_FORM, "required": list(ANSWER_FORM)},
            ),
            JUDGE_LIMIT_S,
        )
        form = json.loads(reply)
    except (httpx.HTTPError, asyncio.TimeoutError, ValueError) as e:
        logger.warning(f"The answer to an offer was not understood: {type(e).__name__}")
        return None
    # The model alone does not give the consent: the words for it have to be there
    if form.get("answer") == "yes" and (says["refuses"] and not (says["where"] or says["day"] or says["time"])):
        return None
    return form if form.get("answer") in ("yes", "no") else None


async def answered(context: Any, phrase: str, send: Send, client_uid: str, trace_id: str) -> Reply | None:
    """If the phrase answers the question about a matter, does what it says. None: the phrase is about something else."""
    desk = desk_of(context)
    if not desk or not desk.offers:
        return None
    if time.monotonic() - desk.asked_at > OFFER_TTL_S or getattr(context, "unrestricted", False):
        desk.offers = []
        return None
    if desk.passed and not (language.pattern("news.where").search(phrase) and language.pattern("news.agrees").search(phrase)):
        return None
    now, note = datetime.now(user.time_zone()), language.note
    offer = desk.offers[0]
    form = await _understand(offer, phrase, now)
    if form is None:
        desk.passed = True
        return None
    kept = note("news.kept.answer")
    if form["answer"] == "no":
        return _and_next(desk, note("news.refused"), kept, now)

    if form.get("where") in ("calendar", "reminders") and language.pattern("news.where").search(phrase):
        offer = replace(offer, where=form["where"])
    if language.pattern("news.day").search(phrase) and (day := _day(form.get("date"))) and now.date() <= day <= now.date() + FARTHEST:
        offer = replace(offer, day=day)
    if _names_time(phrase) and (clock := _clock(form.get("time"))):
        offer = replace(offer, time=clock, whole_day=False)
    if language.pattern("news.whole-day").search(phrase):
        offer = replace(offer, time="", whole_day=True)
    if offer.where == "calendar" and not (offer.day and (offer.time or offer.whole_day)):
        question = note("news.ask.what-time" if offer.day else "news.ask.what-day")
        _ask(desk, [offer, *desk.offers[1:]], question)
        return Reply(f"[neutral] {question}", kept)

    return _and_next(desk, await _write(offer, context, send, client_uid, trace_id, now), kept, now)


def _and_next(desk: Desk, said: str, kept: str, now: datetime) -> Reply:
    left = desk.offers[1:]
    question = ask_about(left[0], now) if left else ""
    _ask(desk, left, question)
    return Reply(" ".join(filter(None, [f"[neutral] {said}", left and language.note("news.ask.next"), question])), kept)


async def _write(offer: Offer, context: Any, send: Send, client_uid: str, trace_id: str, now: datetime) -> str:
    note = language.note
    start = "T".join(filter(None, [offer.day.isoformat() if offer.day else "", offer.time]))
    if offer.where == "calendar":
        tool, args = "calendar_add", {"title": offer.title, "start": start, "allDay": not offer.time}
        if offer.place:
            args["location"] = offer.place
    else:
        tool, args = "reminders_add", {"title": offer.title, **({"due": start} if start else {}), **({"notes": offer.place} if offer.place else {})}
    strict = (context.mac_tools_status or {}).get("confirmMode") == "strict"
    res = await _call_mac_tool(send, client_uid, tool, args, trace_id=trace_id, asks_always=strict)
    ok = bool(res.get("ok"))
    await send(json.dumps({"type": "mac-action-done", "mutated": ok}))
    if not ok:
        return note("news.refused") if res.get("cancelled") else note("news.failed", error=_plain(res.get("error"), 200))
    key = offer.where if offer.day else "reminders-no-day"
    done = note(f"news.done.{key}", what=offer.title, when=_when(offer, now))
    titles = [f"«{_plain(c.get('title'), 60)}»" for c in (res.get("data") or {}).get("conflicts") or [] if isinstance(c, dict)][:3]
    return " ".join(filter(None, [done, titles and note("news.done.conflicts", titles=", ".join(titles))]))


def note_about(context: Any, phrase: str) -> str:
    """What was told a moment ago, for a question about it. Nothing if the phrase does not ask."""
    desk = desk_of(context)
    if not desk or not desk.told or time.monotonic() - desk.told_at > ABOUT_TTL_S or getattr(context, "unrestricted", False):
        return ""
    if not language.pattern("news.about").search(phrase):
        return ""
    now = datetime.now(user.time_zone())
    lines = [
        " ".join(filter(None, [f"- {_sentence(t)}", t.offer and f"{t.offer.title}, {_when(t.offer, now)} {t.offer.place}".strip(" ,")]))
        for t in desk.told
    ]
    return language.note("news.just-told", items=_wrap_untrusted("news", "\n".join(lines)))
