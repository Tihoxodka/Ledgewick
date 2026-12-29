"""Speech recognition of the usual talk. An app may do it by itself: it takes the same model from here."""

import asyncio
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse
import numpy as np
import sherpa_onnx

from .config import ASRConfig

SAMPLE_RATE = 16000
# As loud as the quietest room. The English recognizer hears nothing at all in a phrase with pauses of absolute silence, and the
# noise suppression of a microphone makes them: 8 phrases of 120 came out empty
HISS = 3e-4
# A recording of a voice for the app is 15 seconds
LONGEST_RECORDING = 60
PARTS = ("encoder", "decoder", "joiner")


def _part(folder: Path, part: str) -> Path:
    """The small parts of some models are published only whole, not as int8."""
    small = folder / f"{part}.int8.onnx"
    return small if small.exists() else folder / f"{part}.onnx"


class SpeechRecognizer:
    def __init__(self, model: str, tokens: str, num_threads: int = 8, kind: str = "nemo-ctc"):
        common = {"tokens": tokens, "num_threads": num_threads, "sample_rate": SAMPLE_RATE}
        self._hiss = None
        if kind == "nemo-transducer":
            self._hiss = np.random.default_rng(0)
            self._recognizer = sherpa_onnx.OfflineRecognizer.from_transducer(
                **{part: str(_part(Path(model), part)) for part in PARTS},
                model_type="nemo_transducer", feature_dim=128, **common,
            )  # fmt: skip
        else:
            self._recognizer = sherpa_onnx.OfflineRecognizer.from_nemo_ctc(model=model, **common)

    def transcribe_np(self, audio: np.ndarray) -> str:
        if self._hiss:
            audio = audio + self._hiss.normal(0, HISS, len(audio)).astype(np.float32)
        stream = self._recognizer.create_stream()
        stream.accept_waveform(SAMPLE_RATE, audio)
        self._recognizer.decode_streams([stream])
        text = stream.result.text
        return text.replace("<unk>", "").strip() if self._hiss else text

    async def async_transcribe_np(self, audio: np.ndarray) -> str:
        return await asyncio.to_thread(self.transcribe_np, audio.astype(np.float32))


def _parts(config: ASRConfig) -> dict[str, Path]:
    """The files of the model by the names the app keeps them under."""
    model = Path(config.model)
    if config.kind == "nemo-transducer":
        return {**{f"{part}.onnx": _part(model, part) for part in PARTS}, "tokens.txt": Path(config.tokens)}
    return {"model.onnx": model, "tokens.txt": Path(config.tokens)}


def init_hearing_routes(config: Callable[[], ASRConfig], hear: Callable[[np.ndarray], Awaitable[str]]) -> APIRouter:
    router = APIRouter()

    @router.get("/hearing")
    def model() -> dict:
        """Which model hears here. Another id: the app needs the files again."""
        now = config()
        folder = Path(now.model) if now.kind == "nemo-transducer" else Path(now.model).parent
        return {"id": folder.name, "kind": now.kind, "files": {name: path.stat().st_size for name, path in _parts(now).items()}}

    @router.post("/hearing")
    async def words(request: Request) -> dict:
        """The words in a recording: 16 kHz, 16 bit, one channel. Neither the sound nor the words are kept."""
        most = LONGEST_RECORDING * SAMPLE_RATE * 2
        sound = b""
        async for piece in request.stream():
            sound += piece
            if len(sound) > most:
                raise HTTPException(413)
        if not sound or len(sound) % 2:
            raise HTTPException(400)
        return {"text": await hear(np.frombuffer(sound, "<i2").astype(np.float32) / 32768)}

    @router.get("/hearing/{name}")
    def file(name: str) -> FileResponse:
        path = _parts(config()).get(name)
        if not path:
            raise HTTPException(404)
        return FileResponse(path)

    return router
