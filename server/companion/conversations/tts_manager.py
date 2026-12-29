import asyncio
import json
import os
import re
import uuid
from datetime import datetime
from typing import Awaitable, Callable

from loguru import logger

from ..agent.types import Sentence
from ..tts.base import Voice
from ..utils.stream_audio import audio_message

Send = Callable[[str], Awaitable[None]]


class TTSTaskManager:
    """Voices several sentences at once and sends them in their order."""

    def __init__(self) -> None:
        self.task_list: list[asyncio.Task] = []
        self._queue: asyncio.Queue[tuple[int, dict]] = asyncio.Queue()
        self._sender: asyncio.Task | None = None
        self._queued = 0

    async def speak(self, sentence: Sentence, voice: Voice | None, send: Send) -> None:
        """Without a voice the app gets the text and speaks by itself."""
        if not self._sender or self._sender.done():
            self._sender = asyncio.create_task(self._send_in_order(send))
        number, self._queued = self._queued, self._queued + 1
        if not re.search(r"\w", sentence.tts_text):  # nothing to pronounce
            await self._queue.put((number, audio_message(sentence)))
            return
        self.task_list.append(
            asyncio.create_task(self._voice_it(number, sentence, voice))
        )

    async def _send_in_order(self, send: Send) -> None:
        ready, following = {}, 0
        while True:
            number, message = await self._queue.get()
            ready[number] = message
            while following in ready:
                await send(json.dumps(ready.pop(following)))
                following += 1
            self._queue.task_done()

    async def _voice_it(
        self, number: int, sentence: Sentence, voice: Voice | None
    ) -> None:
        path = None
        message = audio_message(sentence)
        try:
            if voice is None:
                message["tts_text"] = sentence.tts_text
            else:
                name = f"{datetime.now():%Y%m%d_%H%M%S}_{uuid.uuid4().hex[:8]}"
                path = await voice.async_generate_audio(sentence.tts_text, name)
                message = audio_message(sentence, path)
        except Exception as e:
            logger.error(f"A sentence was not voiced: {e!r}")
        finally:
            await self._queue.put((number, message))
            if path:
                os.remove(path)

    def clear(self) -> None:
        """Forget what was not sent yet."""
        self.task_list.clear()
        if self._sender:
            self._sender.cancel()
        self._queue = asyncio.Queue()
        self._queued = 0
