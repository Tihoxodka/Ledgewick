"""Draws with stable-diffusion.cpp while the talking model is out of the video memory.

Whoever needs the talking model waits in `over()`. A drawing is a task of its own: a turn that was cancelled, a lost connection
or an error do not leave the talking model unloaded. Nothing of a picture is written anywhere: the description and the picture go
through a local connection, and what the program prints is thrown away.
"""

import asyncio
import base64
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import os
from pathlib import Path
import random
import shutil
import socket
import time
from typing import Awaitable, Callable

import httpx
from loguru import logger

from .. import catalog
from ..gpu_clocks import clocks

PROGRAM = "stable-diffusion-cpp"
# The ids of the catalogue: the model, its VAE, how many steps it needs
KLEIN = ("flux2-klein-4b", "flux2-vae", 4)  # by reference pictures
Z_IMAGE = ("z-image-turbo", "z-image-vae", 8)  # by words alone
WORDS = "qwen3-4b-encoder"
TALL, WIDE, SQUARE = (896, 1152), (1152, 896), (1024, 1024)
LIMIT = 180  # seconds for one picture with everything around it. Usually 12 to 20
LEAVING = 30
STARTING = 90
TICK = 8  # the app thinks that the server is lost after 45 s of silence


class NotDrawn(Exception):
    """Why there is no picture: busy, failed or cancelled."""


@dataclass
class Order:
    prompt: str
    model: tuple = Z_IMAGE
    references: list[bytes] = field(default_factory=list)
    size: tuple[int, int] = TALL
    seed: int = field(default_factory=lambda: random.randrange(1, 2**31))


class Studio:
    def __init__(self):
        self.installed = False
        self._talk = None  # the talking model, an OllamaLLM
        self._task: asyncio.Task | None = None
        self._owner = ""
        self._cancelled = False
        self._program: Path | None = None
        self._files: dict[str, Path] = {}

    def open(self, talk) -> None:
        """At the start of the server."""
        self._talk = talk
        models = catalog.load().of("pictures")
        self.installed = all(model.installed(set()) for model in models)
        if self.installed:
            files = {m.id: m.folder() / (m.source.files or [m.source.file.rsplit("/", 1)[-1]])[0] for m in models}
            self._program = files.pop(PROGRAM)
            self._files = files

    @property
    def busy(self) -> bool:
        return bool(self._task and not self._task.done())

    async def over(self) -> None:
        """Returns when the talking model may be used."""
        while self.busy:
            await asyncio.wait([self._task])

    def cancel(self, owner: str) -> None:
        """The person pressed Stop, or their app is gone. The talking model comes back all the same."""
        if self.busy and self._owner == owner and not self._cancelled:
            self._cancelled = True
            self._task.cancel()

    async def draw(
        self,
        order: Order,
        owner: str,
        ready: Callable[[bytes], Awaitable[None]] | None = None,
        tick: Callable[[], Awaitable[None]] | None = None,
    ) -> bytes:
        """The picture, PNG. `ready` gets it before the talking model is back, also if nobody waits here any more."""
        if self.busy or not self.installed:
            raise NotDrawn("busy")
        self._owner, self._cancelled = owner, False
        task = self._task = asyncio.create_task(self._draw(order, ready, tick))
        task.add_done_callback(lambda done: done.cancelled() or done.exception())  # read, else asyncio complains about it
        try:
            return await asyncio.shield(task)
        except asyncio.CancelledError:
            if task.cancelled():  # the drawing and not the one who waits for it
                raise NotDrawn("cancelled") from None
            raise

    async def _draw(self, order: Order, ready, tick) -> bytes:
        began = time.monotonic()
        ticking = asyncio.create_task(self._tick(tick))
        try:
            async with asyncio.timeout(LIMIT):
                await self._make_room()
                async with self._running(order.model) as address:
                    picture = await self._ask(address, order)
            if ready:
                try:
                    await ready(picture)
                except Exception as e:
                    logger.warning(f"The picture did not reach the app: {type(e).__name__}")
            logger.info(f"A picture was drawn in {time.monotonic() - began:.1f} s")
            return picture
        except (TimeoutError, OSError, httpx.HTTPError, KeyError, ValueError) as e:
            # Not the text of the error: it may repeat the description
            logger.error(f"No picture after {time.monotonic() - began:.1f} s: {type(e).__name__}")
            raise NotDrawn("failed") from None
        finally:
            await self._bring_back()
            ticking.cancel()

    @staticmethod
    async def _tick(tell) -> None:
        while True:
            clocks.hold()
            if tell:
                try:
                    await tell()
                except Exception:
                    tell = None  # the app is gone
            await asyncio.sleep(TICK)

    # --- The talking model ---

    async def _ollama(self, http: httpx.AsyncClient, **body) -> None:
        answer = await http.post(f"{self._talk._ollama}/api/chat", json={"model": self._talk.model, "stream": False, **body})
        answer.raise_for_status()

    async def _make_room(self) -> None:
        """A request that is still being answered ends first and may keep the model loaded: ask until it is gone."""
        async with httpx.AsyncClient(timeout=LEAVING, trust_env=False) as http, asyncio.timeout(LEAVING):
            while True:
                await self._ollama(http, keep_alive=0)
                for _ in range(20):
                    loaded = (await http.get(f"{self._talk._ollama}/api/ps")).raise_for_status().json().get("models") or []
                    if not any(m.get("name", "").removesuffix(":latest") == self._talk.model.removesuffix(":latest") for m in loaded):
                        return
                    await asyncio.sleep(0.1)

    async def _bring_back(self) -> None:
        async with httpx.AsyncClient(timeout=120, trust_env=False) as http:
            for pause in (0.5, 1, 2, 5, 0):
                try:
                    return await self._ollama(
                        http, keep_alive=self._talk.keep_alive, messages=[{"role": "user", "content": "Hi"}], options={"num_predict": 1}, think=False
                    )
                except httpx.HTTPError as e:
                    logger.warning(f"The talking model has not come back yet: {type(e).__name__}")
                    await asyncio.sleep(pause)
        logger.error("The talking model did not come back, the next phrase will load it")

    # --- The program ---

    @asynccontextmanager
    async def _running(self, model: tuple):
        """The program lives for one picture. It dies with the server too."""
        weights, vae, _ = model
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        folder = self._program.parent
        guard = ["setpriv", "--pdeathsig", "KILL"] if shutil.which("setpriv") else []
        process = await asyncio.create_subprocess_exec(
            *guard, str(self._program), "--listen-ip", "127.0.0.1", "--listen-port", str(port),
            "--diffusion-model", str(self._files[weights]), "--vae", str(self._files[vae]), "--llm", str(self._files[WORDS]),
            "--cfg-scale", "1.0", "--eager-load", "--no-media-view",
            cwd=folder,
            env={**{k: v for k, v in os.environ.items() if k in ("PATH", "CUDA_CACHE_PATH", "CUDA_VISIBLE_DEVICES")}, "LD_LIBRARY_PATH": str(folder)},
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        address = f"http://127.0.0.1:{port}"
        try:
            async with httpx.AsyncClient(timeout=5, trust_env=False) as http, asyncio.timeout(STARTING):
                while True:
                    if process.returncode is not None:
                        raise OSError("the drawing program has stopped")
                    try:
                        if (await http.get(f"{address}/sdcpp/v1/capabilities")).status_code == 200:
                            break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(0.05)
            yield address
        finally:
            if process.returncode is None:
                process.kill()  # it has nothing to save
            await process.wait()  # only now the video memory is free

    @staticmethod
    async def _ask(address: str, order: Order) -> bytes:
        width, height = order.size
        async with httpx.AsyncClient(base_url=address, timeout=30, trust_env=False) as http:
            job = (await http.post("/sdcpp/v1/img_gen", json={
                "prompt": order.prompt, "width": width, "height": height, "seed": order.seed,
                "ref_images": [base64.b64encode(one).decode() for one in order.references],
                "sample_params": {"sample_steps": order.model[2], "sample_method": "euler", "guidance": {"txt_cfg": 1.0}},
                "output_format": "png", "embed_image_metadata": False,
            })).raise_for_status().json()
            while True:
                state = (await http.get(job["poll_url"])).raise_for_status().json()
                if state["status"] == "completed":
                    return base64.b64decode(state["result"]["images"][0]["b64_json"])
                if state["status"] not in ("queued", "generating"):
                    raise ValueError(state["status"])
                await asyncio.sleep(0.1)


studio = Studio()
