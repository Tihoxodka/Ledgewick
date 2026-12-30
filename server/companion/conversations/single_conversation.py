from typing import Any, AsyncIterator, Dict, List, Optional, Union
import asyncio
import json
import time
import uuid
from loguru import logger
import numpy as np

from .conversation_utils import (
    finalize_conversation_turn,
    process_user_input,
    send_conversation_start_signals,
)
from .tts_manager import Send, TTSTaskManager
from ..agent.types import Turn
from ..ask_claude import (
    Help,
    look_up,
    may_ask,
    pending,
    pending_context,
    retell,
    search_note,
    start,
    waiting_phrase,
    wants_external_search,
)
from ..chat_history_manager import store_message
from ..long_term_memory import LONG_ADDITION, memory, set_forgotten
from ..mac_tools import (
    LIST_TOOLS,
    PRIVATE_TEXT_TOOLS,
    MacRunResult,
    finish_read_aloud_turn,
    has_active_read_aloud,
    has_just_asked,
    might_need_mac_tools,
    recent_facts_note,
    run_mac_tools,
)
from .. import debug_trace, kitchen, language, news, user
from ..pictures import asked as pictures
from ..pictures.studio import studio
from ..screen import MAX_CHARS, about_screen, screen_note, window_about
from ..service_context import ServiceContext
from ..teacher.lesson import switch
from ..watch_together import watch_switch


async def process_single_conversation(
    context: ServiceContext,
    websocket_send: Send,
    client_uid: str,
    user_input: Union[str, np.ndarray],
    images: Optional[List[Dict[str, Any]]] = None,
    metadata: Optional[Dict[str, Any]] = None,
) -> str:
    """Process a single-user conversation turn

    Args:
        context: Service context containing all configurations and engines
        websocket_send: WebSocket send function
        client_uid: Client unique identifier
        user_input: Text or audio input from user
        images: Optional list of image data
        metadata: Optional metadata for special processing flags

    Returns:
        str: Complete response text
    """
    tts_manager = TTSTaskManager()
    full_response = ""
    input_text = ""
    skip_history = False
    answering = False
    message_id = None
    forgot = False
    event = bool((metadata or {}).get("event"))  # a tease or a lesson begun, not his words
    # A pause or a moment of the video: she speaks first, there are no words of his to look into
    self_started = bool((metadata or {}).get("proactive_speak"))
    waiting = ""  # "I'll find out": she would copy it into other replies
    # She was given a letter, a page, a file or the text of a window and may
    # repeat it: of such a reply only the size is written to the debug trace
    read_private = False
    from_news = False  # the reply holds a new message or letter: it stays in no log and in no kept talk

    try:
        t_start = time.perf_counter()
        t_asr_ms = 0
        t_prep_ms = 0
        t_llm_first_ms = 0
        t_llm_total_ms = 0

        await memory.begin_turn()

        # Send initial signals
        await send_conversation_start_signals(websocket_send, trace_id=(metadata or {}).get("trace_id"))

        await studio.over()  # the last picture is still being drawn

        # Process user input
        t_asr0 = time.perf_counter()
        if context.teacher and isinstance(user_input, np.ndarray):
            input_text, heard = await context.teacher.listen(user_input)
            metadata = {**(metadata or {}), **heard}
        else:
            input_text = await process_user_input(
                user_input, context.asr_engine, websocket_send
            )
        t_asr_ms = round((time.perf_counter() - t_asr0) * 1000)

        lesson = switch(input_text, on=bool(context.teacher))
        watch_toggle_note = ""
        if lesson is None and not context.teacher and not (metadata or {}).get("skip_history"):
            watch_cmd = watch_switch(input_text, on=bool(context.watch_session.enabled))
            if watch_cmd is not None:
                context.watch_session.set_enabled(watch_cmd)
                await websocket_send(
                    json.dumps({"type": "watch-mode", "enabled": watch_cmd})
                )
                watch_toggle_note = language.note("video.turned-on" if watch_cmd else "video.turned-off")
        if lesson is not None:
            await finalize_conversation_turn(tts_manager, websocket_send, client_uid)
            await websocket_send(
                json.dumps({"type": "mode", "mode": "teacher" if lesson else ""})
            )
            return ""

        # Store user message (skip DB writes in proactive or incognito turns)
        incognito = bool(getattr(context, "unrestricted", False))
        skip_history = bool((metadata and metadata.get("skip_history", False)) or incognito)
        if context.history_uid and not skip_history:
            message_id = store_message(
                conf_uid=context.character.id,
                history_uid=context.history_uid,
                role="event" if event else "human",
                content=input_text,
                name=user.name(),
            )

        if skip_history and not incognito:
            logger.debug("Skipping storing user input to history (proactive speak)")

        trace_id = (metadata or {}).get("trace_id") or debug_trace.new_trace_id()
        if context.history_uid and not incognito:
            logger.bind(private=True).info(f"User input: {input_text}")
        debug_trace.emit(
            "turn",
            "user_input",
            client_uid=client_uid,
            trace_id=trace_id,
            ms=t_asr_ms or None,
            msg=input_text[:200],
            data={
                "text": input_text,
                "asrMs": t_asr_ms,
                "teacher": bool(context.teacher),
                "watchEnabled": bool(context.watch_session.enabled),
                "skipHistory": bool(skip_history),
                "hasImages": bool(images),
                "screenApps": [str(w.get("app") or "") for w in ((metadata or {}).get("screen") or [])[:5] if isinstance(w, dict)],
            },
        )
        # The screen comes with every phrase, she gets it when the talk is about it
        windows = (metadata or {}).get("screen") or []
        if context.teacher:
            windows = []
        answering = bool((metadata or {}).get("claude_answer"))
        help = Help()
        own_lists = False
        plan = None
        voice = None if context.local_tts else context.tts_engine

        async def say(turn: Turn) -> AsyncIterator[str]:
            async for sentence in context.agent_engine.chat(turn):
                # The voice cannot read digits. On the screen they stay
                if not context.teacher:
                    sentence.tts_text = language.rules().say_numbers(sentence.tts_text)
                await tts_manager.speak(sentence, voice, websocket_send)
                yield sentence.text

        async def announce(text: str) -> None:
            async for _ in say(Turn(input_text, metadata={"reply": text, "waiting": True, "skip_memory": True})):
                pass

        of_person = bool((message_id or incognito) and memory.context is context and not event and not self_started)
        news_reply = await news.answered(context, input_text, websocket_send, client_uid, trace_id) if of_person else None
        if (metadata or {}).get("news"):
            news_reply = await news.tell(context, websocket_send, client_uid, trace_id)
        elif not news_reply:
            news.pass_by(context)
        kitchen_reply = None
        if (metadata or {}).get("timer"):
            kitchen_reply = kitchen.rang(metadata["timer"])
        elif answering and kitchen.is_ours(metadata["claude_answer"][0]):
            kitchen_reply = await kitchen.found(context, *metadata["claude_answer"])
        elif of_person and not news_reply:
            kitchen_reply = await kitchen.answered(context, input_text, websocket_send, message_id)
        if of_person and not kitchen_reply:
            kitchen.pass_by()
        if news_reply:
            from_news = read_private = True
            metadata = {**(metadata or {}), "reply": news_reply.text, "memory_reply": news_reply.kept}
            context.news.saying = news_reply.kept
        elif kitchen_reply:
            metadata = {**(metadata or {}), "reply": kitchen_reply.text, "memory_reply": kitchen_reply.kept}
            if kitchen_reply.waiting:
                waiting = kitchen_reply.text
                metadata = {**metadata, "waiting": True}
            kitchen.table.saying = kitchen_reply.kept
        elif of_person:
            t_prep0 = time.perf_counter()
            if pending and len(input_text) < 40 and language.pattern("search.cancel").search(input_text):
                pending.clear()
                pending_context.clear()
                await websocket_send(json.dumps({"type": "claude-cancel"}))
            shown = ""
            if windows and (
                context.talked_about_screen or about_screen(input_text, windows)
            ):
                shown = window_about(input_text, windows)["text"][:MAX_CHARS]
            before_text = " ".join(
                f"«{m['content']}»"
                for m in context.agent_engine.phrases()
                if m["role"] == "user"
            )[-500:]
            mac_res = MacRunResult()
            mac_enabled = bool((getattr(context, "mac_tools_status", None) or {}).get("enabled"))
            recent_turns = [
                f"{user.name() if m['role'] == 'user' else context.character.name}: {m['content']}"
                for m in context.agent_engine.phrases()
            ][-6:]
            recent_dialogue = "\n".join(recent_turns)[-1200:]
            if not watch_toggle_note and not has_just_asked(context):
                plan = await pictures.asked(context, input_text, recent_dialogue)
            has_recent_mac = bool(
                getattr(context, "mac_recent_summary", "")
                and (time.monotonic() - float(getattr(context, "mac_recent_at", 0.0) or 0.0)) < 300.0
            )
            front_app = str(windows[0].get("app") or "") if windows else ""
            watching_now = bool(context.watch_session.enabled)
            has_ra = has_active_read_aloud(context)
            news_note = news.note_about(context, input_text)
            of_dish = kitchen.asks_of_it(input_text)
            prefilter_hit = bool(
                mac_enabled
                and not watch_toggle_note
                and might_need_mac_tools(
                    input_text,
                    flowly=bool((getattr(context, "mac_tools_status", None) or {}).get("flowly")),
                    has_recent_context=has_recent_mac,
                    recent_dialogue="\n".join(recent_turns[-2:]),
                    front_app=front_app,
                    watching_video=watching_now,
                    has_read_aloud=has_ra,
                    recent_calendar=has_recent_mac and "calendar_" in context.mac_recent_summary,
                    just_asked=has_just_asked(context),
                )
            )
            debug_trace.emit(
                "mac_tools",
                "prefilter",
                client_uid=client_uid,
                trace_id=trace_id,
                level="info" if prefilter_hit else "debug",
                msg=f"prefilter={'HIT' if prefilter_hit else 'miss'} (front={front_app or '-'})",
                data={
                    "hit": prefilter_hit,
                    "macEnabled": mac_enabled,
                    "frontApp": front_app,
                    "hasRecentMac": has_recent_mac,
                    "watching": watching_now,
                },
            )
            recent_mac_search_ctx = (
                (getattr(context, "mac_search_context", "") or "") if has_recent_mac else ""
            )
            if plan:
                note = await pictures.fulfil(plan, context, websocket_send, announce, trace_id)
            elif prefilter_hit:
                note, forgot = await memory.note_for(input_text, message_id)
                if not forgot:
                    mac_res = await run_mac_tools(
                        input_text,
                        context,
                        websocket_send,
                        client_uid,
                        screen_summary=shown,
                        before=before_text,
                        recent_dialogue=recent_dialogue,
                        front_app=front_app,
                        watching_video=watching_now,
                        trace_id=trace_id,
                    )
                can_chain_search = (
                    mac_res.handled
                    and not mac_res.mutated
                    and not mac_res.direct_reply
                    and wants_external_search(input_text)
                )
                if (not mac_res.handled or can_chain_search) and not forgot:
                    mac_ctx_for_lookup = mac_res.search_context or recent_mac_search_ctx
                    effective_claude = (
                        context.claude
                        if (not (incognito or of_dish) or wants_external_search(input_text)) and not news_note
                        else "off"
                    )
                    help = await look_up(
                        input_text,
                        shown,
                        effective_claude,
                        user.name(),
                        before=before_text,
                        provider=getattr(context, "claude_provider", "claude"),
                        watch_context=context.watch_session.search_context(),
                        watch_live=context.watch_session.is_live,
                        mac_context=mac_ctx_for_lookup,
                        dialogue=recent_dialogue,
                        anonymize=incognito,
                    )
                    if mac_res.handled and not help.question and help.note in [search_note(p, "unclear") for p in ("claude", "gemini")]:
                        help = Help(language.note("search.not-needed"))
            else:
                effective_claude = (
                    context.claude
                    if (not (incognito or of_dish) or wants_external_search(input_text)) and not news_note
                    else "off"
                )
                (note, forgot), help = await asyncio.gather(
                    memory.note_for(input_text, message_id),
                    look_up(
                        input_text,
                        shown,
                        effective_claude,
                        user.name(),
                        before=before_text,
                        provider=getattr(context, "claude_provider", "claude"),
                        watch_context=context.watch_session.search_context(),
                        watch_live=context.watch_session.is_live,
                        mac_context=recent_mac_search_ctx,
                        dialogue=recent_dialogue,
                        anonymize=incognito,
                    ),
                )
            if (
                not help.question
                and not help.note
                and not plan
                and not pending
                and language.pattern("search.what-was-found").search(input_text)
                and (time.monotonic() - float(getattr(context, "last_search_answered_at", 0.0) or 0.0)) > 180.0
            ):
                help = Help(language.note("search.not-started"))
            t_prep_ms = round((time.perf_counter() - t_prep0) * 1000)
            if help.question or help.note:
                debug_trace.emit(
                    "search",
                    "lookup_decision",
                    client_uid=client_uid,
                    trace_id=trace_id,
                    msg=f"question={help.question or '-'}",
                    data={
                        "provider": getattr(context, "claude_provider", "claude"),
                        "question": help.question,
                        "note": help.note,
                    },
                )
            watch_note = ""
            if context.watch_session.enabled and not (metadata and metadata.get("skip_history", False)):
                context.watch_session.mark_user_turn()
                if context.claude == "on" and may_ask() and not incognito:
                    spoken_brief = context.watch_session.apply_spoken_match(input_text)
                    if spoken_brief:
                        match_label, query = spoken_brief
                        brief_id = uuid.uuid4().hex
                        debug_trace.emit(
                            "watch",
                            "brief_ask",
                            client_uid=client_uid,
                            trace_id=trace_id,
                            msg=f"A live brief is asked for, from his words: «{match_label[:80]}»",
                            data={"id": brief_id, "title": match_label, "question": query, "source": "speech", "live": context.watch_session.is_live},
                        )
                        try:
                            await websocket_send(
                                json.dumps(
                                    {
                                        "type": "watch-brief-ask",
                                        "id": brief_id,
                                        "title": match_label,
                                        "question": query,
                                    },
                                    ensure_ascii=False,
                                )
                            )
                        except Exception as e:
                            logger.warning(f"Failed to send spoken watch-brief-ask: {e}")
                watch_note = context.watch_session.context_note()
            mac_note = "" if plan else mac_res.note or recent_facts_note(context)
            note = "\n\n".join(filter(None, [note, watch_toggle_note, watch_note, mac_note, news_note, kitchen.note_about(), help.note]))
            own_lists = bool(mac_res.steps) and all(step["tool"] in LIST_TOOLS for step in mac_res.steps)
            read_private = bool(mac_res.direct_reply) or any(
                step["tool"] in PRIVATE_TEXT_TOOLS for step in mac_res.steps
            )
            if mac_res.direct_reply:
                metadata = {
                    **(metadata or {}),
                    "reply": mac_res.direct_reply,
                    "memory_reply": mac_res.memory_summary,
                    "memory_note": "",
                }
            else:
                metadata = {**(metadata or {}), "memory_note": note}
            if news_note:
                from_news = read_private = True
                metadata.setdefault("memory_reply", language.note("news.kept.about"))
                context.news.saying = metadata["memory_reply"]
        elif answering:
            reply = await retell(context, *metadata["claude_answer"])
            metadata = {**metadata, "reply": reply}

        proactive_turn = bool(metadata and metadata.get("skip_history", False))
        about = not answering and (
            proactive_turn
            or (
                # A teasing cue names a program, but she must not get the text of its window
                not forgot and not event and not context.teacher and about_screen(input_text, windows)
            )
        )
        if own_lists or plan or from_news:  # "look at my reminders" is not about the screen
            about = context.talked_about_screen = False
        if answering or (metadata or {}).get("reply"):
            images = None
        elif about or context.talked_about_screen or context.watch_session.enabled:  # one more phrase for "and when?"
            note = (metadata or {}).get("memory_note", "")
            seen = screen_note(input_text, windows)
            if not proactive_turn and any(img.get("clicks") for img in images or []):
                seen = "\n\n".join(filter(None, [seen, language.note("screen-clicks")]))
            read_private = read_private or bool(seen)
            note = "\n\n".join(filter(None, [note, seen]))
            # While watching video together, prepend 2 recent episode frames before the current screenshot
            # so gemma4:12b can see the action unfold (e.g. goalkeeper pass -> opponent intercept)
            if context.watch_session.enabled and not proactive_turn:
                ep = context.watch_session.episode_images(max_frames=3, max_age_s=10.0)
                if images:
                    existing_data = {img.get("data") for img in images if isinstance(img, dict)}
                    prev_frames = [f for f in ep if f.get("data") not in existing_data][-2:]
                    if prev_frames:
                        images = [*prev_frames, *images]
                elif ep:
                    images = ep
                if images and len(images) > 1:
                    note = "\n\n".join(
                        filter(
                            None,
                            [
                                note,
                                language.note("video.frames", count=len(images)),
                            ],
                        )
                    )
            metadata = {**(metadata or {}), "memory_note": note}
        else:
            images = None
        if not answering:
            context.talked_about_screen = about and not proactive_turn
        if images:
            logger.info(f"With {len(images)} images")

        if help.question and not forgot:
            extra_mac_ctx = mac_res.note if mac_res.handled and mac_res.note else ""
            ask = start(
                context.character.id,
                help.question,
                input_text,
                message_id,
                record=not incognito,
                extra_context=extra_mac_ctx,
            )
            await websocket_send(json.dumps(ask))
            waiting = help.waiting or (
                language.note("search.waiting-after-letter")
                if mac_res.handled and any(st.get("tool") in ("mail_current", "mail_read") for st in mac_res.steps)
                else waiting_phrase()
            )
            metadata = {
                **metadata,
                "reply": waiting,
                "waiting": True,
                "memory_note": "",
            }

        added = (metadata or {}).get("memory_note", "")
        if len(added) + len(input_text) > LONG_ADDITION:
            memory.cold = True

        turn = Turn(input_text, [img["data"] for img in images or []], metadata or {})

        try:
            t_llm0 = time.perf_counter()
            async for text in say(turn):
                if not t_llm_first_ms:
                    t_llm_first_ms = round((time.perf_counter() - t_llm0) * 1000)
                if full_response and text and not full_response[-1].isspace() and not text[0].isspace():
                    full_response += " "
                full_response += text
            t_llm_total_ms = round((time.perf_counter() - t_llm0) * 1000)
            logger.info(
                f"Turn timing: asr={t_asr_ms}ms prep={t_prep_ms}ms "
                f"llm_first={t_llm_first_ms}ms llm_total={t_llm_total_ms}ms "
                f"before_playback={round((time.perf_counter() - t_start) * 1000)}ms"
            )
            debug_trace.emit(
                "llm",
                "response_done",
                client_uid=client_uid,
                trace_id=trace_id,
                ms=t_llm_total_ms,
                msg=f"A reply about what was read, {len(full_response)} characters" if read_private else full_response[:200],
                data={
                    "asrMs": t_asr_ms,
                    "prepMs": t_prep_ms,
                    "ttftMs": t_llm_first_ms,
                    "llmTotalMs": t_llm_total_ms,
                    "totalMs": round((time.perf_counter() - t_start) * 1000),
                    **({} if read_private else {"response": full_response}),
                    "localTts": bool(getattr(context, "local_tts", False)),
                },
                live={"response": full_response} if read_private else None,
            )

        except Exception as e:
            logger.exception(f"Error processing agent response stream: {e}")
            debug_trace.emit("llm", "stream_error", client_uid=client_uid, trace_id=trace_id, level="error", msg=str(e))
            await websocket_send(
                json.dumps(
                    {
                        "type": "error",
                        "message": f"Error processing agent response: {str(e)}",
                    }
                )
            )

        if tts_manager.task_list:
            await asyncio.gather(*tts_manager.task_list)
            await websocket_send(json.dumps({"type": "backend-synth-complete"}))

        await finalize_conversation_turn(tts_manager, websocket_send, client_uid)

        finish_read_aloud_turn(context)

        if context.history_uid and full_response and not waiting and not incognito:
            store_message(
                conf_uid=context.character.id,
                history_uid=context.history_uid,
                role="ai",
                content=(metadata or {}).get("memory_reply") or full_response,
                name=context.character.name,
            )
            if not from_news:
                logger.bind(private=True).info(f"AI response: {full_response}")

        if (metadata or {}).get("watch_reaction") and full_response:
            context.watch_session.record_reaction(
                full_response,
                tone=str((metadata or {}).get("watch_tone") or ""),
            )

        if forgot and message_id and not incognito:
            # Her reply names what was forgotten
            set_forgotten(context.character.id, messages=[message_id])

        return full_response

    except asyncio.CancelledError:
        if (
            input_text
            and not skip_history
            and not answering
            and not forgot
            and not event
        ):
            context.agent_engine.record_interrupted_user_input(input_text)
        logger.info("The turn was cancelled")
        debug_trace.emit("turn", "cancelled", client_uid=client_uid, trace_id=(metadata or {}).get("trace_id"), level="warn", msg="Turn cancelled (interrupted)")
        try:
            await websocket_send(json.dumps({"type": "control", "text": "conversation-chain-end"}))
        except Exception:
            pass
        raise
    except Exception as e:
        logger.error(f"Error in conversation chain: {e}")
        debug_trace.emit("turn", "error", client_uid=client_uid, trace_id=(metadata or {}).get("trace_id"), level="error", msg=str(e))
        await websocket_send(
            json.dumps({"type": "error", "message": f"Conversation error: {str(e)}"})
        )
        raise
    finally:
        if forgot:
            memory.stale = True  # take it out of the current talk too
        if from_news:
            context.news.saying = ""
        kitchen.table.saying = ""
        memory.end_turn()
        tts_manager.clear()
