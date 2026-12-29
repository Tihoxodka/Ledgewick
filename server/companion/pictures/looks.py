"""How the companion looks in pictures: the description, the portrait and the outfits, in private/pictures/<id of the character>.

In incognito a new outfit lives only in the memory of the server and is gone together with the mode.
"""

from datetime import datetime
from pathlib import Path
import re

from pydantic import BaseModel

from .. import config, language
from ..config import read_yaml, write_yaml
from .studio import studio
from .texts import text, texts

PORTRAIT = "portrait"


class Outfit(BaseModel):
    id: str
    name: str
    clothes: str  # in English, for the drawing model


class Looks(BaseModel):
    look: str = ""  # in English
    outfits: list[Outfit] = []
    wears: str = ""
    model: str = ""  # the 3D model it was described from
    # The same for the person: {language, look, clothes}
    shown: dict[str, str] = {}


class Album:
    def __init__(self, character, kept: bool = True):
        self.character = character
        self.kept = kept
        self.folder = config.PRIVATE / "pictures" / re.sub(r"[^\w-]", "_", character.id)
        self._pictures: dict[str, bytes] = {}  # those of an incognito talk
        file = self.folder / "looks.yaml"
        self.looks = Looks(**read_yaml(file)) if file.exists() else Looks()

    @property
    def ready(self) -> bool:
        return self.picture(PORTRAIT) is not None and self.worn is not None and self.picture(self.worn.id) is not None

    @property
    def worn(self) -> Outfit | None:
        return next((one for one in self.looks.outfits if one.id == self.looks.wears), None)

    def picture(self, id: str) -> bytes | None:
        if id in self._pictures:
            return self._pictures[id]
        if id != PORTRAIT and not any(one.id == id for one in self.looks.outfits):
            return None
        file = self._file(id)
        return file.read_bytes() if file.exists() else None

    def _file(self, id: str) -> Path:
        return self.folder / f"{PORTRAIT}.png" if id == PORTRAIT else self.folder / "outfits" / f"{id}.png"

    def _put(self, id: str, picture: bytes) -> None:
        if not self.kept:
            self._pictures[id] = picture
            return
        file = self._file(id)
        for folder in (config.PRIVATE, config.PRIVATE / "pictures", self.folder, file.parent):
            folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        draft = file.with_suffix(".tmp")
        draft.touch(mode=0o600)
        draft.write_bytes(picture)
        draft.replace(file)

    def save(self) -> None:
        if self.kept:
            write_yaml(self.folder / "looks.yaml", self.looks.model_dump())

    def begin(self, looks: Looks, portrait: bytes, clothes: str, name: str, full: bytes) -> None:
        """A new portrait with its first outfit. The one before is put aside as a whole and not lost."""
        if self.kept and (self.folder / "looks.yaml").exists():
            self.folder.replace(self.folder.with_name(f"{self.folder.name}-before-{datetime.now():%Y%m%d-%H%M%S}"))
        self._pictures.clear()
        self.looks = looks.model_copy(update={"outfits": [], "wears": ""})
        self._put(PORTRAIT, portrait)
        self.add(name, clothes, full)

    def add(self, name: str, clothes: str, picture: bytes) -> Outfit:
        """A new outfit, worn from now on."""
        numbers = [int(one.id) for one in self.looks.outfits if one.id.isdecimal()]
        outfit = Outfit(id=str(max(numbers, default=0) + 1), name=name, clothes=clothes)
        self._put(outfit.id, picture)
        self.looks.outfits.append(outfit)
        self.wear(outfit.id)
        return outfit

    def wear(self, id: str) -> None:
        self.looks.wears = id
        self.save()

    def drop(self, id: str) -> None:
        """Not the worn one: there is always something on."""
        if id == self.looks.wears:
            raise ValueError("it is worn now")
        self.looks.outfits = [one for one in self.looks.outfits if one.id != id]
        self._pictures.pop(id, None)
        self.save()
        if self.kept:
            self._file(id).unlink(missing_ok=True)

    # --- For the drawing models ---

    def words(self) -> dict[str, str]:
        """Who is drawn, always a grown-up."""
        human = not self.character.kind
        return {
            "who": texts()["who"][self.character.gender if human else "other"],
            "adult": texts()["grown-up"]["human" if human else "other"],
        }

    def scene(self, scene: str, clothes: str = "") -> str:
        words = self.words()
        dressed = texts()["dressed"]["other" if clothes else "same"].replace("{who}", words["who"]).replace("{clothes}", clothes or self.worn.clothes)
        return text("scene", **words, look=self.looks.look, scene=scene, dressed=dressed)


def album_for(context) -> Album:
    if not context.unrestricted:
        return Album(context.character)
    if context.album is None:
        context.album = Album(context.character, kept=False)
    return context.album


def for_character(context) -> str:
    """What the companion knows about it, for the system prompt. Nothing without the addition."""
    if not studio.installed:
        return ""
    album = album_for(context)
    lines = [language.note("pictures.can")]
    if album.looks.look and album.worn:
        shown = album.looks.shown if album.looks.shown.get("language") == language.current().id else {}
        lines.append(language.note("pictures.look", look=shown.get("look") or album.looks.look))
        lines.append(language.note("pictures.wears", clothes=f"{album.worn.name} ({album.worn.clothes})"))
    return "\n\n" + "\n".join(lines) + "\n"
