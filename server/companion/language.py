"""The language of the talk: packs/languages/<id> with everything written in it, companion/languages/<id> with its rules.

- events.yaml   how each event is told to the character, see events.py
- notes.yaml    short texts: what the server adds to a request, what she says by herself
- prompts/      long texts for the model
- words.yaml    patterns: what the words of the person mean
- character.yaml  what the window of the first start offers for the character, see characters.py
- linux.json    what these texts say when the app runs on Linux: they are written for a Mac

A {name} in them is a value the code puts in. {she|he|it} is one of its forms: of a companion that speaks of itself in the
feminine, in the masculine or as neither. A text without the third form has the second one there: in Russian the word «компаньон» is masculine.
"""

from contextvars import ContextVar
from functools import cached_property
import json
import re

import yaml

from .config import SERVER
from .languages import rules_of

PACKS = SERVER.parent / "packs"
_FIELD = re.compile(r"\{([a-z_]\w*)\}")  # and not \d{4}
_FORMS = re.compile(r'\{([^{}|"\n]*)\|([^{}|"\n]*)(?:\|([^{}|"\n]*))?\}')  # and not JSON in a prompt
FEMALE, MALE, NEUTRAL = "female", "male", "neutral"
MAC, LINUX = "mac", "linux"


def fill(text: str, /, **values: object) -> str:
    """Puts the values in place of {names}, all at once: a value may hold braces of its own."""
    return _FIELD.sub(lambda m: str(values[m[1]]), text)


def in_gender(text: str, gender: str) -> str:
    """The text with the forms of this gender."""

    def form(m: re.Match) -> str:
        if gender == NEUTRAL and m[3] is not None:
            return m[3]
        return m[1 if gender == FEMALE else 2]

    return _FORMS.sub(form, text)


class Language:
    def __init__(self, id: str, gender: str = FEMALE, system: str = MAC):
        self.id, self.gender, self.system = id, gender, system
        self.folder = PACKS / "languages" / id
        self.other_words = [
            (re.compile(of_mac, re.MULTILINE), other)
            for of_mac, other in (json.loads((self.folder / f"{system}.json").read_text("utf8"))["replace"] if system != MAC else [])
        ]
        self.events, self.notes = (yaml.safe_load(self.read(f"{part}.yaml")) for part in ("events", "notes"))
        # The person may say "Safari" on any system
        self.words = yaml.safe_load(in_gender((self.folder / "words.yaml").read_text("utf8"), gender))
        # With all forms: the window of the first start shows it before the choice is made
        self.character = yaml.safe_load((self.folder / "character.yaml").read_text("utf8"))
        self.rules = rules_of(id)
        self.prompts: dict[str, str] = {}
        self.patterns: dict[tuple, re.Pattern] = {}

    def read(self, file: str) -> str:
        text = (self.folder / file).read_text("utf8")
        for of_mac, other in self.other_words:
            text = of_mac.sub(other, text)
        return in_gender(text, self.gender)

    @cached_property
    def on_linux(self) -> "Language":
        return Language(self.id, self.gender, LINUX)


def available() -> list[str]:
    """The languages that have a pack."""
    return sorted(notes.parent.name for notes in (PACKS / "languages").glob("*/notes.yaml"))


_current: Language | None = None
# Of the app that talks now. Every connection is a task of its own, and what it starts goes on with the same
_system: ContextVar[str] = ContextVar("system", default=MAC)


def use_system(name: str) -> None:
    """The system of the app that has just connected."""
    _system.set(LINUX if name == LINUX else MAC)


def on_linux() -> bool:
    return _system.get() == LINUX


def use_language(id: str = "", gender: str = "") -> None:
    """The language of the person and the gender of the companion. What is not named stays."""
    global _current
    id = id or _current.id
    gender = gender or (_current.gender if _current else FEMALE)
    if _current is None or (_current.id, _current.gender) != (id, gender):
        _current = Language(id, gender)


def current() -> Language:
    if _current is None:
        raise RuntimeError("The language is not chosen yet, see user.set_user")
    return _current.on_linux if on_linux() else _current


def rules():
    """The functions of companion/languages/<id>."""
    return current().rules


def _at(tree: dict, path: str):
    for key in path.split("."):
        tree = tree[key]
    return tree


def note(path: str, /, **values: object):
    """A text of notes.yaml: note("memory.today", day=...). A list or a dictionary comes as it is."""
    text = _at(current().notes, path)
    return fill(text, **values) if isinstance(text, str) else text


def prompt(name: str, /, **values: object) -> str:
    """prompts/<name>.txt without the end of the last line."""
    return fill(prompt_as_it_is(name), **values)


def prompt_as_it_is(name: str) -> str:
    """The same with its {names} left in place."""
    texts = current().prompts
    if name not in texts:
        texts[name] = current().read(f"prompts/{name}.txt").removesuffix("\n")
    return texts[name]


def words(path: str):
    """Words of words.yaml that are not a pattern."""
    return _at(current().words, path)


def pattern(path: str, /, **values: str) -> re.Pattern:
    """A pattern of words.yaml, in any case of letters. Its pieces are joined as they are."""
    known, key = current().patterns, (path, *values.items())
    if key not in known:
        source = _at(current().words, path)
        source = source if isinstance(source, str) else "".join(source)
        known[key] = re.compile(fill(source, **values), re.IGNORECASE)
    return known[key]
