import asyncio
from typing import Dict, Optional

import numpy as np
from fastapi import WebSocket
from loguru import logger

from ..chat_history_manager import store_message
from ..long_term_memory import memory
from ..mac_tools import advance_read_aloud_on_interrupt, cancel_client_calls
from ..service_context import ServiceContext
from .. import debug_trace, events, kitchen, news
from .conversation_utils import Heard
from .single_conversation import process_single_conversation


async def handle_conversation_trigger(
    msg_type: str,
    data: dict,
    client_uid: str,
    context: ServiceContext,
    websocket: WebSocket,
    received_data_buffers: Dict[str, list[np.ndarray]],
    current_conversation_tasks: Dict[str, Optional[asyncio.Task]],
) -> None:
    """Handle triggers that start a conversation"""
    metadata = None

    if msg_type == "ai-speak-signal":
        user_input = events.told("speak-first")
        # Add metadata to indicate this is a proactive speak request
        # that should be skipped in both memory and history
        metadata = {
            "proactive_speak": True,
            "skip_memory": True,  # Skip storing in AI's internal memory
            "skip_history": True,  # Skip storing in local conversation history
        }
        # His plans belong to the usual talk, an incognito one is not interrupted with them
        if memory.context is context and not context.unrestricted and not context.teacher:
            metadata["memory_note"] = memory.matter_to_raise()
    elif msg_type == "claude-answer":
        user_input = events.told("answer-found")
        metadata = {
            "event": True,
            "skip_memory": True,
            "skip_history": True,
            "claude_answer": (
                data["id"],
                str(data.get("text") or ""),
                str(data.get("error") or ""),
            ),
        }
    elif msg_type == "watch-react":
        user_input = data.get("prompt", "")
        metadata = {
            "proactive_speak": True,
            "skip_memory": True,
            "skip_history": True,
            "watch_reaction": True,
            "watch_tone": str(data.get("tone") or ""),
        }
    elif msg_type == "event":
        user_input = data["told"]
        metadata = {"event": True} | ({"news": True} if data.get("event") == "news" else {})
        if data.get("event") == "timer":
            metadata["timer"] = {key: data.get(key) for key in ("id", "seconds", "step")}
    elif msg_type == "text-input":
        user_input = data.get("text", "")
    elif isinstance(data.get("heard"), str):  # mic-audio-end of an app that recognizes speech by itself
        user_input = Heard(data["heard"])
    else:
        heard = received_data_buffers[client_uid]
        user_input = np.concatenate(heard) if heard else np.array([], dtype=np.float32)
        received_data_buffers[client_uid] = []

    images = data.get("images")
    trace_id = str(data.get("trace_id") or "") or debug_trace.new_trace_id()
    screen_windows = data.get("screen") or []
    metadata = {**(metadata or {}), "screen": screen_windows, "trace_id": trace_id}
    debug_trace.emit(
        "turn",
        "trigger",
        client_uid=client_uid,
        trace_id=trace_id,
        msg=f"{msg_type} ({len(images or [])} img, {len(screen_windows)} win)",
        data={
            "msgType": msg_type,
            "images": len(images or []),
            "screenApps": [str(w.get("app") or "") for w in screen_windows[:5] if isinstance(w, dict)],
        },
    )
    # Cancel any previous in-flight conversation task for this client to avoid parallel turns
    prev_task = current_conversation_tasks.get(client_uid)
    if prev_task and not prev_task.done():
        logger.info(f"Cancelling overlapping conversation task for {client_uid} before {msg_type}")
        cancel_client_calls(client_uid)
        prev_task.cancel()
        try:
            await asyncio.wait_for(prev_task, timeout=1.0)
        except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
            pass
    # Use client_uid as task key for individual conversations
    current_conversation_tasks[client_uid] = asyncio.create_task(
        process_single_conversation(
            context=context,
            websocket_send=websocket.send_text,
            client_uid=client_uid,
            user_input=user_input,
            images=images,
            metadata=metadata,
        )
    )


async def handle_individual_interrupt(
    client_uid: str,
    current_conversation_tasks: Dict[str, Optional[asyncio.Task]],
    context: ServiceContext,
    heard_response: str,
):
    if client_uid in current_conversation_tasks:
        kept = kitchen.interrupted(news.interrupted(context, heard_response))
        task = current_conversation_tasks[client_uid]
        if task and not task.done():
            task.cancel()
            try:
                await asyncio.wait_for(task, timeout=1.0)
            except (asyncio.CancelledError, asyncio.TimeoutError, Exception):
                pass
            logger.info("The turn was interrupted")

        try:
            advance_read_aloud_on_interrupt(context, heard_response)
        except Exception as e:
            logger.error(f"Error advancing read-aloud cursor on interrupt: {e}")

        try:
            context.agent_engine.handle_interrupt(kept)
        except Exception as e:
            logger.error(f"Error handling interrupt: {e}")

        if context.history_uid and not getattr(context, "unrestricted", False):
            store_message(
                conf_uid=context.character.id,
                history_uid=context.history_uid,
                role="ai",
                content=kept,
                name=context.character.name,
            )
            store_message(
                conf_uid=context.character.id,
                history_uid=context.history_uid,
                role="system",
                content="[Interrupted by user]",
            )
