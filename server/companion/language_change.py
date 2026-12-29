"""Another language of the talk while the server runs: its ears and its voice are downloaded, then used at once.

The app asks for it in the window of the first start and in its menu, and shows how far it is.
"""

import asyncio
from typing import Awaitable, Callable

from fastapi import APIRouter, HTTPException
import httpx
from loguru import logger
from pydantic import BaseModel, Field

from . import catalog, characters, language, user
from .asr import SpeechRecognizer
from .config import PROFILE, Config, Person, config_for, read_yaml, write_yaml
from .languages import rules_of
from .service_context import ServiceContext

ROLES = ("hearing", "voice")


class Wish(BaseModel):
    language: str = Field(max_length=20)
    # Where the person lives, in the new language: what they have now is written in the old one
    country: str = Field("", max_length=60)


def missing(config: Config) -> list[catalog.Model]:
    """What the settings for this language name and this computer does not have."""
    now = config.model_dump()
    return [m for m in catalog.load().models if m.role in ROLES and m.used(now) and not m.installed(set())]


def to_download(person: Person, id: str) -> int:
    """Megabytes that this language needs first."""
    return round(sum(m.disk_gb for m in missing(config_for(person.model_copy(update={"language": id})))) * 1000)


def translated(person: Person, wish: Wish) -> Person:
    """The same person for a talk in the new language."""
    home = person.home_town
    home = home.model_copy(update={"name": home.local or home.name, "heard_as": []})
    country = rules_of(wish.language).in_country(wish.country.strip())
    return person.model_copy(update={"language": wish.language, "home_town": home, "in_country": country})


class LanguageChange:
    def __init__(self, context: ServiceContext, reconnect: Callable[[], Awaitable[None]]):
        self.context, self.reconnect = context, reconnect
        self._task: asyncio.Task | None = None
        self._doing = {}

    def state(self) -> dict:
        person = self.context.config.person
        return {
            "language": person.language,
            "available": {id: to_download(person, id) for id in language.available()},
            "busy": bool(self._task and not self._task.done()),
            **self._doing,
        }

    def ask(self, wish: Wish) -> dict:
        if wish.language not in language.available():
            raise HTTPException(404, f"There is no language {wish.language!r}")
        busy = self._task and not self._task.done()
        if not busy and wish.language != self.context.config.person.language:
            self._doing = {"wanted": wish.language, "model": "", "progress": "", "problem": ""}
            self._task = asyncio.create_task(self._change(wish))
        return self.state()

    async def _change(self, wish: Wish) -> None:
        try:
            for model in missing(config_for(translated(self.context.config.person, wish))):
                self._doing |= {"model": model.title, "progress": ""}
                await asyncio.to_thread(catalog.download, model, lambda text: self._doing.update(progress=text))
            self._doing |= {"model": "", "progress": ""}
            # Only now: the person may have changed what is known about them during the download
            person = translated(self.context.config.person, wish)
            config = config_for(person)
            ears = await asyncio.to_thread(lambda: SpeechRecognizer(**config.asr_config.model_dump()))
            # Only what the person has written: a server that nobody has set up yet stays so
            write_yaml(PROFILE, (read_yaml(PROFILE) if PROFILE.exists() else {}) | person.model_dump(include={"language", "home_town", "in_country"}))
            user.set_user(person)
            self.context.config, self.context.asr_engine = config, ears
            character = self.context.character
            self.context.use(character if characters.has_own() else characters.load_character(talk=wish.language), person)
            await self.reconnect()
            self._doing = {}
        except httpx.HTTPError as e:
            logger.warning(f"The language was not changed: {e!r}")
            self._doing |= {"problem": "no-internet"}
        except Exception as e:
            logger.exception("The language was not changed")
            self._doing |= {"problem": str(e)[:300] or type(e).__name__}


def init_language_routes(context: ServiceContext, reconnect: Callable[[], Awaitable[None]]) -> APIRouter:
    router, change = APIRouter(), LanguageChange(context, reconnect)

    @router.get("/setup/language")
    def state() -> dict:
        return change.state()

    @router.post("/setup/language")
    async def ask(wish: Wish) -> dict:
        return change.ask(wish)

    return router
