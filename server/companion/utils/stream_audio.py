import base64
from pathlib import Path

from ..agent.types import Sentence


def audio_message(sentence: Sentence, path: str | None = None) -> dict:
    """A sentence for the app: its text, the emotions and the voice if there is one."""
    return {
        "type": "audio",
        "audio": base64.b64encode(Path(path).read_bytes()).decode() if path else None,
        "display_text": {"text": sentence.text},
        "actions": {"expressions": sentence.emotions} if sentence.emotions else None,
    }
