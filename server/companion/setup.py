"""The window of the first start: the app shows it, the server keeps the answers and uses them at once.

Everything goes to private/, which git ignores: profile.yaml, character/, my_names.txt.
"""

from functools import cache
import os
import socket
import subprocess
import sys
from typing import Awaitable, Callable, Literal
from zoneinfo import available_timezones

from fastapi import APIRouter
from pydantic import BaseModel, Field, field_validator

from . import characters, language, user
from .characters import OWN, Character
from .config import PRIVATE, PROFILE, SERVER, VERSION, Person, write_private, write_yaml
from .env import use_local_time
from .long_term_memory import active_facts_count, tell_about
from .service_context import ServiceContext

NAMES = "my_names.txt"
LONGEST_TEXT = 20_000


class CharacterAnswers(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    gender: Literal["female", "male"] = "female"
    kind: str = Field("", max_length=60)
    forms: dict[str, str] = {}
    latin_name: str = Field("", max_length=60)
    heard_as: list[str] = []
    manner: dict[str, str] = {}
    interests: str = Field("", max_length=LONGEST_TEXT)
    avoid: str = Field("", max_length=LONGEST_TEXT)
    usual: str = Field(min_length=1, max_length=LONGEST_TEXT)
    incognito: str = Field("", max_length=LONGEST_TEXT)

    @field_validator("kind")
    @classmethod
    def one_line(cls, text: str) -> str:
        return " ".join(text.split())

    @field_validator("name", "usual")
    @classmethod
    def not_blank(cls, text: str) -> str:
        if not text.strip():
            raise ValueError("empty")
        return text.strip()


class Answers(BaseModel):
    character: CharacterAnswers
    person: Person
    # Names that never leave in a question to the search, in every alphabet
    private_names: list[str] = []
    # Lines about the person for the memory
    about: list[str] = []

    @field_validator("person")
    @classmethod
    def known_zone(cls, person: Person) -> Person:
        if person.time_zone and person.time_zone not in available_timezones():
            raise ValueError(f"unknown time zone: {person.time_zone}")
        return person


class Question(BaseModel):
    name: str = Field("", max_length=60)
    country: str = Field("", max_length=60)


def is_set_up() -> bool:
    return characters.has_own() and PROFILE.exists()


def _private_names() -> list[str]:
    file = PRIVATE / NAMES
    return file.read_text("utf-8-sig").split() if file.exists() else []


@cache
def _computer() -> str:
    """One server may have several addresses, by this name the app sees that they are one."""
    if sys.platform == "darwin":  # there the name of the host is whatever the network has given
        said = subprocess.run(["scutil", "--get", "ComputerName"], capture_output=True, text=True)
        return said.stdout.strip() or socket.gethostname()
    return socket.gethostname()


def installed() -> str:
    """Who has put it here: the app may update only its own servers. The names of the folders are those of server-installer.ts"""
    if os.environ.get("LEDGEWICK_DOCKER"):
        return "docker"
    own = SERVER.parent.name in ("ledgewick-server", "millina-server", "Ledgewick Server", "Millina Server")
    return "app" if own and not (SERVER.parent / ".git").exists() else "hand"


def state(character: Character) -> dict:
    """What the window starts with. Before the first time nothing is known about the companion: the person decides."""
    pack, own = language.current().character, characters.has_own()
    hers = character.model_dump(include=set(CharacterAnswers.model_fields))
    if not own:
        hers = CharacterAnswers.model_construct(name="", gender="", usual="").model_dump()
    hers |= {name: hers[name].strip() for name in ("usual", "incognito")}
    return {
        "set_up": is_set_up(),
        "computer": _computer(),
        "version": VERSION,
        "installed": installed(),
        "character": hers,
        "person": user.profile.model_dump(),
        "private_names": _private_names(),
        "facts": active_facts_count(character.id),
        "ready": pack["ready"],
        "manner": [
            {**manner, "options": [{"id": o["id"], "title": o["title"]} for o in manner["options"]]}
            for manner in pack["manner"]
        ],
    }


def keep(answers: Answers, now: Character) -> Character:
    """Write the answers down. The id stays, and with it the memory."""
    hers = answers.character
    about = hers.model_dump(exclude={"usual", "incognito"})
    write_private(OWN / "usual.md", f"{hers.usual}\n")
    write_private(OWN / "incognito.md", f"{hers.incognito.strip()}\n" if hers.incognito.strip() else "")
    write_private(PRIVATE / NAMES, "".join(f"{name}\n" for name in dict.fromkeys(answers.private_names)))
    write_yaml(PROFILE, answers.person.model_dump())
    # Last: with this file the first start is over
    speaker = now.speaker if hers.gender == now.gender else ""  # the voice of a woman is not for a man
    write_yaml(OWN / "character.yaml", {"id": now.id, **about, "speaker": speaker})
    return characters.load_character()


def init_setup_routes(context: ServiceContext, reconnect: Callable[[], Awaitable[None]]) -> APIRouter:
    """reconnect: ask every app to connect again, then its talk starts with the new character."""
    router = APIRouter()

    @router.get("/setup")
    def start() -> dict:
        return state(context.character)

    @router.post("/setup/suggest")
    def suggest(question: Question) -> dict:
        """Name forms and "in Sweden" while the person is still writing."""
        rules, name = language.rules(), question.name.strip()
        return {"forms": rules.name_cases(name), "latin": rules.in_latin(name), "in_country": rules.in_country(question.country.strip())}

    @router.post("/setup")
    async def finish(answers: Answers) -> dict:
        # The language is changed by language_change.py, with its ears and its voice
        answers.person.language = user.profile.language
        character = keep(answers, context.character)
        use_local_time(answers.person.time_zone)
        user.set_user(answers.person)
        context.use(character, answers.person)
        added = tell_about(character.id, answers.about)
        await reconnect()
        return {"ok": True, "facts_added": added}

    return router
