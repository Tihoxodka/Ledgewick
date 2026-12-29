"""What the user has on the screen: the Mac app sends the visible windows with their text."""

import re

from . import language

MAX_CHARS = 4000


def _mentioned(app: str, text: str) -> bool:
    name = app.casefold()
    return bool(re.search(rf"\b{re.escape(name)}\b", text.casefold())) or any(
        key in name.split() and re.search(rf"\b(?:{words})", text, re.IGNORECASE)
        for key, words in language.words("screen.programs").items()
    )


def about_screen(text: str, windows: list[dict]) -> bool:
    """Whether the phrase is about what is on the screen."""
    return bool(language.pattern("screen.about").search(text)) or any(
        _mentioned(w["app"], text) for w in windows
    )


def window_about(text: str, windows: list[dict]) -> dict:
    """The window the phrase is about: the named program or the one in front."""
    return next((w for w in windows if _mentioned(w["app"], text)), windows[0])


def screen_note(text: str, windows: list[dict]) -> str:
    """Names of the visible windows and the text of the one the phrase is about."""
    if not windows:
        return ""
    window = window_about(text, windows)
    names = list(dict.fromkeys(w["app"] for w in windows))
    shown = window["text"][:MAX_CHARS]
    return language.note("screen", programs=", ".join(names), front=windows[0]["app"], program=window["app"], text=shown)
