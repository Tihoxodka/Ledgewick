"""Who listens to a video watched together. The language is found by the sound, once for the whole video:

- the language of the talk: the usual recognizer
- Swedish: KB Whisper small, if the Swedish lesson is here. It makes half the mistakes of tinyasr
- any other: tinyasr, https://github.com/dkaraush/tinyasr

Without the addition for videos only the usual recognizer is here. What it writes for a foreign video is mostly thrown away, see `is_garbled`."""

import asyncio
import ctypes
from dataclasses import dataclass, field
import gzip
import json
import os
from pathlib import Path
import platform
import threading
import time
from typing import Any

from loguru import logger
import numpy as np

from . import catalog, language

SAMPLE_RATE = 16000
THREADS = min(8, os.cpu_count() or 1)
LIBRARY = "libtinyasr-{}-{}".format(platform.system().lower(), platform.machine())
SWEDISH = "sv"

# Measured on 1250 pieces of 9 seconds in six languages, with music and without: a decision from any moment on was right in 99 of 100
# cases and took two or three pieces
ENOUGH_SECONDS = 6.0
SURE = 0.8
LONGEST_DOUBT_SECONDS = 45.0
# An advertisement in another language comes first: not one of those pieces was so sure of a wrong language
ANOTHER = 0.9
ANOTHER_SECONDS = 4.0
ANOTHER_TIMES = 3


@dataclass
class VideoLanguage:
    title: str = ""
    decided: str = ""
    votes: dict[str, float] = field(default_factory=dict)  # seconds of speech
    seconds: float = 0.0
    another: str = ""
    another_times: int = 0

    def expect(self, code: str) -> None:
        """What the title says. As much as two thirds of a piece: the sound corrects it."""
        self.votes[code] = self.votes.get(code, 0.0) + ENOUGH_SECONDS

    def hear(self, shares: dict[str, float], seconds: float) -> None:
        """How likely every language is in a piece with so much speech."""
        if seconds < 1:
            return
        if self.decided:
            self._doubt(shares, seconds)
            return
        self.seconds += seconds
        for code, share in shares.items():
            self.votes[code] = self.votes.get(code, 0.0) + share * seconds
        sure = self.votes.get(self.guess, 0.0) >= SURE * sum(self.votes.values())
        if self.guess and (self.seconds >= ENOUGH_SECONDS and sure or self.seconds >= LONGEST_DOUBT_SECONDS):
            self.decided = self.guess

    def _doubt(self, shares: dict[str, float], seconds: float) -> None:
        if seconds < ANOTHER_SECONDS:
            return
        code = max(shares, key=shares.__getitem__)
        if code in (self.decided, "other") or shares[code] < ANOTHER:
            self.another_times = 0
            return
        self.another_times = self.another_times + 1 if code == self.another else 1
        self.another = code
        if self.another_times >= ANOTHER_TIMES:
            self.decided, self.another_times = code, 0

    @property
    def guess(self) -> str:
        """The language as far as it is known, empty: nothing was said yet. "other" is one nobody here knows."""
        return self.decided or max((code for code in self.votes if code != "other"), key=self.votes.__getitem__, default="")

    @property
    def is_a_riddle(self) -> bool:
        return not self.decided and self.votes.get(self.guess, 0.0) <= sum(self.votes.values()) / 2


class _TinyASR:
    """The library through its C interface. Its models lie packed, as they are published, and are unpacked in the memory."""

    def __init__(self, library: Path, models: Path):
        self._c = c = ctypes.CDLL(str(library))
        pointer, text, size, u32 = ctypes.c_void_p, ctypes.c_char_p, ctypes.c_size_t, ctypes.c_uint32
        for name, result, *arguments in (
            ("tinyasr_load", pointer, text, size, text, size, text, size),
            ("tinyasr_free", None, pointer),
            ("tinyasr_set_threads", None, pointer, u32),
            ("tinyasr_file_new", pointer, pointer, text, u32, text, size),
            ("tinyasr_file_push", None, pointer, pointer, size),
            ("tinyasr_file_finish", None, pointer),
            ("tinyasr_file_next", text, pointer),
            ("tinyasr_file_free", None, pointer),
            ("tinylid_load", pointer, text, size),
            ("tinylid_free", None, pointer),
            ("tinylid_set_vad", ctypes.c_int32, pointer, text, size),
            ("tinylid_set_threads", None, pointer, u32),
            ("tinylid_num_languages", u32, pointer),
            ("tinylid_language", text, pointer, u32),
            ("tinylid_speech", ctypes.c_int64, pointer, pointer, size, pointer),
            ("tinylid_predict_parallel", ctypes.c_int32, pointer, pointer, size, u32, ctypes.c_int32, pointer),
            ("tinylid_restrict", ctypes.c_int32, pointer, pointer, text, pointer),
        ):
            function = getattr(c, name)
            function.restype, function.argtypes = result, arguments
        self._folder = models
        self._vad = self._read("silero_vad.onnx")
        self._packs = [path.name.removesuffix(".tzf.gz") for path in models.glob("*.tzf.gz")]
        self._pack, self._model = "", None
        found = self._read("tinylid.bin")
        self._finder = c.tinylid_load(found, len(found))
        if not self._finder or c.tinylid_set_vad(self._finder, self._vad, len(self._vad)):
            raise RuntimeError("tinyasr does not take its model of languages")
        c.tinylid_set_threads(self._finder, THREADS)
        self._languages = [c.tinylid_language(self._finder, i).decode() for i in range(c.tinylid_num_languages(self._finder))]
        self._known = sorted({code for pack in self._packs for code in pack.split("-")})

    def _read(self, name: str) -> bytes:
        return gzip.decompress((self._folder / f"{name}.gz").read_bytes())

    def pack(self, code: str) -> str:
        """The model for a language. English is in four of them, the best is the one of the European languages."""
        packs = [pack for pack in self._packs if code.split("-")[0] in pack.split("-")]
        return max(packs, key=lambda pack: (code == "en" and pack == "en-es-it-pt", -pack.count("-"), pack), default="")

    def languages(self, audio: np.ndarray, own: str) -> tuple[dict[str, float], float]:
        """How likely every language is, and the seconds of speech."""
        speech = np.zeros_like(audio)
        heard = self._c.tinylid_speech(self._finder, audio.ctypes.data, len(audio), speech.ctypes.data)
        if heard <= 0:
            return {}, 0.0
        shares = np.zeros(len(self._languages), dtype=np.float32)
        self._c.tinylid_predict_parallel(self._finder, speech.ctypes.data, heard, SAMPLE_RATE, 0, shares.ctypes.data)
        self._c.tinylid_restrict(self._finder, shares.ctypes.data, ",".join({*self._known, own}).encode(), shares.ctypes.data)
        return {code: float(share) for code, share in zip(self._languages, shares) if share > 0}, heard / SAMPLE_RATE

    def hear(self, audio: np.ndarray, code: str) -> str:
        why = ctypes.create_string_buffer(512)
        pack = self.pack(code)
        if pack != self._pack or not self._model:
            self._c.tinyasr_free(self._model)
            self._pack, model = pack, self._read(f"{pack}.tzf")
            self._model = self._c.tinyasr_load(model, len(model), self._vad, len(self._vad), why, len(why))
            if not self._model:
                raise RuntimeError(f"tinyasr, {pack}: {why.value.decode()}")
            self._c.tinyasr_set_threads(self._model, THREADS)
        file = self._c.tinyasr_file_new(self._model, code.encode(), 0, why, len(why))
        if not file:
            raise RuntimeError(f"tinyasr, {code}: {why.value.decode()}")
        try:
            self._c.tinyasr_file_push(file, audio.ctypes.data, len(audio))
            self._c.tinyasr_file_finish(file)
            words = []
            while (piece := self._c.tinyasr_file_next(file)) is not None:
                words += [word["text"] for word in json.loads(piece)]
            return " ".join(" ".join(words).split())
        finally:
            self._c.tinyasr_file_free(file)

    def close(self) -> None:
        self._c.tinyasr_free(self._model)
        self._c.tinylid_free(self._finder)
        self._model = self._finder = None


class VideoEars:
    """The models for foreign videos. They come into the memory with the first sound and leave it with `unload`."""

    def __init__(self, models: Path = catalog.MODELS):
        self._library = next((models / "tinyasr-library").glob(f"{LIBRARY}.*"), None)
        self._models = models / "tinyasr" / "models"
        self._swedish_folder = models / "kb-whisper-small"
        self._tiny: _TinyASR | None = None
        self._swedish: Any = None
        self._lock = threading.Lock()

    @property
    def finds_languages(self) -> bool:
        return bool(self._library) and (self._models / "tinylid.bin.gz").exists()

    @property
    def hears_swedish(self) -> bool:
        return self._swedish_folder.exists()

    def _ready(self) -> _TinyASR:
        if not self._tiny:
            began = time.perf_counter()
            self._tiny = _TinyASR(self._library, self._models)
            logger.info(f"Videos: tinyasr is ready in {time.perf_counter() - began:.2f}s")
        return self._tiny

    def languages(self, audio: np.ndarray, own: str) -> tuple[dict[str, float], float]:
        with self._lock:
            return self._ready().languages(audio, own)

    def knows(self, code: str) -> bool:
        with self._lock:
            return bool(self._ready().pack(code))

    def hear(self, audio: np.ndarray, code: str) -> str:
        with self._lock:
            return self._ready().hear(audio, code)

    def hear_swedish(self, audio: np.ndarray, title: str) -> str:
        with self._lock:
            if not self._swedish:
                from faster_whisper import WhisperModel

                began = time.perf_counter()
                self._swedish = WhisperModel(str(self._swedish_folder), device="cpu", compute_type="int8", cpu_threads=THREADS)
                logger.info(f"Videos: KB Whisper is ready in {time.perf_counter() - began:.2f}s")
            segments, _ = self._swedish.transcribe(
                audio, language=SWEDISH, initial_prompt=title or None, beam_size=1, temperature=0.0, vad_filter=True,
                condition_on_previous_text=False, no_speech_threshold=0.6,
            )  # fmt: skip
            said = [segment.text.strip() for segment in segments if segment.no_speech_prob <= 0.85]
            # What Whisper writes for music and silence
            return " ".join(text for text in said if text and not language.pattern("video.not-speech").match(text))

    def unload(self) -> None:
        with self._lock:
            if self._tiny or self._swedish:
                logger.info("Videos: the models have left the memory")
            if self._tiny:
                self._tiny.close()
            if self._swedish:
                self._swedish.model.unload_model()
            self._tiny = self._swedish = None


async def hear_video(audio: np.ndarray, usual: Any, spoken: VideoLanguage, title: str, ears: VideoEars) -> tuple[str, str, str]:
    """The words, who has heard them ("primary", "tinyasr", "kb-whisper", "none") and the language. title: with the names from
    the brief, KB Whisper hears them better then. tinyasr takes such a hint too, but in our test it changed nothing."""
    if audio.size <= 800:
        return "", "none", ""
    own = language.current().id
    audio = np.ascontiguousarray(audio, dtype=np.float32)
    code = spoken.guess
    try:
        if ears.finds_languages:
            shares, seconds = await asyncio.to_thread(ears.languages, audio, own)
            spoken.hear(shares, seconds)
            code = spoken.guess
            if spoken.is_a_riddle:  # music, or words that a wrong model would turn into nonsense
                return "", "none", ""
        if code == SWEDISH != own and ears.hears_swedish:
            return await asyncio.to_thread(ears.hear_swedish, audio, title), "kb-whisper", code
        if code and code != own and ears.finds_languages and await asyncio.to_thread(ears.knows, code):
            return await asyncio.to_thread(ears.hear, audio, code), "tinyasr", code
        if code not in ("", own) and ears.finds_languages:
            return "", "none", code
    except Exception as e:
        logger.warning(f"Videos: a piece was not heard: {e}")
        if code not in ("", own):
            return "", "none", code
    return (await usual.async_transcribe_np(audio) if usual else ""), "primary", own
