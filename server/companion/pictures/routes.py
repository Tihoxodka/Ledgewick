"""The portrait and the outfits for the window of the app. Only the app gets them, and nothing here belongs to a talk."""

import asyncio
import base64
from dataclasses import dataclass, field

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
import httpx
from pydantic import BaseModel, Field

from .. import language
from ..language import fill
from ..long_term_memory import memory
from ..teacher.lesson import teacher
from .looks import PORTRAIT, Album, Looks
from .studio import KLEIN, NotDrawn, Order, studio
from .texts import allowed, ask, grown_up, text, texts

OWNER = "window"
TEXT = {"type": "string"}


class Renders(BaseModel):
    images: list[str] = Field(min_length=1, max_length=3)  # JPEG or PNG in base64
    model: str = Field("", max_length=200)


class Words(BaseModel):
    """What the person has in the window: the text as they left it, and maybe a wish."""

    look: str = Field("", max_length=3000)
    clothes: str = Field("", max_length=1000)
    words: str = Field("", max_length=500)


class Wish(BaseModel):
    words: str = Field(min_length=2, max_length=500)


@dataclass
class Draft:
    """A portrait that is not accepted yet. Only in the memory."""

    look: str = ""
    top: str = ""  # a portrait that hears of shoes shows them
    clothes: str = ""
    model: str = ""
    shown: dict[str, str] = field(default_factory=dict)
    portrait: bytes = b""


def only_the_app(request: Request) -> None:
    if "x-ledgewick-app" not in request.headers:
        raise HTTPException(403)


def init_picture_routes(context) -> APIRouter:
    router = APIRouter(prefix="/pictures", dependencies=[Depends(only_the_app)])
    draft = Draft()

    def album() -> Album:
        return Album(context.character)

    def state() -> dict:
        now = album() if studio.installed else None
        shown = (now.looks.shown if now.looks.shown.get("language") == language.current().id else {}) if now else {}
        return {
            "installed": studio.installed,
            "busy": studio.busy,
            "portrait": bool(now and now.ready),
            "model": now.looks.model if now else "",
            "look": shown.get("look", now.looks.look if now else ""),
            "outfits": [{**one.model_dump(), "worn": one.id == now.looks.wears} for one in now.looks.outfits] if now else [],
        }

    def draft_state() -> dict:
        return {
            "look": draft.shown.get("look", ""), "clothes": draft.shown.get("clothes", ""),
            "picture": base64.b64encode(draft.portrait).decode(),
        }

    def may_draw() -> None:
        if not studio.installed:
            raise HTTPException(404)
        if studio.busy or teacher.goes_on or memory.talks or not memory.context:  # without the app nobody has told which model talks
            raise HTTPException(409)

    async def draw(order: Order) -> bytes:
        try:
            return await studio.draw(order, OWNER)
        except NotDrawn as e:
            raise HTTPException(409 if str(e) == "busy" else 502) from None
        finally:
            memory.cold = True

    async def decent(description: str) -> None:
        if not await allowed(description):
            raise HTTPException(422)

    async def model(work):
        """An answer of the talking model that cannot be read is not the fault of the person."""
        try:
            return await work
        except (httpx.HTTPError, ValueError, KeyError):
            raise HTTPException(502) from None

    async def translate() -> None:
        shown = {"look": draft.look, "clothes": draft.clothes}
        if language.current().id != "en":
            shown = await ask(text("translate", language=language.note("pictures.language"), **shown), {"look": TEXT, "clothes": TEXT})
        draft.shown = {"language": language.current().id, **shown}

    def dressed_now(now: Album) -> None:
        """The talk that goes on learns it too."""
        if memory.context:
            memory.context.persona_changed()
            memory.cold = True

    @router.get("")
    def show() -> dict:
        return state()

    @router.get("/{id}.png")
    def picture(id: str) -> Response:
        found = album().picture(id) if id == PORTRAIT or id.isdecimal() else None
        if not found:
            raise HTTPException(404)
        return Response(found, media_type="image/png", headers={"Cache-Control": "no-store"})

    @router.post("/describe")
    async def describe(renders: Renders) -> dict:
        may_draw()
        form = texts()["form"]
        prompt = "\n".join([texts()["describe"], *(f"- {name}: {about}" for name, about in form.items())])
        seen = await model(ask(prompt, {name: TEXT for name in form}, images=renders.images))
        seen = {name: value.strip().rstrip(".") for name, value in seen.items()}
        draft.look = grown_up(fill(texts()["look"], **seen))
        draft.top, draft.clothes = seen["top"], fill(texts()["clothes"], **seen)
        draft.model, draft.portrait = renders.model, b""
        await model(translate())
        return draft_state()

    @router.post("/again")
    async def again(wish: Words) -> dict:
        """What the person has changed goes into the description, then the portrait is drawn."""
        may_draw()
        if not draft.look:  # the saved one is corrected
            now = album()
            if not now.ready:
                raise HTTPException(404)
            draft.look, draft.clothes, draft.model = now.looks.look, now.worn.clothes, now.looks.model
            draft.top = draft.clothes.split(";")[0]
            draft.shown = {"language": language.current().id, "look": now.looks.shown.get("look", draft.look), "clothes": draft.clothes}
        edited = {"look": wish.look.strip(), "clothes": wish.clothes.strip()}
        wishes = []
        if all(edited.values()) and any(edited[part] != draft.shown[part].strip() for part in edited):
            wishes.append(text("wish-edited", **edited))
        if wish.words.strip():
            wishes.append(text("wish-words", words=wish.words.strip()))
        if wishes:
            new = await model(ask(
                text("correct", look=draft.look, clothes=draft.clothes, wish="\n\n".join(wishes)), {"look": TEXT, "clothes": TEXT, "top": TEXT}
            ))
            await model(decent(f"{new['look']} {new['clothes']}"))
            draft.look, draft.clothes, draft.top = grown_up(new["look"]), new["clothes"], new["top"]
            await model(translate())
        else:
            await model(decent(f"{draft.look} {draft.clothes}"))
        words = album().words()
        draft.portrait = await draw(Order(text("portrait", adult=words["adult"], look=draft.look, clothes=draft.top)))
        return draft_state()

    @router.post("/accept")
    async def accept() -> dict:
        """The portrait is right: she is drawn as a whole, that is the first outfit."""
        may_draw()
        if not draft.portrait:
            raise HTTPException(404)
        now = album()
        full = await draw(Order(text("full-length", **now.words(), clothes=draft.clothes), KLEIN, [draft.portrait]))
        looks = Looks(look=draft.look, model=draft.model, shown={"language": draft.shown["language"], "look": draft.shown["look"]})
        now.begin(looks, draft.portrait, draft.clothes, language.note("pictures.first-outfit"), full)
        draft.look, draft.portrait = "", b""
        dressed_now(now)
        return state()

    @router.post("/outfits")
    async def new_outfit(wish: Wish) -> dict:
        may_draw()
        now = album()
        if not now.ready:
            raise HTTPException(404)
        asked = await model(ask(
            text("new-clothes", words=wish.words, clothes=now.worn.clothes, language=language.note("pictures.language")),
            {"about_clothes": {"type": "boolean"}, "clothes": TEXT, "name": TEXT},
        ))
        if not asked["about_clothes"]:
            raise HTTPException(422)
        await model(decent(f"A grown-up wears {asked['clothes']} It was asked for with these words: {wish.words}"))
        picture = await draw(Order(text("other-clothes", **now.words(), clothes=asked["clothes"]), KLEIN, [now.picture(now.worn.id)]))
        now.add(asked["name"][:60], asked["clothes"], picture)
        dressed_now(now)
        return state()

    @router.post("/outfits/{id}")
    def wear(id: str) -> dict:
        now = album()
        if not now.picture(id) or id == PORTRAIT:
            raise HTTPException(404)
        now.wear(id)
        dressed_now(now)
        return state()

    @router.delete("/outfits/{id}")
    def drop(id: str) -> dict:
        now = album()
        try:
            now.drop(id)
        except ValueError:
            raise HTTPException(409) from None
        return state()

    @router.post("/forget")
    def forget() -> dict:
        """The draft is thrown away: the next correction begins from the portrait that is kept."""
        draft.look, draft.portrait = "", b""
        return {}

    @router.post("/cancel")
    async def cancel() -> dict:
        studio.cancel(OWNER)
        await asyncio.sleep(0)
        return {}

    return router
