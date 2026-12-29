"""The talk that is going on now: what was said and what to send to the model."""

from typing import Any, AsyncIterator

from loguru import logger

from ..chat_history_manager import get_history
from .llm import OllamaLLM
from .pipeline import to_sentences
from .types import Sentence, Turn

# The model reads at most 32768 tokens, Russian text takes about 3.6 characters
# per token; the rest is for the persona, a screenshot and the answer
MAX_CONTEXT_CHARS = 48_000


class Agent:
    def __init__(
        self, llm: OllamaLLM, system: str = "", faster_first_response: bool = False
    ):
        self._llm = llm
        # role and content as the model gets them, "event": not his words but what happened
        self._memory: list[dict[str, Any]] = []
        self._interrupt_handled = False
        self._faster_first_response = faster_first_response
        self.set_system(system)

    def set_system(self, system: str) -> None:
        self._system = system

    def _add_message(self, content: str, role: str, event: bool = False) -> None:
        if not content and role == "assistant":
            return
        message = {"role": role, "content": content} | ({"event": True} if event else {})
        if self._memory and self._memory[-1] == message:
            return
        self._memory.append(message)

    def set_memory_from_history(self, conf_uid: str, history_uid: str) -> None:
        """Go on with a stored talk."""
        self._memory = [
            {
                "role": "assistant" if msg["role"] == "ai" else "user",
                "content": msg["content"],
                **({"event": True} if msg["role"] == "event" else {}),
            }
            for msg in get_history(conf_uid, history_uid)
        ]
        self.trim_context()
        logger.info(f"Loaded {len(self._memory)} messages from history.")

    def trim_context(self, limit: int = MAX_CONTEXT_CHARS) -> bool:
        """Drop the older half of a long talk; long-term memory can still find it.

        Half at once: each cut makes the model read the whole prompt again.
        """
        size = sum(len(m["content"]) for m in self._memory)
        if size <= limit:
            return False
        while size > limit // 2 or (self._memory and self._memory[0]["role"] != "user"):
            size -= len(self._memory.pop(0)["content"])
        return True

    def texts_in_context(self) -> list[str]:
        return [m["content"] for m in self._memory]

    def context_messages(self) -> list[dict[str, Any]]:
        """The unchanging beginning of the next request."""
        return [{"role": "system", "content": self._system}, *self._messages()]

    def _messages(self) -> list[dict[str, Any]]:
        """The talk in the form the model takes."""
        return [{"role": m["role"], "content": m["content"]} for m in self._memory]

    def phrases(self) -> list[dict[str, Any]]:
        """What the two really said: without events and marks of an interruption."""
        return [
            m
            for m in self._memory
            if m["role"] in ("user", "assistant")
            and not m.get("event")
            and m["content"].strip()
            and m["content"] != "[Interrupted by user]"
        ]

    def drop_last_exchange(self) -> None:
        """Take his last phrase and the reply out of the current talk."""
        while self._memory and self._memory.pop()["role"] != "user":
            pass

    def record_interrupted_user_input(self, text: str) -> None:
        """Keep a phrase that was interrupted before the model got it."""
        content = (text or "").strip()
        if not content:
            return
        for m in reversed(self._memory[-3:]):
            if m.get("role") == "user" and m.get("content") == content:
                return
        msg = {"role": "user", "content": content}
        if self._memory and self._memory[-1].get("content") == "[Interrupted by user]":
            self._memory.insert(len(self._memory) - 1, msg)
        else:
            self._memory.append(msg)

    def handle_interrupt(self, heard_response: str) -> None:
        """Keep only the part of the reply that was heard."""
        if self._interrupt_handled:
            return
        self._interrupt_handled = True
        if self._memory and self._memory[-1]["role"] == "assistant":
            self._memory[-1]["content"] = heard_response + "..."
        elif heard_response:
            self._memory.append(
                {"role": "assistant", "content": heard_response + "..."}
            )
        self._memory.append({"role": "system", "content": "[Interrupted by user]"})
        logger.info("The reply was interrupted")

    def _to_messages(self, turn: Turn) -> list[dict[str, Any]]:
        """The whole request. His phrase also goes into the talk."""
        # Normally done between turns, this is for the case there was no pause
        self.trim_context(MAX_CONTEXT_CHARS * 5 // 4)
        messages = self._messages()
        # Next to the end, so the cached beginning of the prompt stays the same.
        # Not saved: these are not the user's words.
        if note := turn.metadata.get("memory_note"):
            messages.append({"role": "system", "content": note})
        text = turn.text
        if turn.images:
            text += "\n\n[User has also provided images]"
        text = text.strip()
        content: list[dict[str, Any]] = []
        if text:
            content.append({"type": "text", "text": text})
        for image in turn.images:
            if isinstance(image, str) and image.startswith("data:image"):
                url = {"url": image, "detail": "auto"}
                content.append({"type": "image_url", "image_url": url})
            else:
                logger.error("An image came in an unknown form and was left out")
        if not content:
            logger.warning("Nothing was said")
            return messages
        messages.append({"role": "user", "content": content})
        if not turn.metadata.get("skip_memory"):
            self._add_message(text or "[User provided image(s)]", "user", bool(turn.metadata.get("event")))
        return messages

    async def _reply(self, turn: Turn) -> AsyncIterator[str]:
        self._interrupt_handled = False
        messages = self._to_messages(turn)
        if reply := turn.metadata.get("reply"):  # already known, only to be spoken
            yield reply
            if not turn.metadata.get("waiting"):
                self._add_message(
                    turn.metadata.get("memory_reply") or reply, "assistant"
                )
            return
        # Already known and spoken while the model thinks about the rest
        said = turn.metadata.get("opening") or ""
        if said:
            said += " "
            yield said
        async for piece in self._llm.chat_completion(messages, self._system):
            yield piece
            said += piece
        self._add_message(turn.metadata.get("memory_reply") or said, "assistant")

    async def chat(self, turn: Turn) -> AsyncIterator[Sentence]:
        async for sentence in to_sentences(
            self._reply(turn), self._faster_first_response
        ):
            yield sentence
