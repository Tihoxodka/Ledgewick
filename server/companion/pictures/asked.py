"""A picture in the talk: the person's own phrase asks for it, the talking model describes it, says so and leaves the video card."""

import base64
from dataclasses import dataclass
import json
import random
import time
from typing import Awaitable, Callable
import uuid

import httpx
from loguru import logger

from .. import debug_trace, language
from ..long_term_memory import memory
from ..teacher.lesson import teacher
from .looks import PORTRAIT, album_for
from .studio import KLEIN, SQUARE, TALL, WIDE, Z_IMAGE, NotDrawn, Order, studio
from .texts import allowed, text, texts

FORM = {
    "kind": {"type": "string", "enum": ["none", "thing", "herself", "clothes"]},
    "scene": {"type": "string"},
    "clothes": {"type": "string"},
    "outfit": {"type": "integer"},
    "name": {"type": "string"},
    "shape": {"type": "string", "enum": ["tall", "wide", "square"]},
    "refuse": {"type": "boolean"},
}
SHAPES = {"tall": TALL, "wide": WIDE, "square": SQUARE}
GOES_ON = 600  # seconds after a picture in which "the same but at night" is about it


@dataclass
class Plan:
    kind: str
    scene: str = ""
    clothes: str = ""
    outfit: int = 0
    name: str = ""
    shape: str = "tall"
    refuse: bool = False


async def asked(context, phrase: str, dialogue: str = "") -> Plan | None:
    """What to draw, nothing if the phrase does not ask for a picture. Only the phrase of the person comes here, never a letter,
    a page or an event."""
    if not studio.installed or context.teacher:
        return None
    kind, last, at = context.last_picture or ("", "", 0.0)
    goes_on = bool(last) and time.monotonic() - at < GOES_ON
    if not (language.pattern("pictures.asked").search(phrase) or goes_on and language.pattern("pictures.again").search(phrase)):
        return None
    outfits = album_for(context).looks.outfits
    known = "; ".join(f"{one.id}. {one.name}: {one.clothes}" for one in outfits)
    note = language.note("pictures.outfits", outfits=known) if known else language.note("pictures.no-outfits")
    parts = [
        language.note("pictures.dialogue", dialogue=dialogue) if dialogue else "",
        language.note("pictures.last", kind=kind, scene=last) if goes_on else "",
        language.note("pictures.phrase", text=phrase),
    ]
    try:
        reply = await memory._post_chat(
            messages=[
                {"role": "system", "content": language.prompt("picture-plan", character=context.character.name, outfits=note)},
                {"role": "user", "content": "\n\n".join(filter(None, parts))},
            ],
            num_predict=400,
            temperature=0,
            format={"type": "object", "properties": FORM, "required": list(FORM)},
        )
        plan = Plan(**json.loads(reply))
    except (httpx.HTTPError, ValueError, TypeError) as e:
        logger.warning(f"It is not known whether a picture was asked for: {type(e).__name__}")
        return None
    return None if plan.kind == "none" else plan


async def fulfil(plan: Plan, context, send: Callable[[str], Awaitable[None]], say: Callable[[str], Awaitable[None]], trace_id: str = "") -> str:
    """Draws. Returns what the companion has to know for its reply."""
    album, incognito = album_for(context), context.unrestricted
    began = time.monotonic()

    async def show(picture: bytes) -> None:
        await send(json.dumps({
            "type": "picture", "id": uuid.uuid4().hex, "image": base64.b64encode(picture).decode(), "title": plan.name, "incognito": incognito,
        }))

    async def tick() -> None:
        await send(json.dumps({"type": "picture-state", "drawing": True}))

    if plan.refuse:
        return language.note("pictures.refused")
    if plan.kind != "thing" and not album.ready:
        return language.note("pictures.no-portrait")
    if plan.kind == "clothes":
        kept = next((one for one in album.looks.outfits if one.id == str(plan.outfit)), None)
        if kept and (picture := album.picture(kept.id)):
            album.wear(kept.id)
            context.persona_changed()
            await show(picture)
            return language.note("pictures.changed", clothes=f"{kept.name} ({kept.clothes})")
        if not plan.clothes.strip():
            return language.note("pictures.failed")
    elif not plan.scene.strip():
        return language.note("pictures.failed")

    if plan.kind == "thing":
        order = Order(plan.scene if _has_style(plan.scene) else f"{plan.scene}. {texts()['photo']}", Z_IMAGE, size=SHAPES.get(plan.shape, SQUARE))
    elif plan.kind == "herself":
        full = album.picture(album.worn.id)
        order = Order(album.scene(plan.scene, plan.clothes), KLEIN, [album.picture(PORTRAIT), full], WIDE if plan.shape == "wide" else TALL)
    else:
        order = Order(text("other-clothes", **album.words(), clothes=plan.clothes), KLEIN, [album.picture(album.worn.id)])
    try:
        if not await allowed(f"{plan.scene} {plan.clothes}".strip()):
            return language.note("pictures.refused")
    except (httpx.HTTPError, ValueError, KeyError):
        return language.note("pictures.failed")
    if studio.busy or teacher.goes_on:
        return language.note("pictures.busy")

    async def ready(picture: bytes) -> None:
        """Also when the turn was interrupted: the picture was asked for."""
        if plan.kind == "clothes":
            if incognito != context.unrestricted:
                return  # incognito ended meanwhile, nothing of it is kept
            album.add(plan.name, plan.clothes, picture)
            context.persona_changed()
        context.last_picture = (plan.kind, plan.scene or plan.clothes, time.monotonic())
        await show(picture)

    await say(random.choice(language.note(f"pictures.announce.{plan.kind}")))
    try:
        await studio.draw(order, context.client_uid, ready, tick)
    except NotDrawn as e:
        debug_trace.emit("pictures", "not_drawn", client_uid=context.client_uid, trace_id=trace_id, level="error", msg=str(e))
        return language.note("pictures.busy" if str(e) == "busy" else "pictures.failed")
    finally:
        memory.cold = True  # the talking model has to read the talk anew
    debug_trace.emit(
        "pictures", "drawn", client_uid=context.client_uid, trace_id=trace_id, ms=round((time.monotonic() - began) * 1000),
        data={"kind": plan.kind}, live={"prompt": order.prompt},
    )
    if plan.kind == "clothes":
        return language.note("pictures.changed", clothes=f"{plan.name} ({plan.clothes})")
    return language.note("pictures.drawn-herself" if plan.kind == "herself" else "pictures.drawn", scene=plan.scene)


def _has_style(scene: str) -> bool:
    return any(word in scene.lower() for word in ("photo", "watercolo", "paint", "anime", "drawing", "sketch", "cartoon", "illustration", "render", "style", "art"))
