"""The models of ../catalog/models.yaml: which are here, which are used, and how one gets here."""

import hashlib
import json
import platform
import shutil
import stat
import tarfile
import zipfile
from pathlib import Path
from typing import Callable

import httpx
from pydantic import BaseModel, model_validator

from .config import SERVER, read_yaml

FILE = SERVER.parent / "catalog" / "models.yaml"
MODELS = SERVER / "models"
OLLAMA = "http://localhost:11434"
Say = Callable[[str], None]


class Source(BaseModel):
    """One of the four: ollama, file, archive or huggingface."""

    ollama: str = ""
    file: str = ""
    archive: str = ""
    huggingface: str = ""
    revision: str = ""
    sha256: str = ""
    folder: str = ""  # in models/
    files: list[str] = []  # what must be there afterwards
    cached: bool = False  # the library finds it in the cache of Hugging Face and not in a folder

    @model_validator(mode="after")
    def one_place(self) -> "Source":
        if sum(map(bool, (self.ollama, self.file, self.archive, self.huggingface))) != 1:
            raise ValueError("a source is exactly one of ollama, file, archive, huggingface")
        if (self.file or self.archive) and not self.sha256 or self.huggingface and not self.revision:
            raise ValueError("a source needs its sha256 or its revision")
        return self


class Model(BaseModel):
    id: str
    role: str
    title: str
    note: str = ""
    languages: list[str] = []  # empty: any
    source: Source
    disk_gb: float
    video_gb: float = 0
    licence: str
    commercial: bool = True
    recommended: bool = False
    settings: dict = {}

    def folder(self) -> Path:
        if self.source.cached:
            return MODELS / f"models--{self.source.huggingface.replace('/', '--')}" / "snapshots" / self.source.revision
        return MODELS / self.source.folder

    def installed(self, in_ollama: set[str]) -> bool:
        if self.source.ollama:
            return self.source.ollama in in_ollama
        files = self.source.files or [self.source.file.rsplit("/", 1)[-1]]
        return all((self.folder() / name).exists() for name in files)

    def speaks(self, language: str) -> bool:
        return not self.languages or language in self.languages

    def used(self, settings: dict) -> bool:
        """Whether the settings name it. A model without settings of its own is the only one of its kind."""
        return _inside(self.settings, settings)


class Role(BaseModel):
    title: str
    needed: bool
    nvidia: bool = False  # only for Linux on x86-64 with an NVIDIA card


class Catalog(BaseModel):
    roles: dict[str, Role]
    models: list[Model]
    # The name of a card as its driver says it -> the clocks during a talk
    video_cards: dict[str, dict] = {}

    @model_validator(mode="after")
    def known_roles(self) -> "Catalog":
        ids = [model.id for model in self.models]
        if len({*ids}) != len(ids) or {model.role for model in self.models} != {*self.roles}:
            raise ValueError("every id is its own, and every role has a model")
        return self

    def of(self, role: str) -> list[Model]:
        return [model for model in self.models if model.role == role]

    def possible(self, role: str, video_gb: float) -> bool:
        """Whether this computer can do it at all."""
        if not self.roles[role].nvidia:
            return True
        return (platform.system(), platform.machine()) == ("Linux", "x86_64") and video_gb >= max(m.video_gb for m in self.of(role))

    def best(self, role: str, video_gb: float, language: str = "") -> list[Model]:
        """The recommended ones that fit. Nothing if there are none: then the person decides."""
        return [
            model
            for model in self.of(role)
            if model.recommended and model.video_gb <= video_gb and (not language or model.speaks(language))
        ]


def load(file: Path = FILE) -> Catalog:
    return Catalog(**read_yaml(file))


def _inside(part: dict, whole: dict) -> bool:
    return all(_inside(value, whole.get(key) or {}) if isinstance(value, dict) else whole.get(key) == value for key, value in part.items())


def in_ollama(base: str = OLLAMA) -> set[str] | None:
    """The models Ollama has, None if it does not answer."""
    try:
        answer = httpx.get(f"{base}/api/tags", timeout=5).raise_for_status().json()
    except (httpx.HTTPError, ValueError):
        return None
    return {model["name"] for model in answer.get("models", [])}


def download(model: Model, say: Say, base: str = OLLAMA) -> None:
    source = model.source
    if source.ollama:
        _pull(source.ollama, say, base)
    elif source.huggingface:
        _from_hugging_face(model)
    else:
        MODELS.mkdir(exist_ok=True)
        address = source.file or source.archive
        got = _fetch(address, MODELS / f".{address.rsplit('/', 1)[-1]}.part", source.sha256, say)
        if source.file:
            model.folder().mkdir(parents=True, exist_ok=True)
            got.replace(model.folder() / address.rsplit("/", 1)[-1])
        else:
            _unpack(got, model.folder())
            got.unlink()


def _fetch(address: str, part: Path, sha256: str, say: Say) -> Path:
    """Goes on from where it stopped the last time. A wrong checksum: the file is thrown away."""
    have = part.stat().st_size if part.exists() else 0
    with httpx.stream("GET", address, follow_redirects=True, timeout=60, headers={"Range": f"bytes={have}-"} if have else {}) as answer:
        if answer.status_code == 416:  # nothing is left to download
            total = have
        else:
            answer.raise_for_status()
            if answer.status_code != 206:
                have = 0
            total = have + int(answer.headers.get("content-length", 0))
            with part.open("ab" if have else "wb") as file:
                for piece in answer.iter_bytes(1 << 20):
                    file.write(piece)
                    have += len(piece)
                    say(f"{have / 1e6:.0f} of {total / 1e6:.0f} MB")
    with part.open("rb") as file:
        got = hashlib.file_digest(file, "sha256").hexdigest()
    if got != sha256:
        part.unlink()
        raise ValueError(f"the checksum of {address} is {got} and not {sha256}: the file was changed or damaged")
    return part


def _unpack(archive: Path, folder: Path) -> None:
    """A tar holds one folder with the name of ours, a zip the files themselves. It appears whole or not at all."""
    draft = folder.with_name(f".{folder.name}.part")
    shutil.rmtree(draft, ignore_errors=True)
    if zipfile.is_zipfile(archive):
        _unzip(archive, draft / folder.name)
    else:
        with tarfile.open(archive) as tar:
            tar.extractall(draft, filter="data")
    shutil.rmtree(folder, ignore_errors=True)
    (draft / folder.name).replace(folder)
    shutil.rmtree(draft)


def _unzip(archive: Path, folder: Path) -> None:
    """With the rights to run and the links between libraries, which Python leaves out."""
    with zipfile.ZipFile(archive) as packed:
        for one in packed.infolist():
            mode = one.external_attr >> 16
            if stat.S_ISLNK(mode):
                target = packed.read(one).decode()
                if "/" in target or "/" in one.filename:
                    raise ValueError(f"{one.filename} in the archive leads out of its folder")
                folder.mkdir(parents=True, exist_ok=True)
                (folder / one.filename).symlink_to(target)
            else:
                path = Path(packed.extract(one, folder))
                if mode & 0o100 and path.is_file():
                    path.chmod(0o700)


def _from_hugging_face(model: Model) -> None:
    from huggingface_hub import snapshot_download

    source = model.source
    where = {"cache_dir": MODELS} if source.cached else {"local_dir": model.folder()}
    snapshot_download(source.huggingface, revision=source.revision, allow_patterns=source.files, **where)
    if source.cached:  # without the internet the library asks this file which revision is the current one
        ref = model.folder().parent.parent / "refs" / "main"
        if not ref.exists():
            ref.parent.mkdir(exist_ok=True)
            ref.write_text(source.revision)


def _pull(name: str, say: Say, base: str) -> None:
    with httpx.stream("POST", f"{base}/api/pull", json={"model": name}, timeout=None) as answer:
        answer.raise_for_status()
        for line in answer.iter_lines():
            said = json.loads(line)
            if said.get("error"):
                raise ValueError(said["error"])
            if said.get("total"):
                say(f"{said.get('completed', 0) / 1e6:.0f} of {said['total'] / 1e6:.0f} MB")
