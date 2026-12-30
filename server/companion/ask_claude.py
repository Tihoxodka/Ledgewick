"""What the local model does not know: the date, the weather, and questions to Claude.

Claude runs in the Mac app. Only one question leaves this PC: what the user asked,
without the things that `private_in` finds.
"""

import asyncio
import json
import random
import re
import time
import uuid
from dataclasses import dataclass
from datetime import date, datetime
from difflib import SequenceMatcher
from pathlib import Path
from weakref import WeakKeyDictionary

import httpx

from . import language, user
from .chat_history_manager import open_db
from .long_term_memory import memory

DECIDE_TIMEOUT, WEATHER_TIMEOUT = 4, 4  # seconds
MAX_LENGTH = 300  # the app refuses longer ones

# What this person adds to the rules of a search, one a line: how recognition writes the words of their country, for example
OWN_HINTS = Path("private/search_hints.txt")


def _cut(question: str, parts: list[str]) -> str:
    for part in sorted(parts, key=len, reverse=True):
        question = re.sub(rf"(?<!\w){re.escape(part)}(?!\w)", "", question)
    return re.sub(r"\s+(?=[\s,.?!»])", "", question).strip()


# --- Whether she needs help ---


def _is(kind: str, text: str) -> bool:
    return bool(language.pattern(f"search.{kind}").search(text))


def wants_external_search(text: str) -> bool:
    """True when user explicitly asks to verify or look something up via internet/Claude/Gemini."""
    return any(_is(kind, text) for kind in ("claude", "gemini", "internet", "online"))


DECIDE_SCHEMA = {
    "type": "object",
    "properties": {
        "need": {"type": "string", "enum": ["no", "time", "weather", "fact", "fresh"]},
        "question": {"type": "string"},
    },
    "required": ["need", "question"],
}


def decide_prompt(anonymize: bool = False) -> str:
    """The rules with the home of this user in them. Nothing of it when it is unknown."""
    town, where = user.profile.home_town, user.profile.in_country
    country = f"{language.note('search.lives-in', where=where)}\n" if where else ""
    if OWN_HINTS.exists():
        country += "".join(f"- {line.strip()}\n" for line in OWN_HINTS.read_text("utf8").splitlines() if line.strip())
    heard = ", ".join(f"«{name}»" for name in town.heard_as)
    home = ""
    if heard and town.name:
        home = " " + language.note("search.home-town", heard=heard, name=town.name, local=town.local, country=town.country)
    prompt = language.prompt("decide", country=country, home=home)
    if anonymize:
        names = "/".join(filter(None, (town.name, town.local)))
        prompt += "\n\n" + language.prompt("decide-incognito", home=f" ({names})" if names else "")
    return prompt


async def decide(
    text: str,
    screen: str = "",
    avoid: str = "",
    before: str = "",
    anonymize: bool = False,
    watch_context: str = "",
    mac_context: str = "",
    dialogue: str = "",
    watch_live: bool = False,
) -> tuple[str, str]:
    """Kind of help for this phrase and the question or the town, from the local model."""
    phrase = language.note("search.phrase", text=text)
    if dialogue:
        phrase = language.note("search.after-dialogue", dialogue=dialogue, phrase=phrase)
    elif before:
        phrase = language.note("search.after-phrases", before=before, phrase=phrase)
    if mac_context:
        phrase = f"{language.note('search.after-mac', mac_context=mac_context)}\n{phrase}"
    if watch_context:
        live_hint = " " + language.note("search.live") if watch_live else ""
        phrase = language.note("search.during-video", watch_context=watch_context, live_hint=live_hint, phrase=phrase)
    if screen:
        phrase = language.note("search.with-screen", screen=screen, phrase=phrase)
    if avoid:
        how = "incognito" if anonymize else "screen" if screen else "rest"
        phrase += f"\n{language.note('search.avoid', avoid=avoid)}{language.note(f'search.avoid-{how}')}"
    today = language.rules().in_full(datetime.now())
    system_prompt = language.note("search.today", day=today, rules=decide_prompt(anonymize))
    reply = await asyncio.wait_for(
        memory._post_chat(
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": phrase},
            ],
            num_predict=200,
            temperature=0,
            format=DECIDE_SCHEMA,
        ),
        DECIDE_TIMEOUT,
    )
    answer = json.loads(reply)
    return answer["need"], answer["question"].strip()


# --- Help ---


@dataclass
class Help:
    note: str = ""  # goes to the local model with the phrase
    question: str = ""  # goes to Claude
    waiting: str = ""  # what she says meanwhile, if not a usual phrase


# Phrases that wait for Claude's answer, with the questions. One user, so one dictionary is enough.
pending: dict[str, tuple[str, str]] = {}
pending_context: dict[str, str] = {}


def _heard(place: str, said: str) -> bool:
    sound = language.rules().sound
    return any(
        SequenceMatcher(None, sound(place), sound(word)).ratio() >= 0.6
        for word in re.findall(r"[\w-]{3,}", said)
    )


def search_note(provider: str, name: str) -> str:
    """What she has to know about the search. The parts that several notes share are kept apart."""
    shared = name in ("fresh", "private")
    own = language.note(f"search.{name}" if shared else f"search.{provider}.{name}")
    if name in ("unclear", "fresh"):
        return f"{language.note(f'search.{provider}.able')} {own}"
    return f"{own} {language.note('search.no-guessing')}"


def may_ask() -> bool:
    """Whether questions may leave the house: only in a language with a filter of private data."""
    return language.rules().private_in is not None


async def look_up(
    text: str,
    screen: str,
    claude: str,
    human_name: str,
    before: str = "",
    anonymize: bool = False,
    provider: str = "claude",
    watch_context: str = "",
    mac_context: str = "",
    dialogue: str = "",
    watch_live: bool = False,
) -> Help:
    """Help for this phrase. `claude`: "off", "on" or "saving", as the app said.

    `before`: his last phrases, for "look it up then" and "and tomorrow?".
    `anonymize`: True in open mode (strictly strip personal details before leaving PC).
    `provider`: "claude" or "gemini".
    `watch_context`: public title/brief of the video being watched together, `watch_live`: it is a live broadcast.
    `mac_context`: sanitized public entities from recently read email/page on Mac.
    `dialogue`: recent user+assistant dialogue for pronoun resolution on explicit lookup requests.
    """
    rules = language.rules()
    if not may_ask():
        claude = "off"
    provider = "gemini" if provider == "gemini" else "claude"
    text = language.pattern("search.claude").sub("Claude", text.strip())
    text = language.pattern("search.gemini").sub("Gemini", text)
    net = wants_external_search(text)
    asked = net or _is("look-up", text)
    if not (asked or _is("goes-on", text) or _is("about-the-same", text)):
        before = ""
        dialogue = ""
        mac_context = ""
    said = " ".join(part for part in (before, watch_context, mac_context, text) if part)
    if (
        not (asked or _is("asking", text))
        or (not asked and not _is("now", text) and len(text) <= 55 and _is("small-talk", text))
        or (claude == "off" and not asked and not _is("now", text))
    ):
        return Help()  # choosing takes 0.4 s, so only when it may matter
    try:
        decide_kwargs: dict = {"before": before}
        if anonymize:
            decide_kwargs["anonymize"] = True
        if watch_context:
            decide_kwargs |= {"watch_context": watch_context, "watch_live": watch_live}
        if mac_context:
            decide_kwargs["mac_context"] = mac_context
        if dialogue:
            decide_kwargs["dialogue"] = dialogue
        need, question = await decide(text, screen, **decide_kwargs)
        waiting = ""
        if need == "time":
            return Help(time_note(datetime.now()))
        if need == "weather":
            town = [part.strip() for part in question.split("|")]
            if not may_ask() or rules.private_in(language.note("weather.about", town=town[0]), human_name, said, screen):
                town = [""]
            note = await weather_note(*town[:3])
            if not note and not _heard(town[0], said):  # the model's own idea
                note = await weather_note()
            if note:
                return Help(f"{note}\n{search_note(provider, 'fresh')}" if net else note)
            if claude == "off" or claude == "saving" and not asked:
                return Help(language.note("weather.no-town", town=town[0]))
            question = language.note("weather.question", town=town[0])
            waiting = language.note(f"search.{provider}.no-town")
        if claude == "off":
            off = search_note(provider, "disabled") if may_ask() else language.note("search.no-guessing")
            return Help(off if net or asked and need != "no" else "")
        if need == "no" or not question:
            return Help(search_note(provider, "unclear") if net else "")
        if rules.is_underspecified(question):
            return Help(search_note(provider, "unclear"))
        if claude == "saving" and not asked:
            return Help(search_note(provider, "saving"))
        found = rules.private_in(question, human_name, said, screen, anonymize=anonymize)
        if found:
            retry_kwargs: dict = {"avoid": ", ".join(found), "before": before}
            if anonymize:
                retry_kwargs["anonymize"] = True
            if watch_context:
                retry_kwargs |= {"watch_context": watch_context, "watch_live": watch_live}
            if mac_context:
                retry_kwargs["mac_context"] = mac_context
            if dialogue:
                retry_kwargs["dialogue"] = dialogue
            _, again = await decide(text, screen, **retry_kwargs)
            question = again or question
            question = _cut(
                question,
                rules.private_in(question, human_name, said, screen, anonymize=anonymize),
            )
            if len(re.findall(r"\w+", question)) < 3 or rules.private_in(
                question, human_name, said, screen, anonymize=anonymize
            ):
                return Help(search_note(provider, "private"))
        if len(question) > MAX_LENGTH:
            question = question[:MAX_LENGTH].rsplit(" ", 1)[0]
        return Help(question=question, waiting=waiting)
    except (httpx.HTTPError, ValueError, KeyError, TimeoutError):
        return Help()  # as if there were no help at all


def start(
    conf_uid: str,
    question: str,
    text: str,
    message_id: int | None,
    record: bool = True,
    extra_context: str = "",
) -> dict:
    """Write the question down (in normal mode) and return the message for the app."""
    if record:
        with open_db(conf_uid) as db:
            db.execute(
                "INSERT INTO asked (at, question, message_id) VALUES (?, ?, ?)",
                (datetime.now().isoformat(timespec="seconds"), question, message_id),
            )
    id = uuid.uuid4().hex
    pending[id] = (text, question)
    if extra_context:
        pending_context[id] = extra_context
    return {"type": "claude-ask", "id": id, "question": question}


def waiting_phrase() -> str:
    return random.choice(language.note("search.waiting"))


def failure(error: str, provider: str) -> str:
    """What she says when the search has not answered."""
    failed = language.note("search.failed")
    return failed.get(f"{error}-{provider}") or failed.get(error) or failed["network"]


async def retell(context, id: str, fact: str, error: str) -> str:
    """Her reply with Claude/Gemini's answer, or with the reason why there is none."""
    phrase, question = pending.pop(id)
    extra_context = pending_context.pop(id, "")
    if _is("claude", phrase) or _is("gemini", phrase):
        phrase = question
    provider = "gemini" if getattr(context, "claude_provider", "") == "gemini" else "claude"
    if error or not fact.strip():
        return failure(error, provider)
    setattr(context, "last_search_answered_at", time.monotonic())
    sender = language.note(f"search.{provider}.name")
    extra_block = language.note("search.read-before", context=extra_context) + "\n\n" if extra_context else ""
    note = language.note("search.answer", before=extra_block, question=question, sender=sender, fact=fact)
    numbers_in = language.rules().numbers_in
    allowed_numbers_src = f"{fact} {extra_context}" if extra_context else fact
    for _ in range(2):
        try:
            reply = await memory._post_chat(
                messages=[
                    *context.agent_engine.context_messages(),
                    {"role": "system", "content": note},
                    {"role": "user", "content": phrase},
                ],
                num_predict=300,
                temperature=0.5,
            )
        except httpx.HTTPError:
            break
        if reply.strip() and not numbers_in(reply) - numbers_in(allowed_numbers_src):
            return reply
    return fact  # better dry than wrong


def time_note(now: datetime) -> str:
    rules = language.rules()
    left = (date(now.year + 1, 1, 1) - now.date()).days
    return language.note("time", weekday=rules.weekday(now), day=rules.in_full(now), clock=rules.clock(now), left=left)


def describe_weather(data: dict) -> str:
    now, days = data["current"], data["daily"]
    sky = lambda code: language.note("weather.sky").get(code) or language.note("weather.no-sky")
    near = language.note("weather.days")
    lines = [
        language.note(
            "weather.now",
            degrees=f"{now['temperature_2m']:.0f}",
            feels=f"{now['apparent_temperature']:.0f}",
            sky=sky(now["weather_code"]),
            wind=f"{now['wind_speed_10m']:.0f}",
        )
    ]
    for i, day in enumerate(days["time"]):
        name = near[i] if i < len(near) else language.rules().weekday(date.fromisoformat(day)).title()
        lines.append(
            language.note(
                "weather.day",
                day=name,
                low=f"{days['temperature_2m_min'][i]:.0f}",
                high=f"{days['temperature_2m_max'][i]:.0f}",
                sky=sky(days["weather_code"][i]),
                rain=days["precipitation_probability_max"][i] or 0,
            )
        )
    return " ".join(lines)


WEATHER_CACHE_TTL = 600  # 10 minutes
_TOWN_CACHE: dict[tuple[str, str, str], dict] = {}
_WEATHER_CACHE: dict[tuple[str, str, str], tuple[float, str]] = {}
_WEATHER_HTTP: WeakKeyDictionary[asyncio.AbstractEventLoop, httpx.AsyncClient] = (
    WeakKeyDictionary()
)


def _weather_http() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    client = _WEATHER_HTTP.get(loop)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(timeout=WEATHER_TIMEOUT)
        _WEATHER_HTTP[loop] = client
    return client


def _town_key(place: str, local: str, country: str) -> tuple[str, str, str]:
    plain = language.rules().plain
    return plain(place), plain(local), country.upper()


async def _find_town(http, place: str, local: str, country: str) -> dict | None:
    """Coordinates. Without the country Vara is in India, and some towns are known in one spelling only."""
    cache_key = _town_key(place, local, country)
    if cache_key in _TOWN_CACHE:
        return _TOWN_CACHE[cache_key]
    for name in filter(None, (local, place)):
        response = await http.get(
            "https://geocoding-api.open-meteo.com/v1/search",
            params={"name": name, "countryCode": country, "language": language.current().id, "count": 5},
        )
        response.raise_for_status()
        for town in response.json().get("results", []):
            # The rest are airports, parks and mountains
            if town["feature_code"].startswith(("PPL", "ISL", "ADM")):
                coords = {key: town[key] for key in ("latitude", "longitude")}
                if len(_TOWN_CACHE) >= 256:
                    _TOWN_CACHE.clear()
                _TOWN_CACHE[cache_key] = coords
                return coords
    return None


async def weather_note(place: str = "", local: str = "", country: str = "") -> str:
    """What to tell about the weather, "" when there is no such town."""
    home = not place or user.is_home(place)
    if home:
        town = user.profile.home_town
        place, local, country = town.name, town.local, town.country
        if not place:
            return language.note("weather.where")
    cache_key = ("", "", "") if home else _town_key(place, local, country)
    cached = _WEATHER_CACHE.get(cache_key)
    now_mono = time.monotonic()
    if cached and now_mono - cached[0] < WEATHER_CACHE_TTL:
        return cached[1]
    try:
        http = _weather_http()
        town = await _find_town(http, place, local, country)
        if not town:
            return ""
        response = await http.get(
            "https://api.open-meteo.com/v1/forecast",
            params={
                **town,
                "timezone": "auto",
                "current": "temperature_2m,apparent_temperature,weather_code,wind_speed_10m",
                "daily": "weather_code,temperature_2m_min,temperature_2m_max,precipitation_probability_max",
                "wind_speed_unit": "ms",
                "forecast_days": 7,
            },
        )
        response.raise_for_status()
        text = describe_weather(response.json())
    except (httpx.HTTPError, ValueError, KeyError):
        return language.note("weather.failed")
    note = language.note("weather.at-home" if home else "weather.elsewhere", place=place, weather=text)
    if home and (names := user.home_names()[1:]):
        note += " " + language.note("weather.heard-as", names=", ".join(names), place=place)
    if len(_WEATHER_CACHE) >= 128:
        _WEATHER_CACHE.clear()
    _WEATHER_CACHE[cache_key] = (now_mono, note)
    return note
