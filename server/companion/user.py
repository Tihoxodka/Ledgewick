"""The person the companion talks with. One server has one."""

import re
from zoneinfo import ZoneInfo

from . import language
from .config import Person

profile = Person()


def set_user(person: Person) -> None:
    global profile
    profile = person
    language.use_language(person.language)


def name() -> str:
    """How she calls the person."""
    return profile.name or language.note("nameless")


def signature() -> str:
    """How the person signs a letter. Empty if the name is not known: a letter must not be signed "friend"."""
    return profile.signature or profile.name


def time_zone() -> ZoneInfo | None:
    """None: the clock of this computer"""
    return ZoneInfo(profile.time_zone) if profile.time_zone else None


def _towns(names: tuple[str, ...]) -> re.Pattern:
    either = "|".join(map(language.rules().any_case, names))
    return re.compile(rf"(?i)\b(?:{either})\b" if names else r"(?!)")


def home_names() -> tuple[str, ...]:
    """The home town as it is written and as speech recognition hears it."""
    home = profile.home_town
    return tuple(filter(None, (home.name, home.local, *home.heard_as)))


def home_town_in(text: str) -> list[str]:
    return [m[0] for m in _towns(home_names()).finditer(text)]


def is_home(place: str) -> bool:
    return bool(_towns(home_names()).fullmatch(place.strip()))
