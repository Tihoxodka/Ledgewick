"""The connection to the talking model."""

import atexit
import re
from typing import Any, AsyncIterator

import httpx
from loguru import logger
from openai import APIConnectionError, APIError, AsyncOpenAI, RateLimitError

from ..pictures.studio import studio


class OllamaLLM:
    """A model in Ollama. It keeps no talk: every request carries all of it."""

    # Thinking delays the first spoken word by seconds
    EXTRA_BODY = {"reasoning_effort": "none"}

    def __init__(
        self,
        model: str,
        base_url: str,
        temperature: float = 1.0,
        context: int = 32768,
        keep_alive: float = -1,
        unload_at_exit: bool = True,
    ):
        self.model = model
        self.base_url = base_url
        self._ollama = base_url.removesuffix("/v1")
        self.temperature = temperature
        self.context = context
        self.keep_alive = keep_alive
        self._client = AsyncOpenAI(base_url=base_url, api_key="ollama")
        self._load()
        if unload_at_exit:
            atexit.register(self._unload)

    def _native(self, **body) -> None:
        """A request to Ollama's own interface: the common one cannot load a model."""
        httpx.post(
            f"{self._ollama}/api/chat", json={"model": self.model, "stream": False, **body}, timeout=None
        ).raise_for_status()

    def _load(self) -> None:
        logger.info(f"Loading {self.model}")
        try:
            self._warm_up()
        except httpx.HTTPError as e:
            logger.critical(f"The model did not load, is Ollama running? {e!r}")
            return
        try:
            self._widen()
        except (httpx.HTTPError, ValueError) as e:
            logger.warning(f"It is not known how much of a talk the model sees: {e!r}")

    def _warm_up(self) -> None:
        # One token: after the computer sleeps, the first generation takes
        # seconds even if the model is loaded
        self._native(
            keep_alive=self.keep_alive,
            messages=[{"role": "user", "content": "Hi"}],
            options={"num_predict": 1},
            think=False,
        )

    def _loaded(self) -> dict[str, Any]:
        """What Ollama says about the model while it is in the memory."""
        answer = httpx.get(f"{self._ollama}/api/ps", timeout=10).raise_for_status().json()
        names = (self.model, f"{self.model}:latest")
        return next((m for m in answer.get("models", []) if m.get("name") in names), {})

    def _widen(self) -> None:
        """Gives the model the context it needs if Ollama has taken a shorter one.

        On a computer with less than 24 GB of video memory that is 4096 tokens, and Ollama then drops the beginning of
        a talk without a word. A request of the common interface cannot ask for more, so the model gets a second name
        with this setting. It is the same file, nothing is downloaded.
        """
        now = self._loaded()
        if now.get("context_length", self.context) < self.context:
            wide = f"{self.model}-{self.context // 1024}k"
            logger.info(f"Ollama gives {self.model} only {now['context_length']} tokens, making {wide}")
            httpx.post(
                f"{self._ollama}/api/create",
                json={"model": wide, "from": self.model, "parameters": {"num_ctx": self.context}, "stream": False},
                timeout=60,
            ).raise_for_status()
            self._unload()
            self.model = wide
            self._warm_up()
            now = self._loaded()
        if now.get("size_vram", 0) < now.get("size", 0):
            logger.warning("A part of the model works on the processor, she will answer slowly. See: python manage.py doctor")

    def _unload(self) -> None:
        try:
            self._native(keep_alive=0)
        except httpx.HTTPError as e:
            logger.warning(f"The model was not unloaded: {e!r}")

    async def chat_completion(
        self, messages: list[dict[str, Any]], system: str = ""
    ) -> AsyncIterator[str]:
        """The reply, piece by piece."""
        if system:
            messages = [{"role": "system", "content": system}, *messages]
        # Screenshots are private, keep them out of the log
        log_text = re.sub(r"data:image[^'\"]*", "<image>", str(messages))
        logger.debug(f"Messages: {log_text}")
        stream = None
        await studio.over()
        try:
            stream = await self._client.chat.completions.create(
                messages=messages,
                model=self.model,
                stream=True,
                temperature=self.temperature,
                extra_body=self.EXTRA_BODY,
            )
            async for chunk in stream:
                if chunk.choices and (text := chunk.choices[0].delta.content):
                    yield text
        except APIConnectionError as e:
            logger.error(f"No connection to the model: {e.__cause__!r}")
            yield "Error calling the chat endpoint: Connection error. See the logs for details."
        except RateLimitError as e:
            logger.error(f"The model refuses, too many requests: {e.response}")
            yield "Error calling the chat endpoint: Rate limit exceeded. See the logs for details."
        except APIError as e:
            logger.error(f"The model {self.model} at {self.base_url} failed: {e}")
            yield "Error calling the chat endpoint: Error occurred while generating response. See the logs for details."
        finally:
            # An interrupted reply must stop being generated
            if stream:
                await stream.close()
