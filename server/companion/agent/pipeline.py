"""From the pieces the model writes to whole sentences for the screen and the voice."""

from typing import AsyncIterator

from ..emotions import find_emotions
from ..utils.sentence_divider import SentenceDivider, SentenceWithTags, TagState
from ..utils.tts_preprocessor import clean_for_voice
from .types import Sentence


async def to_sentences(
    pieces: AsyncIterator[str], faster_first_response: bool = False
) -> AsyncIterator[Sentence]:
    divider = SentenceDivider(
        faster_first_response=faster_first_response, valid_tags=["think"]
    )
    async for found in divider.process_stream(pieces):
        yield _sentence(found)


def _sentence(found: SentenceWithTags) -> Sentence:
    for tag in found.tags:
        # Thoughts of the model are shown in parentheses and not spoken
        if tag.state == TagState.START:
            return Sentence("(", "")
        if tag.state == TagState.END:
            return Sentence(")", "")
    thought = any(tag.name == "think" for tag in found.tags)
    return Sentence(
        text=found.text,
        tts_text="" if thought else clean_for_voice(found.text),
        emotions=find_emotions(found.text),
    )
