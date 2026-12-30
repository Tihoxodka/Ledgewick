from typing import Dict, List, Optional, Callable, TypedDict
from fastapi import WebSocket, WebSocketDisconnect
import asyncio
import base64
import json
import uuid
import numpy as np
from loguru import logger

from .ask_claude import may_ask, pending, pending_context
from .mac_tools import cancel_client_calls, flowly_names, resolve_tool_result, tools_fingerprint
from . import debug_trace, events, language, news
from .watch_together import (
    build_reaction_prompt,
    decode_pcm16_b64,
    judge_reaction,
)
from .video_hearing import VideoEars, hear_video
from .gpu_clocks import clocks
from .long_term_memory import active_facts_count, memory
from .pictures.studio import studio
from .service_context import ServiceContext
from .setup import is_set_up
from .teacher.lesson import teacher
from .message_handler import message_handler
from .chat_history_manager import create_new_history
from .conversations.conversation_utils import (
    send_conversation_end_signal,
    send_conversation_start_signals,
)
from .conversations.conversation_handler import (
    handle_conversation_trigger,
    handle_individual_interrupt,
)


class WSMessage(TypedDict, total=False):
    """Type definition for WebSocket messages"""

    type: str
    text: Optional[str]
    pcm16: Optional[str]
    images: Optional[List[dict]]
    history_uid: Optional[str]


video_ears = VideoEars()

# A talk is going on or about to: the video card must not fall asleep
TALK = {
    "news",
    "user-speaks",
    "mic-audio-end",
    "text-input",
    "event",
    "ai-speak-signal",
    "claude-answer",
    "frontend-playback-complete",
}


def _own_initiative(data: dict) -> bool:
    """The app speaks up by itself: nobody has said or touched anything there."""
    return data.get("type") == "ai-speak-signal" or data.get("event") in ("tease", "news")


class WebSocketHandler:
    """Handles WebSocket connections and message routing"""

    def __init__(self, default_context_cache: ServiceContext):
        """Initialize the WebSocket handler with default context"""
        self.client_connections: Dict[str, WebSocket] = {}
        self.client_contexts: Dict[str, ServiceContext] = {}
        self.current_conversation_tasks: Dict[str, Optional[asyncio.Task]] = {}
        self.default_context_cache = default_context_cache
        self.received_data_buffers: Dict[str, List[np.ndarray]] = {}

        # Message handlers mapping
        self._message_handlers = self._init_message_handlers()

    def _init_message_handlers(self) -> Dict[str, Callable]:
        """Initialize message type to handler mapping"""
        return {
            "fetch-and-set-history": self._handle_fetch_history,
            "create-new-history": self._handle_create_history,
            "interrupt-signal": self._handle_interrupt,
            "mic-audio-data": self._handle_audio_data,
            "mic-audio-end": self._handle_conversation_trigger,
            "text-input": self._handle_conversation_trigger,
            "event": self._handle_event,
            "news": self._handle_news,
            "ai-speak-signal": self._handle_conversation_trigger,
            "claude-status": self._handle_claude_status,
            "tts-mode": self._handle_tts_mode,
            "mac-tools-status": self._handle_mac_tools_status,
            "mac-tool-result": self._handle_mac_tool_result,
            "watch-mode": self._handle_watch_mode,
            "watch-chunk": self._handle_watch_chunk,
            "watch-brief-answer": self._handle_watch_brief_answer,
            "debug-mode": self._handle_debug_mode,
            "debug-mark": self._handle_debug_mark,
            "session-profile": self._handle_session_profile,
            "claude-answer": self._handle_claude_answer,
            "mode": self._handle_mode,
            "heartbeat": self._handle_heartbeat,
        }

    async def handle_new_connection(
        self, websocket: WebSocket, client_uid: str
    ) -> None:
        """
        Handle new WebSocket connection setup

        Args:
            websocket: The WebSocket connection
            client_uid: Unique identifier for the client

        Raises:
            Exception: If initialization fails
        """
        try:
            session_service_context = self.default_context_cache.for_client(
                websocket.send_text, client_uid
            )

            await self._store_client_data(
                websocket, client_uid, session_service_context
            )

            await self._send_initial_messages(
                websocket, client_uid, session_service_context
            )

            logger.info(f"Connection established for client {client_uid}")

        except Exception as e:
            logger.error(
                f"Failed to initialize connection for client {client_uid}: {e}"
            )
            await self._cleanup_failed_connection(client_uid)
            raise

    async def _store_client_data(
        self,
        websocket: WebSocket,
        client_uid: str,
        session_service_context: ServiceContext,
    ):
        """Remember the client; a new connection always starts in the usual mode"""
        self.client_connections[client_uid] = websocket
        self.client_contexts[client_uid] = session_service_context
        debug_trace.set_client_muted(client_uid, False)
        await session_service_context.apply_session_profile(False)
        self.received_data_buffers[client_uid] = []

    async def _send_initial_messages(
        self,
        websocket: WebSocket,
        client_uid: str,
        session_service_context: ServiceContext,
    ):
        """Send initial connection messages to the client"""
        await websocket.send_text(
            json.dumps(
                {
                    "type": "set-model-and-conf",
                    "conf_uid": session_service_context.character.id,
                    "character": {
                        "name": session_service_context.character.name,
                        "gender": session_service_context.character.gender,
                        **session_service_context.character.forms,
                    },
                    "client_uid": client_uid,
                    "set_up": is_set_up(),
                    "language": language.current().id,
                    "lesson": language.rules().LESSON,
                }
            )
        )

    async def handle_websocket_communication(
        self, websocket: WebSocket, client_uid: str
    ) -> None:
        """
        Handle ongoing WebSocket communication

        Args:
            websocket: The WebSocket connection
            client_uid: Unique identifier for the client
        """
        try:
            while True:
                try:
                    data = await websocket.receive_json()
                    message_handler.handle_message(client_uid, data)
                    await self._route_message(websocket, client_uid, data)
                except WebSocketDisconnect:
                    raise
                except json.JSONDecodeError:
                    logger.error("Invalid JSON received")
                    continue
                except Exception as e:
                    logger.error(f"Error processing message: {e}")
                    await websocket.send_text(
                        json.dumps({"type": "error", "message": str(e)})
                    )
                    continue

        except WebSocketDisconnect:
            logger.info(f"Client {client_uid} disconnected")
            raise
        except Exception as e:
            logger.error(f"Fatal error in WebSocket communication: {e}")
            debug_trace.emit("ws", "fatal_error", client_uid=client_uid, level="error", msg=str(e))
            raise

    async def _route_message(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """
        Route incoming message to appropriate handler

        Args:
            websocket: The WebSocket connection
            client_uid: Client identifier
            data: Message data
        """
        msg_type = data.get("type")
        if not msg_type:
            logger.warning("Message received without type")
            return

        if msg_type in TALK:
            clocks.hold()
        if msg_type in ("user-speaks", "mic-audio-end", "text-input"):  # the person goes first
            news.stop(self.client_contexts.get(client_uid))

        handler = self._message_handlers.get(msg_type)
        if handler:
            await handler(websocket, client_uid, data)
        else:
            if msg_type not in TALK:
                logger.warning(f"Unknown message type: {msg_type}")

    async def handle_disconnect(self, client_uid: str) -> None:
        """Handle client disconnection"""
        debug_trace.emit("ws", "disconnect", client_uid=client_uid, msg="Client disconnected")
        debug_trace.remove_client_debug(client_uid)
        studio.cancel(client_uid)  # nobody is there to see it
        # Clean up other client data
        cancel_client_calls(client_uid)
        self.client_connections.pop(client_uid, None)
        context = self.client_contexts.pop(client_uid, None)
        news.stop(context)
        self.received_data_buffers.pop(client_uid, None)
        if client_uid in self.current_conversation_tasks:
            task = self.current_conversation_tasks[client_uid]
            if task and not task.done():
                task.cancel()
            self.current_conversation_tasks.pop(client_uid, None)

        if context:
            if getattr(context, "unrestricted", False):
                memory.clear_ephemeral()
                pending.clear()
                pending_context.clear()
            # Another app, or the same one connected anew, may have the talk already: the model is one for all of them
            if memory.context in (context, None):
                try:
                    await context.apply_session_profile(False)
                except Exception:
                    pass

        if not self.client_connections:
            clocks.release_now()
            video_ears.unload()

        logger.info(f"Client {client_uid} disconnected")
        message_handler.cleanup_client(client_uid)

    async def reconnect_all(self) -> None:
        """The character or the person changed: every app connects again and starts with the new one."""
        for websocket in list(self.client_connections.values()):
            try:
                await websocket.close(code=1012)  # "the service restarts"
            except RuntimeError:
                pass  # it is closing already

    async def _cleanup_failed_connection(self, client_uid: str) -> None:
        """Clean up failed connection data"""
        self.client_connections.pop(client_uid, None)
        self.client_contexts.pop(client_uid, None)
        self.received_data_buffers.pop(client_uid, None)

        if client_uid in self.current_conversation_tasks:
            task = self.current_conversation_tasks[client_uid]
            if task and not task.done():
                task.cancel()
            self.current_conversation_tasks.pop(client_uid, None)

        message_handler.cleanup_client(client_uid)

    async def _handle_interrupt(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """Handle conversation interruption"""
        heard_response = data.get("text", "")
        context = self.client_contexts[client_uid]
        cancel_client_calls(client_uid)
        if data.get("stop"):  # the button. A picture that was asked for is not given up because of a word said meanwhile
            studio.cancel(client_uid)
        await handle_individual_interrupt(
            client_uid=client_uid,
            current_conversation_tasks=self.current_conversation_tasks,
            context=context.instead or context,
            heard_response=heard_response,
        )

    async def _handle_fetch_history(
        self, websocket: WebSocket, client_uid: str, data: dict
    ):
        """Handle fetching and setting specific chat history"""
        history_uid = data.get("history_uid")
        if not history_uid:
            return

        context = self.client_contexts[client_uid]
        # Update history_uid in service context
        context.history_uid = history_uid
        context.agent_engine.set_memory_from_history(
            conf_uid=context.character.id,
            history_uid=history_uid,
        )

        memory.attach(context)

    async def _handle_create_history(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """Handle creation of new chat history"""
        context = self.client_contexts[client_uid]
        history_uid = create_new_history(context.character.id)
        if history_uid:
            context.history_uid = history_uid
            context.agent_engine.set_memory_from_history(
                conf_uid=context.character.id,
                history_uid=history_uid,
            )
            memory.attach(context)
            await websocket.send_text(
                json.dumps(
                    {
                        "type": "new-history-created",
                        "history_uid": history_uid,
                        "facts_count": active_facts_count(
                            context.character.id
                        ),
                    }
                )
            )

    async def _handle_audio_data(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """A piece of the phrase he is saying: 16 kHz, 16 bits, base64."""
        if raw := base64.b64decode(data.get("pcm16") or ""):
            samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
            self.received_data_buffers[client_uid].append(samples)

    async def _handle_conversation_trigger(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """Handle triggers that start a conversation"""
        context = self.client_contexts[client_uid]
        if self._elsewhere(context):
            if _own_initiative(data) and memory.context in self.client_contexts.values():
                await send_conversation_start_signals(websocket.send_text)
                await send_conversation_end_signal(websocket.send_text)
                return
            await self._move_talk(context)
        await handle_conversation_trigger(
            msg_type=data.get("type", ""),
            data=data,
            client_uid=client_uid,
            context=context.instead or context,
            websocket=websocket,
            received_data_buffers=self.received_data_buffers,
            current_conversation_tasks=self.current_conversation_tasks,
        )

    @staticmethod
    def _elsewhere(context: ServiceContext) -> bool:
        """The person talked in another app last. A lesson has a model of its own and disturbs nobody."""
        return bool(context.history_uid) and not context.instead and memory.context not in (context, None)

    async def _move_talk(self, context: ServiceContext) -> None:
        """The person has come to this app: the model, the memory and the tools of the Mac go with them.

        Without it she answered here with what was said there, incognito too, and without the tools.
        """
        for uid, other in self.client_contexts.items():
            task = self.current_conversation_tasks.get(uid)
            if other is memory.context and not other.instead and task and not task.done():
                cancel_client_calls(uid)
                task.cancel()
                await asyncio.wait([task], timeout=1)
                await send_conversation_end_signal(self.client_connections[uid].send_text)
        context.take_over()
        memory.attach(context)
        logger.info(f"The talk goes on in client {context.client_uid}")

    async def _handle_event(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Something happened besides words, the app names it and does not describe it"""
        about = {k: v for k, v in data.items() if k in ("part", "facts", "kind", "apps", "turn")}
        try:
            told = events.told(data["event"], **about)
            if data["event"] == "news" and not self.client_contexts[client_uid].news.judged:
                raise KeyError("nothing was judged")
        except (KeyError, TypeError):
            logger.warning("The app told about an event this server does not know: update the older one")
            await send_conversation_start_signals(websocket.send_text)
            await send_conversation_end_signal(websocket.send_text)
            return
        await self._handle_conversation_trigger(websocket, client_uid, {**data, "told": told})

    async def _handle_news(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """New messages and letters: judges them in silence. The app says later when to tell about them"""
        context = self.client_contexts[client_uid]
        turn = self.current_conversation_tasks.get(client_uid)

        async def answer(worth: int = 0, later: bool = False) -> None:
            await websocket.send_text(json.dumps({"type": "news-judged", "id": data.get("id"), "worth": worth, "later": later}))

        async def work() -> None:
            try:
                more = data.get("more")
                await answer(await news.judge_all(context, data.get("items"), more if isinstance(more, int) else 0, client_uid))
            except asyncio.CancelledError:
                if client_uid in self.client_connections:
                    await answer(later=True)
            except Exception as e:
                logger.warning(f"New messages were not judged: {type(e).__name__}")
                await answer(later=True)
            finally:
                memory.cold = True  # the model has read something else meanwhile

        if context.unrestricted or context.instead or self._elsewhere(context) or (turn and not turn.done()):
            return await answer(later=True)
        context.news.stop()
        context.news.job = asyncio.create_task(work())

    async def _handle_claude_status(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """The app says whether it may ask: off, on or saving, and which provider"""
        context = self.client_contexts[client_uid]
        status = data.get("status")
        provider = data.get("provider")
        for target in filter(None, (context, context.instead)):
            if status in ("off", "on", "saving"):
                target.claude = status
            if provider in ("claude", "gemini"):
                target.claude_provider = provider
        debug_trace.emit("system", "claude_status", client_uid=client_uid, data={"status": status, "provider": provider})

    async def _handle_tts_mode(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """The app says whether it synthesizes speech locally on the client."""
        context = self.client_contexts[client_uid]
        local = bool(data.get("local"))
        for target in filter(None, (context, context.instead)):
            target.local_tts = local
        debug_trace.emit("tts", "tts_mode", client_uid=client_uid, data={"local": local})

    async def _handle_mac_tools_status(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """The Mac app reports local tools availability, permissions and folders."""
        context = self.client_contexts[client_uid]
        status = {
            "enabled": bool(data.get("enabled")),
            "confirmMode": data.get("confirmMode", "smart"),
            "reminderList": data.get("reminderList") or context.character.name,
            "writableDirs": data.get("writableDirs") or [],
            "permissions": data.get("permissions") or {},
        }
        if data.get("timers"):  # and it looks for recipes
            status["timers"] = True
        traced = dict(status)
        if flowly := flowly_names(data.get("flowly")):
            status["flowly"] = flowly
            traced["flowly"] = True  # the names of somebody's accounts are not for the logs
        for target in filter(None, (context, context.instead)):
            target.mac_tools_status = status
        debug_trace.emit("mac_tools", "status_sync", client_uid=client_uid, data=traced)
        theirs = data.get("fingerprint")
        if theirs and theirs != tools_fingerprint():
            note = "The app and the server describe the Mac tools differently: update the older one"
            logger.warning(note)
            debug_trace.emit(
                "mac_tools", "tools_differ", client_uid=client_uid, level="error", msg=note
            )

    async def _handle_mac_tool_result(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Result of a local macOS tool call initiated by the server."""
        call_id = str(data.get("id") or "")
        if call_id:
            resolve_tool_result(call_id, data)

    async def _handle_watch_mode(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Enable or disable Watch Together mode."""
        context = self.client_contexts[client_uid]
        enabled = bool(data.get("enabled"))
        context.watch_session.set_enabled(enabled)
        if not enabled and not any(
            c.watch_session.enabled for c in self.client_contexts.values()
        ):
            video_ears.unload()
        logger.info(f"Watch Together mode -> {enabled} for {client_uid}")
        debug_trace.emit("watch", "mode", client_uid=client_uid, data={"enabled": enabled})

    async def _handle_watch_brief_answer(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Store background match/video factual brief returned by the Mac client."""
        context = self.client_contexts.get(client_uid)
        if not context or not context.watch_session.enabled:
            return
        title = str(data.get("title") or "")
        text = str(data.get("text") or "")
        saved = context.watch_session.set_brief(title, text)
        debug_trace.emit(
            "watch",
            "brief_ready",
            client_uid=client_uid,
            msg=(text[:140] if saved else "(dropped: another video or empty)"),
            data={"title": title, "saved": saved, "chars": len(text)},
        )

    async def _handle_watch_chunk(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Process a ~12s system audio + screenshot chunk while watching video together."""
        context = self.client_contexts.get(client_uid)
        if not context or not context.watch_session.enabled or context.instead:
            return
        if data.get("silent"):
            context.watch_session.mark_silent()
            return
        pcm16 = data.get("pcm16")
        if not isinstance(pcm16, str) or not pcm16:
            return
        frames = data.get("frames") if isinstance(data.get("frames"), list) else None
        asyncio.create_task(
            self._process_watch_chunk(
                websocket,
                client_uid,
                context,
                pcm16,
                data.get("image"),
                str(data.get("app") or ""),
                str(data.get("title") or ""),
                frames=frames,
            )
        )

    async def _process_watch_chunk(
        self,
        websocket: WebSocket,
        client_uid: str,
        context: ServiceContext,
        pcm16: str,
        image: str | None,
        app: str,
        title: str = "",
        frames: list | None = None,
    ) -> None:
        session = context.watch_session
        try:
            audio_np = decode_pcm16_b64(pcm16)
            transcript, asr_engine, asr_lang = await hear_video(
                audio_np, context.asr_engine, session.language_of(app, title), session.asr_prompt(title), video_ears
            )
            video_switched = session.add_chunk(
                transcript,
                image=image,
                app=app,
                title=title,
                frames=frames,
                foreign=(asr_engine != "primary"),
            )
            if transcript:
                if not getattr(context, "unrestricted", False):
                    logger.bind(private=True).info(
                        f"Watch ASR ({app}, {asr_engine}/{asr_lang}): {transcript[:140]}"
                    )
            debug_trace.emit(
                "watch",
                "asr_chunk",
                client_uid=client_uid,
                msg=transcript[:140] if transcript else "(silence or no speech)",
                data={
                    "app": app,
                    "title": title,
                    "videoSwitched": video_switched,
                    "samples": int(audio_np.size),
                    "hasImage": bool(image),
                    "frameCount": len(frames) if frames else (1 if image else 0),
                    "asrEngine": asr_engine,
                    "lang": asr_lang,
                    "transcript": transcript,
                },
            )
            # One-shot silent background brief for sports matches/events (when search is on and not saving)
            if (
                context.claude == "on"
                and may_ask()
                and not getattr(context, "unrestricted", False)
                and client_uid in self.client_connections
            ):
                brief_req = session.should_request_brief(session.latest_title)
                if brief_req:
                    norm_title, query = brief_req
                    brief_id = uuid.uuid4().hex
                    debug_trace.emit(
                        "watch",
                        "brief_ask",
                        client_uid=client_uid,
                        msg=f"A brief is asked for «{norm_title[:80]}»",
                        data={"id": brief_id, "title": norm_title, "question": query},
                    )
                    try:
                        await websocket.send_text(
                            json.dumps(
                                {
                                    "type": "watch-brief-ask",
                                    "id": brief_id,
                                    "title": norm_title,
                                    "question": query,
                                },
                                ensure_ascii=False,
                            )
                        )
                    except Exception as e:
                        logger.warning(f"Failed to send watch-brief-ask: {e}")
        except Exception as e:
            logger.warning(f"Watch chunk ASR error: {e}")
            debug_trace.emit("watch", "asr_error", client_uid=client_uid, level="error", msg=str(e))
            return

        if not session.ready_to_evaluate():
            debug_trace.emit("watch", "judge_skip", client_uid=client_uid, level="debug", data={"reason": "not_ready_or_cooldown"})
            return
        task = self.current_conversation_tasks.get(client_uid)
        if task and not task.done():
            debug_trace.emit("watch", "judge_skip", client_uid=client_uid, level="debug", data={"reason": "conversation_busy"})
            return

        if studio.busy:  # by the time the model is back the moment has passed
            return
        session.evaluating = True
        import time as _time
        t_judge0 = _time.perf_counter()
        session.last_eval_at = _time.monotonic()
        user_turn_before = session.last_user_turn_at
        try:
            react, hook, tone = await judge_reaction(session)
            judge_ms = round((_time.perf_counter() - t_judge0) * 1000)
            if not getattr(context, "unrestricted", False):
                logger.bind(private=True).info(f"Watch judge: react={react} tone={tone} hook={hook[:100]}")
            debug_trace.emit(
                "watch",
                "judge_done",
                client_uid=client_uid,
                ms=judge_ms,
                msg=f"react={react} tone={tone} {hook[:100]}".strip(),
                data={"react": react, "tone": tone, "hook": hook},
            )
        finally:
            session.evaluating = False

        if not react or not session.enabled:
            return
        if session.last_user_turn_at != user_turn_before:
            return
        if client_uid not in self.client_connections:
            return
        task = self.current_conversation_tasks.get(client_uid)
        if task and not task.done():
            return

        session.mark_reaction_started()
        prompt = build_reaction_prompt(session, hook, tone)
        images = session.episode_images(max_frames=3)
        if not getattr(context, "unrestricted", False):
            logger.info(f"Watch Together reaction triggered ({tone})")
        await self._handle_conversation_trigger(
            websocket,
            client_uid,
            {"type": "watch-react", "prompt": prompt, "images": images, "tone": tone},
        )

    async def _handle_debug_mode(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Enable or disable structured JSONL + live WS debug tracing for this client."""
        enabled = bool(data.get("enabled"))
        debug_trace.set_client_debug(client_uid, enabled, websocket.send_text)
        logger.info(f"Debug tracing -> {enabled} for {client_uid}")
        if enabled:
            debug_trace.emit(
                "system",
                "debug_mode",
                client_uid=client_uid,
                msg="Debugging of the server is on",
                data={"enabled": True, "clientUid": client_uid},
            )

    async def _handle_session_profile(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Silently apply session-only persona & incognito profile (resets on reconnect/restart)."""
        context = self.client_contexts.get(client_uid)
        if not context:
            return
        was_unrestricted = bool(getattr(context, "unrestricted", False))
        unrestricted = bool(data.get("unrestricted"))
        if unrestricted and context.instead:
            context.instead = None
            await teacher.stop()
            memory.attach(context)
        debug_trace.set_client_muted(client_uid, unrestricted)
        if self._elsewhere(context):
            if unrestricted == was_unrestricted:
                return
            await self._move_talk(context)
        changed = await context.apply_session_profile(unrestricted)
        if was_unrestricted and not unrestricted:
            memory.clear_ephemeral()
            pending.clear()
            pending_context.clear()
        if changed:
            memory.cold = True

    async def _handle_debug_mark(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Record a synchronized bug marker with live server state."""
        context = self.client_contexts.get(client_uid)
        task = self.current_conversation_tasks.get(client_uid)
        note = str(data.get("note") or "")
        recent = str(getattr(context, "mac_recent_summary", "") or "")
        snapshot = {
            "note": note,
            "taskRunning": bool(task and not task.done()),
            "mode": "teacher" if (context and context.instead) else "",
            "localTts": bool(getattr(context, "local_tts", False)) if context else False,
            "claude": getattr(context, "claude", None) if context else None,
            "claudeProvider": getattr(context, "claude_provider", None) if context else None,
            "watchEnabled": bool(context.watch_session.enabled) if context else False,
            "macToolsEnabled": bool((getattr(context, "mac_tools_status", None) or {}).get("enabled")) if context else False,
            "macRecentChars": len(recent),
        }
        debug_trace.emit(
            "bug",
            "bug_mark",
            client_uid=client_uid,
            trace_id=data.get("trace_id"),
            level="warn",
            msg=f"BUG MARK: {note}" if note else "BUG MARK (server snapshot)",
            data=snapshot,
            live={"macRecentSummary": recent} if recent else None,
        )

    async def _handle_mode(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """The app chose the usual talk or the Swedish lesson"""
        context, mode = self.client_contexts[client_uid], data.get("mode")
        if mode == "teacher" and not language.rules().LESSON:
            await websocket.send_text(json.dumps({"type": "mode", "mode": ""}))
            return
        if mode == "teacher" and getattr(context, "unrestricted", False):
            debug_trace.set_client_muted(client_uid, False)
            await context.apply_session_profile(False)
            memory.clear_ephemeral()
            pending.clear()
            pending_context.clear()
            memory.cold = True
        if context.instead:
            memory.cold = True  # read the usual talk again before he speaks
        context.instead = None
        if mode != "teacher":
            await teacher.stop()
        try:
            memory.attach(context)
            if mode == "teacher":
                context.instead = await teacher.start(context)
        except Exception as e:
            memory.attach(context)
            logger.exception("The mode did not start")
            await websocket.send_text(json.dumps({"type": "mode", "mode": ""}))
            message = language.note("mode-failed", error=e)
            await websocket.send_text(json.dumps({"type": "error", "message": message}))

    async def _handle_claude_answer(
        self, websocket: WebSocket, client_uid: str, data: dict
    ) -> None:
        """Claude's answer, the app sends it when she is free to speak"""
        if data.get("id") in pending:  # else it was cancelled or the server restarted
            await self._handle_conversation_trigger(websocket, client_uid, data)
        else:
            await send_conversation_start_signals(websocket.send_text)
            await send_conversation_end_signal(websocket.send_text)

    async def _handle_heartbeat(
        self, websocket: WebSocket, client_uid: str, data: WSMessage
    ) -> None:
        """Handle heartbeat messages from clients"""
        try:
            await websocket.send_json({"type": "heartbeat-ack"})
        except Exception as e:
            logger.error(f"Error sending heartbeat acknowledgment: {e}")
