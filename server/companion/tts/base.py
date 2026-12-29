"""What every voice of the server can do."""

import asyncio
import threading
from abc import ABC, abstractmethod
from pathlib import Path
from typing import Callable

CACHE = Path("cache")


class Voice(ABC):
    @abstractmethod
    def generate_audio(self, text: str, name: str = "temp") -> str | None:
        """Write a sentence into a .wav file and return its path.

        None: there is nothing to pronounce.
        """

    async def async_generate_audio(self, text: str, name: str = "temp") -> str | None:
        return await asyncio.to_thread(self.generate_audio, text, name)

    @staticmethod
    def file_for(name: str) -> str:
        CACHE.mkdir(exist_ok=True)
        return str(CACHE / f"{name}.wav")


class LazyVoice(Voice):
    """Loads the voice with the first sentence: the app usually speaks by itself."""

    def __init__(self, load: Callable[[], Voice]):
        self._load = load
        self._voice: Voice | None = None
        self._lock = threading.Lock()

    def generate_audio(self, text: str, name: str = "temp") -> str | None:
        with self._lock:
            if self._voice is None:
                self._voice = self._load()
        return self._voice.generate_audio(text, name)
