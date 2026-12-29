import asyncio
import json

import numpy as np
from loguru import logger

from ..asr import SpeechRecognizer
from ..message_handler import message_handler
from .tts_manager import Send, TTSTaskManager


async def send_conversation_start_signals(
    send: Send, trace_id: str | None = None
) -> None:
    message = {"type": "control", "text": "conversation-chain-start"}
    if trace_id:
        message["trace_id"] = trace_id
    await send(json.dumps(message))


async def send_conversation_end_signal(send: Send) -> None:
    await send(json.dumps({"type": "control", "text": "conversation-chain-end"}))


class Heard(str):
    """A spoken phrase that the app has recognized by itself."""


async def process_user_input(
    user_input: str | np.ndarray, ears: SpeechRecognizer, send: Send
) -> str:
    """The text of the phrase; one that was recognized is also sent to the app."""
    if isinstance(user_input, str) and not isinstance(user_input, Heard):
        return user_input
    text = str(user_input) if isinstance(user_input, Heard) else await ears.async_transcribe_np(user_input)
    await send(json.dumps({"type": "user-input-transcription", "text": text}))
    return text


async def finalize_conversation_turn(
    tts_manager: TTSTaskManager, send: Send, client_uid: str
) -> None:
    """Wait until the reply is voiced and heard, then end the turn."""
    if tts_manager.task_list:
        await asyncio.gather(*tts_manager.task_list)
        await send(json.dumps({"type": "backend-synth-complete"}))
        if not await message_handler.wait_for_response(
            client_uid, "frontend-playback-complete"
        ):
            logger.warning(f"No playback completion response from {client_uid}")
            return
    await send_conversation_end_signal(send)
