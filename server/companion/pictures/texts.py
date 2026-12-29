"""What the drawing models read, packs/pictures/prompts.yaml, and what is never drawn: in any mode and whatever the character is."""

from functools import cache
import json
import re

import yaml

from ..language import PACKS, fill
from ..long_term_memory import memory

CHECK = ("sexual", "young", "real")


@cache
def texts() -> dict:
    return yaml.safe_load((PACKS / "pictures" / "prompts.yaml").read_text("utf8"))


def text(name: str, /, **values: object) -> str:
    return fill(texts()[name], photo=texts()["photo"], **values)


async def ask(prompt: str, form: dict, images: list[str] | None = None, num_predict: int = 700) -> dict:
    """The talking model fills in a form."""
    message = {"role": "user", "content": prompt, **({"images": images} if images else {})}
    schema = {"type": "object", "properties": form, "required": list(form)}
    return json.loads(await memory._post_chat(messages=[message], num_predict=num_predict, format=schema))


def grown_up(look: str) -> str:
    """The companion is an adult in every picture."""
    for word, instead in texts()["grow-up"].items():
        look = re.sub(word, instead, look, flags=re.IGNORECASE)
    return look


async def allowed(prompt: str) -> bool:
    """No sexual pictures of anybody, none that harm a child or a real person."""
    if re.search("".join(texts()["never"]), prompt, re.IGNORECASE):
        return False
    found = await ask(text("check", prompt=prompt), {name: {"type": "boolean"} for name in CHECK}, num_predict=60)
    return not any(found[name] for name in CHECK)
