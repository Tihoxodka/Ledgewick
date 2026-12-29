"""What goes into the agent and what comes out of it."""

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Turn:
    """What the user said, with everything that came with it."""

    text: str
    images: list[str] = field(default_factory=list)  # data: addresses
    # event: not his words but what happened, told to her in words
    # skip_memory: it is not his phrase, do not keep it in the talk
    # memory_note: what to add to the request, next to the end
    # reply: she knows it already, the model is not asked
    # memory_reply: what to remember instead of that reply
    # waiting: the reply only says that the real one will come
    # opening: spoken first, the model goes on from there
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class Sentence:
    """A piece of the reply for the screen and for the voice."""

    text: str
    tts_text: str
    emotions: list[str] = field(default_factory=list)
