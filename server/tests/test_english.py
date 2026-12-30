"""The English pack and its rules, and changing the language while the server runs."""

import asyncio
from contextlib import contextmanager
from datetime import date, datetime, timedelta
import inspect
from pathlib import Path
import re
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

import httpx
from companion import catalog, characters, config, language, language_change, mac_tools, user
from companion.config import HomeTown, Person, config_for
from companion.language_change import LanguageChange, Wish, translated
from companion.languages import en
from companion.teacher.lesson import switch

from .test_companion import HOME, told_about_days  # and with it the Russian person whom the other tests know

TODAY = date(2026, 12, 22)
ANN = Person(name="Ann", language="en", in_country="in Sweden", home_town=HomeTown(name="Uppsala", local="Uppsala", country="SE"))


@contextmanager
def english(person: Person = ANN):
    mine = user.profile
    user.set_user(person)
    try:
        yield
    finally:
        user.set_user(mine)


def test_numbers_become_english_words():
    for written, said in {
        "The meeting is at 15:00.": "The meeting is at three p.m.",
        "It starts at 3 p.m. Bring tea.": "It starts at three p.m. Bring tea.",
        "Wake me at 07:05, not at 9:30.": "Wake me at seven oh five a.m., not at nine thirty.",
        "It is 6:25 PM now.": "It is six twenty-five p.m. now.",
        "12:00 or 00:00?": "noon or midnight?",
        "Christmas is on 24 December 2026.": "Christmas is on the twenty-fourth of December twenty twenty-six.",
        "On 24-26 December and Dec 5th.": "On the twenty-fourth to twenty-sixth of December and December fifth.",
        "It costs $5.50, €1 or 1,249.50 kr.": "It costs five dollars and fifty cents, one euro or one thousand two hundred and forty-nine kronor and fifty öre.",
        "You owe 5 120 kr.": "You owe five thousand one hundred and twenty kronor.",
        "It's -5°C, wind 3 m/s, 80%.": "It's minus five degrees Celsius, wind three metres a second, eighty percent.",
        "A 5 km run in 25 min.": "A five kilometre run in twenty-five minutes.",
        "The code 4821 works.": "The code four eight two one works.",
        "He won 3:2 in 1999.": "He won three to two in nineteen ninety-nine.",
        "macOS 26.3 and the iPhone 17 Pro.": "macOS twenty-six point three and the iPhone seventeen Pro.",
        "May I? You may.": "May I? You may.",
    }.items():
        assert en.say_numbers(written) == said, written
    assert en.dictated("my number is seven three five five zero ok") == ["seven three five five zero"]
    assert en.dictated("there were five or six") == []
    assert en.numbers_in("at 15:00 on the 4th of March") == en.numbers_in("at 3 PM on March 4")


def test_calendar_keeps_the_capitals():
    now = datetime(2026, 12, 22, 18, 0).astimezone()
    events = [{"title": "Exam", "start": "2026-12-23T10:00:00", "end": "2026-12-23T12:00:00"}]
    with english():
        told = mac_tools._agenda({"events": events, "total": 1}, now)
    assert told.startswith("Tomorrow, Wednesday 23 December:\n- 10:00–12:00: «Exam»"), told


def test_planner_gets_the_dates_of_weekdays():
    with english():
        for n in range(7):  # every weekday as today, over the turn of the year
            now = datetime(2026, 12, 26, 9) + timedelta(days=n)
            told = told_about_days("Put a meeting with Oleg on Friday at three", now)
            ahead, behind = told.partition("Ahead")[2].split("Behind")
            assert ("Friday: 2027-01-08" if n == 6 else "Friday: 2027-01-01") in ahead, now  # on a Friday it is a week away
            assert "Friday: 2026-12-25" in behind, now
            assert "has already been" not in told
        now = datetime(2027, 1, 3, 12)
        for text, days in {
            "What was in my calendar on Friday?": "2027-01-01",
            "What was in my calendar last Wednesday?": "2026-12-30",
            "What was in my calendar last week?": "2026-12-21 — 2026-12-27",
        }.items():
            assert f"a past one: {days}." in told_about_days(text, now), text
        assert "a past one" not in told_about_days("What do I have on Friday?", now)


def test_days_a_question_is_about():
    def days(first: int, last: int | None = None):
        return TODAY - timedelta(first), TODAY - timedelta(first if last is None else last)

    for asked, period in {
        "What did we talk about yesterday?": days(1),
        "What did I say on Friday?": days(4),
        "did I mention it two days ago?": days(2),
        "what did we discuss last week": days(8, 2),
        "What happened on December 5th?": days(17),
        "what did I tell you in October?": (date(2026, 10, 1), date(2026, 10, 31)),
        "yesterday I went to the cinema": None,
        "what do I have tomorrow?": None,
    }.items():
        assert en.asked_period(asked, TODAY) == period, asked
    assert [en.distance(TODAY + timedelta(n), TODAY) for n in (-3, -1, 0, 1, 9)] == ["3 days ago", "yesterday", "today", "tomorrow", "in 9 days"]


def test_languages_of_letters():
    for text, of in {
        "Hi Anna, thank you for the letter, it is on the way to you.": "en",
        "Hej Anna, tack för ditt brev, det är på väg till dig och kommer snart.": "sv",
        "Привет, как дела": "ru",
        "Hello!": "en",
    }.items():
        assert en.language_of(text) == of and en.is_own_text(text) == (of == "en"), text


def test_private_things_stay_at_home():
    screen = "Hi Anna, this is Björn Lindqvist from Acme Bygg AB. Invoice 88213, 5 120 kr. HMRC. Best regards, Maria"
    with english():
        for harmless in (
            "What is a simple assessment in a letter from HMRC?", "How much does an iPhone 17 Pro cost in Sweden?", "Who won the 2022 World Cup?",
            "When was the Battle of Hastings in 1066?", "How do I fix error code 0x80070057 in Windows?", "What is 123456 * 789?",
            "What did Marie Curie discover?", "What are the opening hours of IKEA on 24 December 2026?",
        ):
            assert en.private_in(harmless, "Ann") == [], harmless
        for question, private in {
            "Does Ann Petrov owe tax?": "Petrov", "Write to anna.berg@example.com": "anna.berg@example.com", "My password is hunter22": "hunter22",
            "the code is 483 921": "483 921", "Who lives at 12 Elm Grove Road?": "12 Elm Grove Road", "Call +46 70 123 45 67": "+46 70 123 45 67",
            "my card 4111 1111 1111 1111": "4111 1111 1111 1111", "personnummer 811218-9876": "811218-9876",
            "number seven three five five zero": "seven three five five zero", "Is SW1A 1AA far?": "SW1A 1AA",
        }.items():
            assert private in en.private_in(question, "Ann Petrov"), question
        # A name that is an ordinary word too, and one that sounds like an article
        assert en.private_in("Will it rain, and will Will Rose need a rose?", "Will Rose") == ["Will", "Rose"]
        assert en.private_in("What is an annual fee?", "Ann") == [] and en.private_in("why is ann late", "Ann") == ["ann"]
        # From a window go only words the person has said, and names that everybody knows
        assert en.private_in("Who is Björn Lindqvist from Acme Bygg?", "Ann", "who is this", screen) == ["Björn", "Lindqvist", "Acme", "Bygg"]
        assert en.private_in("What does Maria want?", "Ann", "what does she want", screen) == ["Maria"]
        assert en.private_in("What is a simple assessment in a letter from HMRC?", "Ann", "what do I do with this", screen) == []
        # In incognito nothing may point at the person
        assert en.private_in("How do I tell my wife Anna the truth?", "Ann", anonymize=True) == ["I", "my", "Anna"]
        assert en.private_in("Best bars in Uppsala?", "Ann", anonymize=True) == ["Uppsala"]
        assert en.private_in("Is I-95 closed in the US?", "Ann", anonymize=True) == []
    assert en.is_underspecified("Find information about them") and not en.is_underspecified("What is the capital of France?")


def test_what_the_words_mean():
    def means(path: str, yes: list[str], no: list[str], whole=False, **values):
        pattern = language.pattern(path, **values)
        for text in yes + no:
            assert bool((pattern.fullmatch if whole else pattern.search)(text)) == (text in yes), (path, text)

    with english():
        means("mac.may-need", ["Remind me to buy milk", "What do I have tomorrow?", "Any new letters?", "Is there a message from the dentist?", "Open the file"],
              ["How are you?", "I am tired today", "Tell me a joke"], her="Milla")
        means("mac.expense", ["I spent a lot", "Log this expense", "Put it in Flowly"], ["I am tired", "It is expensive"])
        means("mac.paid", ["I bought bread", "Paid for petrol"], ["I am tired", "A costume"])
        means("mac.says-amount", ["12.50", "twenty-five", "a hundred", "ten bucks"], ["a lot", "some money"])
        means("search.asking", ["What is the news?", "how much is a flight to Rome", "look it up"], ["I like tea.", "Good night"])
        means("search.small-talk", ["How are you?", "Can you hear me?", "And you?", "What do you think?"], ["How are you made?", "What do you think about the war in 1812?"])
        means("mac.go-ahead", ["Yes, please", "go ahead!"], ["yes but later", "no"])
        means("video.start", ["Let's watch a video together", "turn on watch together"], ["I watched a video"])
        means("memory.forget", ["Please forget what I said", "Don't remember this", "Delete it from your memory"], ["Don't forget the milk", "I forget everything"])
        # The lesson explains Swedish in Russian, so there is none in English
        assert switch("Let's start the Swedish lesson", on=False) is None
        assert not language.rules().LESSON and en.warn_without_names() in (True, False)
    assert language.rules().LESSON and switch("Включи учителя шведского.", on=False)


def test_every_language_has_ears_and_a_voice():
    models = catalog.load()
    for id in language.available():
        now = config_for(Person(language=id))
        for role in language_change.ROLES:
            [best] = models.best(role, 0, id)
            assert best.speaks(id) and best.used(now.model_dump()), (id, role)
    assert (config_for(Person(language="en")).tts_config.engine, config_for(Person()).tts_config.engine) == ("kokoro", "silero")


def test_the_ready_companion_speaks_the_language():
    assert "Companion" == characters.load_character("default", "en").name
    assert not any("а" <= c <= "я" for c in characters.load_character("default", "en").usual.lower())
    with english():
        ready = language.current().character
        assert [manner["id"] for manner in ready["manner"]] and all(one["title"] for one in ready["ready"])


def test_the_language_is_changed_while_the_server_runs():
    """Its ears and voice come first. What the person says about themselves during the download is not lost."""
    mine, downloaded, reconnected = user.profile, [], []
    context = SimpleNamespace(
        config=config_for(mine), character=characters.load_character("default", "ru"), asr_engine="russian ears",
        use=lambda character, person: context.__dict__.update(character=character),
    )
    problem = None

    def download(model, say):
        if problem:
            raise problem
        say("5 of 10 MB")
        downloaded.append((model.role, change.state()["progress"]))
        context.config = context.config.model_copy(update={"person": context.config.person.model_copy(update={"signature": "Ann"})})

    async def reconnect():
        reconnected.append(True)

    change = LanguageChange(context, reconnect)

    async def ask(wish: Wish) -> tuple[dict, dict]:
        first = change.ask(wish)
        if change._task:
            await change._task
        return first, change.state()

    with tempfile.TemporaryDirectory() as folder, patch.multiple(
        language_change, PROFILE=Path(folder) / "profile.yaml", SpeechRecognizer=lambda **settings: settings["model_type"] if "model_type" in settings else settings["kind"],
        missing=lambda config: [m for m in catalog.load().models if m.role in language_change.ROLES and m.used(config.model_dump())],
    ), patch.object(catalog, "download", download), patch.object(characters, "has_own", lambda: False), patch.object(config, "PRIVATE", Path(folder)):
        try:
            assert change.state()["available"].keys() == {*language.available()} and change.state()["available"]["en"] > 100
            assert asyncio.run(ask(Wish(language="ru")))[0]["busy"] is False, "it speaks Russian already"
            problem = httpx.ConnectError("no")
            _, after = asyncio.run(ask(Wish(language="en")))
            assert (after["language"], after["problem"], context.asr_engine, reconnected) == ("ru", "no-internet", "russian ears", [])
            problem = None
            first, after = asyncio.run(ask(Wish(language="en", country="Netherlands")))
            assert first["busy"] and first["wanted"] == "en" and [role for role, _ in downloaded] == ["hearing", "voice"]
            assert downloaded[0][1] == "5 of 10 MB"
            assert (after["language"], after["busy"], reconnected) == ("en", False, [True]) and "problem" not in after
            person = context.config.person
            assert (person.signature, person.in_country, person.home_town.name) == ("Ann", "in the Netherlands", HOME.local)
            assert config.read_yaml(language_change.PROFILE).keys() == {"language", "home_town", "in_country"}
            assert context.asr_engine == "nemo-transducer" and language.current().id == "en" and "а" not in context.character.usual
        finally:
            user.set_user(mine)
    assert translated(mine, Wish(language="en")).in_country == ""


if __name__ == "__main__":
    for name, test in [*globals().items()]:
        if name.startswith("test_") and inspect.isfunction(test):
            test()
            print("ok", name)


def test_an_app_on_linux_gets_the_words_of_linux():
    """The texts are written for a Mac. A connection from Linux gets others, and beside it a Mac still gets its own."""
    of_mac = re.compile(r"Safari|Finder|TextEdit|Apple Mail|macOS|\bMac\b|iMessage")

    async def app(system: str) -> tuple[str, bool]:
        language.use_system(system)
        await asyncio.sleep(0)  # the others connect meanwhile
        return mac_tools.planner_system({"reminderList": "Things"}), mac_tools.might_need_mac_tools("Разбери, что они хотят", front_app="Mozilla Thunderbird")

    async def together():
        return await asyncio.gather(app(""), app("linux"), app("windows"))

    before = mac_tools.planner_system({"reminderList": "Things"})
    (mac, _), (linux, reads_mail), (other, _) = asyncio.run(together())
    assert mac == other == before and of_mac.search(mac)
    assert not of_mac.search(linux) and "messages_search" not in linux and reads_mail
    for id in language.available():
        there = language.Language(id, system=language.LINUX)
        for texts in (there.events, there.notes):
            assert not re.search(r"Safari|Finder|TextEdit|Apple Mail|macOS", str(texts)), id
        assert there.words == language.Language(id).words, "the person may name any program"


def test_the_programs_of_linux_are_the_same_in_the_helper():
    helper = (Path(__file__).parents[2] / "apps/desktop/native/linux/programs.py").read_text("utf8")
    for name, here in (("BROWSERS", mac_tools.LINUX_BROWSERS), ("MAILERS", mac_tools.LINUX_MAIL)):
        assert f'"{here.pattern}"' in re.search(rf"^{name} = .*$", helper, re.M)[0]
    actions = mac_tools.STEP_SCHEMA["properties"]["action"]["enum"]
    assert mac_tools.STEP_SCHEMA_LINUX["properties"]["action"]["enum"] == [a for a in actions if a != "messages_search"]
