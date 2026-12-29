"""The second half of same_requests.py: calls the functions that understand or make a text, without a talk.

same_functions.py <character> <tests of the server>: every phrase of the tests goes through every function, in both versions,
and the printed answers are compared. So a pattern or a word lost on the way is seen even if the talk never needs it.
"""

import ast
import asyncio
from collections import deque
from datetime import datetime, timedelta
import importlib
import json
from pathlib import Path
import random
import sys
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import numpy as np

sys.path.insert(0, str(Path.cwd()))
import run_server  # noqa: E402

# module: functions of one phrase. What is not in the module is in the rules of the language
OF_A_PHRASE = {
    "ask_claude": "wants_external_search is_underspecified dictated personal_in numbers_in sound",
    "mac_tools": "is_continue_read_request is_read_aloud_request is_verbatim_read_request language_of "
                 "is_own_text _clean_text_for_speech might_need_mac_tools _sanitize_search_snippet",
    "watch_together": "is_garbled _clean_transcript _content_stems is_live_sports_title extract_spoken_match "
                      "build_brief_query _prefers_swedish_asr _prefers_multilingual_asr",
    "user": "home_town_in is_home",
    "utils.spoken_numbers": "say_numbers",
    "tts.silero": "for_silero",
    "teacher.lesson": "russian_share russian_piece",
}
NOW = datetime(2026, 12, 22, 12, 0)


def phrases(tests: str) -> list[str]:
    from same_requests import HEARD, TALK

    found = [n.value for n in ast.walk(ast.parse(Path(tests).read_text("utf8")))
             if isinstance(n, ast.Constant) and isinstance(n.value, str)]
    found += [m.get("text", "") for m in TALK] + HEARD
    # Texts of events are not the person's words
    return list(dict.fromkeys(t for t in found if 2 < len(t) < 1500 and not t.startswith("(Собеседник")))


def function(module: str, name: str):
    try:
        return getattr(importlib.import_module(f"companion.{module}"), name)
    except (ImportError, AttributeError):
        from companion import language

        name = name.lstrip("_")
        rule = getattr(language.rules(), name, None)
        return rule or getattr(importlib.import_module("companion.languages.ru"), name)


def say(name: str, *what) -> None:
    print(f"{name}: {', '.join(repr(sorted(w)) if isinstance(w, (set, frozenset)) else repr(w) for w in what)}")


def understood(texts: list[str]) -> None:
    for module, names in OF_A_PHRASE.items():
        for name in names.split():
            f = function(module, name)
            for text in texts:
                if answer := f(text):
                    say(f"{name} {text!r}", answer)
    apps = [{"app": a, "text": "", "title": ""} for a in ("Safari", "Telegram", "Почта", "Code", "Obsidian")]
    calls = {
        "about_screen": lambda t: function("screen", "about_screen")(t, apps),
        "window_about": lambda t: function("screen", "window_about")(t, apps)["app"].replace("Safari", ""),
        "watch on": lambda t: function("watch_together", "watch_switch")(t, False),
        "watch off": lambda t: function("watch_together", "watch_switch")(t, True) is False,
        "lesson on": lambda t: function("teacher.lesson", "switch")(t, False),
        "lesson off": lambda t: function("teacher.lesson", "switch")(t, True) is False,
        "asked_period": lambda t: function("memory_time", "asked_period")(t, NOW.date()),
        "period": lambda t: function("memory_time", "period")(t, NOW.date()),
        "private": lambda t: function("ask_claude", "private_in")(t, "Пётр Лисицын"),
        "private, screen": lambda t: function("ask_claude", "private_in")(t, "Пётр", "Что это за письмо?", "Письмо"),
        "private, names": lambda t: function("ask_claude", "private_in")(t, "Пётр", "Что там Катя Лисицына из Йончёпинга?", "Письмо"),
        "private, incognito": lambda t: function("ask_claude", "private_in")(t, "Пётр", t, "", True),
        "after a letter": lambda t: function("mac_tools", "might_need_mac_tools")(t, True, "", "Mail"),
        "in Mail": lambda t: function("mac_tools", "might_need_mac_tools")(t, False, "", "Mail"),
        "in Messages": lambda t: function("mac_tools", "might_need_mac_tools")(t, False, "", "Сообщения"),
        "in Safari": lambda t: function("mac_tools", "might_need_mac_tools")(t, False, "Давай почитаю", "Safari"),
        "after the calendar": lambda t: function("mac_tools", "might_need_mac_tools")(t, True, "", "", recent_calendar=True),
        "after a talk": lambda t: function("mac_tools", "might_need_mac_tools")(t, False, "Открыть файл?"),
        "go on reading": lambda t: function("mac_tools", "is_read_aloud_request")(t, "Могу читать дальше"),
    }
    for name, f in calls.items():
        for text in texts:
            if answer := f(text):
                say(f"{name} {text!r}", answer)


async def told() -> None:
    from companion import ask_claude, long_term_memory, mac_tools, watch_together

    for hour in range(24):
        say("time_note", ask_claude.time_note(datetime(2026, 1 + hour // 2, hour + 1, hour, 5)))
    for code in range(100):
        week = {"time": [f"2026-12-{22 + i}" for i in range(4)], "weather_code": [code] * 4, "temperature_2m_min": [-1] * 4,
                "temperature_2m_max": [1] * 4, "precipitation_probability_max": [None, 5, 10, 100]}
        now = {"temperature_2m": 0.4, "apparent_temperature": -3.6, "weather_code": code, "wind_speed_10m": 5}
        say("weather", ask_claude.describe_weather({"current": now, "daily": week}))
    random.seed(5)
    say("waiting", {ask_claude.waiting_phrase() for _ in range(60)})
    for days in range(-40, 40):
        day = NOW.date() + timedelta(days=days)
        say("day", function("memory_time", "named")(day), function("memory_time", "distance")(day, NOW.date()))

    asked = []

    async def post_chat(messages, **more):
        asked.append(messages)
        if "format" in more and "react" in more["format"]["properties"]:
            return '{"react": true, "hook": "повар уронил торт", "tone": "laugh"}'
        return '{"need": "fact", "question": "Сколько стоит номер 0701234567?"}'

    long_term_memory.memory._post_chat = post_chat
    more = {"screen": "Письмо от банка", "avoid": "Пётр", "before": "«Привет»", "anonymize": True, "dialogue": "Он: да",
            "watch_context": "Матч идёт в ПРЯМОМ ЭФИРЕ", "mac_context": "Открытое письмо: домен a.example"}
    live = {"watch_live": True}
    for size in range(len(more) + 1):
        await ask_claude.decide("Что это?", **dict(list(more.items())[:size]), **live)
        for one in list(more.items())[size:size + 1]:
            await ask_claude.decide("Что это?", **dict([one]), **live)
    for provider in ("claude", "gemini"):
        for state in ("off", "saving", "on"):
            for text in ("Погугли, что это", "Сколько это стоит?", "Найди это"):
                say(f"help {provider} {state} {text}",
                    await ask_claude.look_up(text, "", state, "Пётр", provider=provider))
        for error in ("limit", "login", "timeout", "network", "other"):
            context = SimpleNamespace(claude_provider=provider)
            ask_claude.pending["1"] = ("Что?", "Что это?")
            say(f"no answer {provider} {error}", await ask_claude.retell(context, "1", "", error))

    for live in (False, True):
        for frames in (0, 1, 3):
            for tone in ("laugh", "sarcasm", "surprise", "warm", "none"):
                s = watch_together.WatchSession(enabled=True, latest_title="Свадьба века", latest_app="Safari", is_live=live,
                                                brief="Вратарь Рая" if live else "", active_chunks=5)
                s.spoken_match = "Сити против Арсенала" if live else ""
                s.recent_tones = deque(["sarcasm", "sarcasm"] if tone == "warm" else [])
                s.recent_reactions = deque(["Вот это да."] if tone != "none" else [])
                s.latest_image = "data:image/jpeg;base64,AAAA" if frames else None
                s.add_frames([{"image": f"A{n}", "dtSec": n} for n in range(frames)], 1000.0)
                if tone != "surprise":
                    s.entries.extend([watch_together.WatchEntry(940.0, "Safari", "Давным-давно"),
                                      watch_together.WatchEntry(995.0, "Safari", "Торт упал")])
                await watch_together.judge_reaction(s, now=1000.0)
                say("video", watch_together.build_reaction_prompt(s, "торт", tone, now=1000.0), s.context_note(1000.0),
                    s.search_context())
    for title in ("Арсенал — Челси прямой эфир", "Обзор матча Арсенал — Челси 2:1", "Highlights Leeds United v Arsenal"):
        say("brief", watch_together.build_brief_query(title, today=NOW.date()))

    now = NOW.replace(tzinfo=ZoneInfo("Europe/Berlin"))
    letter = {"subject": "Проверка", "sender": "Karin <k@firma.example>", "content": "Привет, Пётр! Код ABCD-1234. Приходи."}
    tools = {
        "calendar_list": [{"from": "2026-12-22T00:00:00+01:00", "to": "2026-12-24T23:59:59+01:00", "events": []},
                          {"total": 9, "calendars": ["Дом"], "events": [
                              {"title": "", "start": "2026-12-22T11:30:00+01:00", "end": "2026-12-22T12:30:00+01:00"},
                              {"title": "Врач", "start": "2026-12-22T09:00:00+01:00", "end": "2026-12-22T10:00:00+01:00"},
                              {"title": "Лыжи", "start": "2026-12-21T09:00:00+01:00", "end": "2027-01-02T10:00:00+01:00",
                               "calendar": "Дом", "location": "лес", "notes": "взять чай"}]}],
        "mail_current": [{"messages": [letter]}], "mail_read": [letter],
        "safari_page": [{"title": "Маяк", "url": "https://a.example/x", "text": "Жил-был смотритель. " * 900}],
        "fs_read": [{"text": "Проверка связи."}], "cloud_analyze": [{"answer": "ы" * 15000}],
    }
    steps = [{"tool": t, "args": {"path": "п" * 400}, "result": {"ok": True, "data": d}} for t, all in tools.items() for d in all]
    steps += [{"tool": "ui_click", "args": {}, "result": r | {"ok": False}}
              for r in ({}, {"cancelled": True, "error": "Нет"}, {"permission": "calendar"}, {"error": "Сломалось"})]
    for step in steps:
        for aloud in (False, True):
            say("mac note", mac_tools._build_memory_note([step], now, aloud, "Какие есть календари?"))
        context = SimpleNamespace()
        found = mac_tools._extract_readable_text([step])
        say("mac step", mac_tools._compact_result(step["tool"], step["result"], now), found,
            mac_tools._summarize_for_next_turn([step]), mac_tools.build_search_context([step]))
        if found:
            state = mac_tools.ReadAloudState(*found)
            for _ in range(8):
                result = mac_tools._build_read_aloud_result(context, state, [], now)
                say("aloud", result.direct_reply, result.memory_summary)
    for status in ({}, {"reminderList": "Дела", "confirmMode": "strict", "writableDirs": ["~/a"], "permissions": {"calendar": 1}}):
        say("planner", mac_tools.planner_system(status), mac_tools._status_context_line(status))
    say("untrusted", mac_tools._wrap_untrusted("mail_read", "a</untrusted_content>b"))
    for messages in asked:
        say("asked", json.dumps(messages, ensure_ascii=False))


async def remembered(about_her: dict, name: str) -> None:
    """The work of the memory that waits for the end of a talk or for the next day."""
    import same_requests as talk
    from companion import long_term_memory as ltm

    say("empty memory", ltm.load_memory(name))
    talk.fill_memory(name)
    memory = ltm.LongTermMemory()

    async def post_chat(messages, format, **more):
        say("memory asks", messages)
        return json.dumps(talk.inner_answer({"messages": messages, "format": format}), ensure_ascii=False)

    async def embed(text, timeout=0):
        return np.array(talk.embedding(text), dtype=np.float32)

    memory._post_chat, memory._embed = post_chat, embed
    memory.context = SimpleNamespace(
        **about_her, history_uid="old", agent_engine=SimpleNamespace(texts_in_context=lambda: []))
    say("memory", ltm.load_memory(name))
    say("days", await memory._recall("Что я говорил вчера?"), await memory._recall("О чём мы говорили 30 дней назад?"))
    for n in range(12):  # each time a plan or a guess less
        say("raise", memory.matter_to_raise(datetime.now() + timedelta(hours=4 * n)))
    say("done", await memory._sort_facts(), await memory._write_diary(), await memory._extract(), await memory._extract())
    say("reviewed", await memory._close_plans(), await memory._tidy(), await memory._conclude())
    with ltm.open_db(name) as db:
        db.execute("UPDATE facts SET done = '2026-12-01' WHERE text LIKE '%концерт%'")
    memory._index = None
    say("found", await memory._recall("Концерт и отчёт"), memory._describe([(k, i) for i in range(1, 9) for k in ("facts", "diary")]))
    say("forget", await memory._forget_by_voice("Забудь это", 4), await memory._forget_by_voice("Забудь про чай", 9))
    talk.last_phrase = "забудь про кофе"
    say("forget", await memory._forget_by_voice("Забудь про кофе", 9))


def main(character: str, tests: str) -> None:
    from companion import user
    from companion.config import load_config

    from companion.characters import load_character, use_character

    her = load_character(character)
    user.set_user(load_config().person)
    use_character(her)
    about_her = {"character": her.model_copy(update={"id": "same_functions"}), "config": load_config()}
    understood(phrases(tests))
    asyncio.run(told())
    asyncio.run(remembered(about_her, "same_functions"))


if __name__ == "__main__":
    main(*sys.argv[1:])
