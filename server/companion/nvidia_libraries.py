"""The libraries of NVIDIA for Whisper on the video card, on Linux. Only the Swedish lesson uses them: the talking model has those of
Ollama, everything else works on the processor. So `manage.py setup` brings them only with the lesson and a card of NVIDIA, and
with LEDGEWICK_NVIDIA_LIBRARIES=no never. Without them the lesson listens on the processor, with a smaller model.

They are not in the Docker image on purpose either. It also brings parts under the GPL (espeak-ng, x264), and nobody may pass on the
two together: see "What is not ours" in the README of the server. So every person gets them from PyPI, where NVIDIA itself puts
them, under the licence of NVIDIA.
"""

import os
import platform
import shutil
import subprocess
import sysconfig
import tomllib
from pathlib import Path

from . import catalog
from .config import SERVER

NAMES = ("nvidia-cublas-cu12", "nvidia-cudnn-cu12")
LOCK = SERVER / "uv.lock"
FOLDER = SERVER / "cache" / "nvidia-libraries"  # its lib folders are in LD_LIBRARY_PATH of the service and of the Docker image


def wheels(machine: str) -> list[tuple[str, str]]:
    """The address and the checksum of each, those of uv.lock."""
    packages = {p["name"]: p for p in tomllib.loads(LOCK.read_text("utf8"))["package"]}
    return [
        next((w["url"], w["hash"].removeprefix("sha256:")) for w in packages[name]["wheels"] if "manylinux" in w["url"] and w["url"].endswith(f"_{machine}.whl"))
        for name in NAMES
    ]


def _versions(needed: list[tuple[str, str]]) -> str:
    return "\n".join(sha256 for _, sha256 in needed)


def here(folder: Path, needed: list[tuple[str, str]]) -> bool:
    mark = folder / "versions"
    return mark.exists() and mark.read_text() == _versions(needed)


def bring(folder: Path, needed: list[tuple[str, str]], say: catalog.Say) -> None:
    """The folder appears whole or not at all."""
    draft = folder.with_name(f".{folder.name}.part")
    shutil.rmtree(draft, ignore_errors=True)
    folder.parent.mkdir(parents=True, exist_ok=True)
    for address, sha256 in needed:
        got = catalog._fetch(address, folder.with_name(f".{address.rsplit('/', 1)[-1]}.part"), sha256, say)
        catalog._unzip(got, draft)
        got.unlink()
    (draft / "versions").write_text(_versions(needed))
    shutil.rmtree(folder, ignore_errors=True)
    draft.replace(folder)


def in_environment() -> Path:
    """Where `uv sync` puts them, as an installation from before 2026-12-29 has them."""
    return Path(sysconfig.get_paths()["purelib"], "nvidia")


def place() -> Path:
    """The folder with cublas/lib and cudnn/lib, those that are here or will be."""
    return in_environment() if (in_environment() / "cublas").exists() else FOLDER / "nvidia"


def wanted() -> bool:
    return (
        platform.system() == "Linux"
        and os.environ.get("LEDGEWICK_NVIDIA_LIBRARIES", "") != "no"
        and place() != in_environment()
        and (catalog.MODELS / "kb-whisper-medium").exists()
        and has_card()
    )


def has_card() -> bool:
    try:
        return subprocess.run(["nvidia-smi", "-L"], capture_output=True, timeout=20).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False
