"""The emotions she can show. The model writes them as [joy], the app plays them."""

import re

EMOTIONS = (
    "neutral",
    "joy",
    "smirk",
    "surprise",
    "sadness",
    "anger",
    "fear",
    "disgust",
)
KEYWORDS = " ".join(f"[{name}]," for name in EMOTIONS)  # for the prompt
_KEYWORD = re.compile(rf"\[({'|'.join(EMOTIONS)})\]", re.IGNORECASE)


def find_emotions(text: str) -> list[str]:
    return [name.lower() for name in _KEYWORD.findall(text)]
