"""What the voice should not read: emotions in brackets, stage directions, emoji."""

import re
import unicodedata

_ASTERISKS = re.compile(r"\*+[^*\n]*\*+")


def _without(text: str, left: str, right: str) -> str:
    """The text outside of the brackets, which may stand inside of each other."""
    kept, depth = [], 0
    for char in text:
        if char == left:
            depth += 1
        elif char == right:
            depth = max(0, depth - 1)
        elif not depth:
            kept.append(char)
    return "".join(kept)


def _can_be_said(char: str) -> bool:
    """Letters, digits, punctuation and spaces."""
    return unicodedata.category(char)[0] in "LNP" or char.isspace()


def clean_for_voice(text: str) -> str:
    text = _ASTERISKS.sub("", text)
    for left, right in ("[]", "()", "<>"):
        text = _without(text, left, right)
    text = re.sub(r"\s+", " ", text).strip()
    text = unicodedata.normalize("NFKC", text)
    return "".join(filter(_can_be_said, text))
