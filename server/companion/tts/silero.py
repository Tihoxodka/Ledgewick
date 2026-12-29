"""The Russian voice Silero v5, on the processor.

Models: https://models.silero.ai/models/tts/ru/ (e.g. v5_6_ru.pt). Stress marks and
homographs are resolved by the model itself.
"""

import re
import threading

import soundfile as sf
import torch
from loguru import logger

from .. import language, user
from ..languages.ru import say_numbers
from ..languages.ru.morph import forms
from .base import Voice

SAMPLE_RATE = 48000


def for_silero(text: str) -> str:
    """Silero silently drops digits, so they become words. Names it stresses wrongly get its own mark, a plus."""
    text = say_numbers(text)
    for name in user.profile.stressed_names:
        at, bare = name.index("+"), name.replace("+", "")
        any_first = f"[{bare[0].upper()}{bare[0].lower()}]{forms(bare)[1:]}"
        text = re.sub(rf"(?<!\w){any_first}(?!\w)", lambda m: f"{m[0][:at]}+{m[0][at:]}", text)
    return text


class SileroVoice(Voice):
    def __init__(self, model_path: str, speaker: str):
        logger.info(f"Loading Silero model: {model_path}")
        self.model = torch.package.PackageImporter(model_path).load_pickle(
            "tts_models", "model"
        )
        if speaker not in self.model.speakers:
            raise ValueError(
                f"Unknown Silero speaker '{speaker}', use one of {self.model.speakers}"
            )
        self.speaker = speaker
        torch.set_num_threads(8)  # loading the model leaves only one
        # Sentences are synthesized from several threads, the model is shared
        self._lock = threading.Lock()
        self._synthesize(f"{language.note('hello')}!")  # the first call is slow, do it at startup

    def _synthesize(self, text: str) -> torch.Tensor:
        with self._lock:
            return self.model.apply_tts(
                text=for_silero(text),
                speaker=self.speaker,
                sample_rate=SAMPLE_RATE,
            )

    def generate_audio(self, text: str, name: str = "temp") -> str | None:
        file_name = self.file_for(name)
        try:
            sf.write(file_name, self._synthesize(text).numpy(), SAMPLE_RATE)
            return file_name
        except Exception as e:
            # Silero raises ValueError when there is nothing to pronounce ("...")
            logger.error(f"Silero TTS unable to generate audio: {e!r}")
            return None
