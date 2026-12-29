"""Who the companion is: packs/characters/<name>, a folder with character.yaml, usual.md and maybe incognito.md.

The one the person made in the window of the first start is in private/character, see setup.py.
"""

from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from . import language, user
from .config import PRIVATE, read_yaml
from .language import PACKS

CHARACTERS = PACKS / "characters"
OWN = PRIVATE / "character"
# How she works, whatever her character is: prompts/rules-<name>.txt. A text may have a place for each, {mac}, or a part of
# its own under the same heading. Else the rule is added, so that a new character cannot break the work
RULES_BEFORE = ("identity",)
RULES_AFTER = ("emergency", "mac", "reading", "speaking")
USUAL_LENGTH = "usual"


class Character(BaseModel):
    # The memory is bound to this id: another one starts from nothing
    id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    # In which gender the companion speaks of itself. In the texts of the packs: {she|he|it}
    gender: Literal["female", "male", "neutral"] = "female"
    kind: str = ""  # who it is if not a human: a dog, a robot
    # The name in "write (to) ..." and "a talk (with) ...", for languages with cases
    forms: dict[str, str] = {}
    latin_name: str = ""
    heard_as: list[str] = []  # how speech recognition writes the name
    speaker: str = ""  # of the server's voice, empty: the one in the settings
    usual: str = Field(min_length=1)
    # Used in incognito instead of the usual text. Empty: the same character
    incognito: str = ""
    # Chosen in the window of the first start and added to the usual text: {address: informal}, see character.yaml of the
    # language. What is not here is as the text says
    manner: dict[str, str] = {}
    interests: str = ""
    avoid: str = ""

    def text(self, incognito: bool) -> str:
        """The character for the model, with the names and the working rules in their places."""
        own = incognito and self.incognito.strip()
        text = with_rules(self.incognito if own else self.usual + self._chosen())
        length = "" if own else self.manner.get("length", "")
        for field, value in {
            "{length}": manner_text("length", length) or manner_text("length", USUAL_LENGTH),
            "{being}": self.being(),
            "{character}": self.name,
            "{user}": user.name(),
            "{emergency}": emergency(),
            "{done}": language.note("done"),
        }.items():
            text = text.replace(field, value)
        return text

    def being(self) -> str:
        """Who it is, for the model: a woman, a man, neither or not a human."""
        return language.note("being.other", kind=self.kind) if self.kind else language.note("being.person")

    def _chosen(self) -> str:
        """The answers from the window of the first start as parts of the text."""
        manner = [manner_text(id, choice) for id, choice in self.manner.items() if id != "length"]
        parts = {
            "manner": "\n".join(f"- {line}" for line in manner if line),
            "interests": self.interests.strip(),
            "avoid": self.avoid.strip(),
        }
        headings = language.current().character["sections"]
        return "".join(f"\n\n{headings[part]}\n{text}" for part, text in parts.items() if text)

    def called(self) -> str:
        """A pattern of the name as it is written and as it is heard."""
        return "|".join(language.rules().any_case(name) for name in dict.fromkeys((self.name, *self.heard_as)))


def manner_text(id: str, choice: str) -> str:
    """The line for the model. Nothing if the language does not have such a choice."""
    for manner in language.current().character["manner"]:
        if manner["id"] == id:
            return next((option["text"] for option in manner["options"] if option["id"] == choice), "")
    return ""


def with_rules(text: str) -> str:
    """The text with the working rules: each in its place or, if there is none, at the beginning or at the end."""

    def missing(rule: str) -> bool:
        heading = next(line for line in rules[rule].splitlines() if line.startswith("## "))
        return f"{{{rule}}}" not in text and heading not in text.splitlines()

    rules = {rule: language.prompt_as_it_is(f"rules-{rule}") for rule in (*RULES_BEFORE, *RULES_AFTER)}
    before = [f"{{{rule}}}" for rule in RULES_BEFORE if missing(rule)]
    after = [f"{{{rule}}}" for rule in RULES_AFTER if missing(rule)]
    if before or after:
        # The rule of an emergency has a heading of its own only when it is added
        after = [rules["emergency"] if rule == "{emergency}" else rule for rule in after]
        text = "\n".join([*before, "\n\n".join([text.strip(), *after])]) + "\n"
    for rule in rules.keys() - {"emergency"}:
        text = text.replace(f"{{{rule}}}", rules[rule])
    return text


def emergency() -> str:
    number = user.profile.emergency_number
    words = language.rules().say_numbers(number)
    return language.prompt(
        "emergency",
        whom=user.profile.pronoun or "the user",
        number=number if words == number else f"{number} ({words})",
    )


def load_character(name: str = "", talk: str = "") -> Character:
    """Without a name: the one the person made, and if there is none, the default one. `talk`: the language of the talk."""
    if not name and has_own():
        return _read(OWN)
    folder = CHARACTERS / (name or "default")
    if not (folder / "character.yaml").exists():
        known = ", ".join(sorted(f.parent.name for f in CHARACTERS.glob("*/character.yaml")))
        raise FileNotFoundError(f"There is no character {name!r} in {CHARACTERS}, there are: {known}")
    return _read(folder, talk)


def has_own() -> bool:
    return (OWN / "character.yaml").exists()


def _read(folder: Path, talk: str = "") -> Character:
    """What a folder has for this language goes over the rest: character.en.yaml, usual.en.md."""
    texts = {part: _text(folder / f"{part}.{talk}.md") or _text(folder / f"{part}.md") for part in ("usual", "incognito")}
    own = folder / f"character.{talk}.yaml"
    return Character(**read_yaml(folder / "character.yaml") | (read_yaml(own) if own.exists() else {}), **texts)


def _text(file: Path) -> str:
    return file.read_text("utf8") if file.exists() else ""


_current: Character | None = None


def use_character(character: Character) -> None:
    global _current
    _current = character
    language.use_language(gender=character.gender)


def current() -> Character:
    if _current is None:
        raise RuntimeError("The character is not chosen yet, see use_character")
    return _current
