"""The settings: conf.default.yaml, over it conf.yaml of this computer.

The person is described apart: profile.default.yaml, over it private/profile.yaml. The character too, see characters.py.
"""

from pathlib import Path
import sys
import tomllib
from typing import Literal

import yaml
from pydantic import BaseModel, Field

SERVER = Path(__file__).resolve().parent.parent
# The same as that of the app: by it the app sees that the server is older than itself
VERSION = tomllib.loads((SERVER / "pyproject.toml").read_text("utf8"))["project"]["version"]
SETTINGS = SERVER / "conf.yaml"
DEFAULTS = SERVER / "conf.default.yaml"
# Everything about the person and what they wrote themselves. The window of the first start writes here, see setup.py
PRIVATE = SERVER / "private"
PROFILE = PRIVATE / "profile.yaml"
# Of the memory, every night, see service/backup.py
COPIES = Path.home() / "Library" / "Application Support" / "Ledgewick Server" / "copies" if sys.platform == "darwin" else Path("/var/backups/ledgewick")
PROFILE_DEFAULTS = SERVER / "profile.default.yaml"


class LLMConfig(BaseModel):
    """The talking model in Ollama."""

    base_url: str = "http://localhost:11434/v1"
    model: str
    temperature: float = 1.0
    # In tokens: the instructions, the memory and the talk itself. Ollama alone may take 4096, see OllamaLLM
    context: int = 32768
    # Seconds the model stays in memory after the last talk, -1: forever
    keep_alive: float = -1
    unload_at_exit: bool = True


class ASRConfig(BaseModel):
    """Speech recognition: a model for sherpa-onnx, see asr.py."""

    kind: Literal["nemo-ctc", "nemo-transducer"] = "nemo-ctc"
    model: str  # the file, for a transducer the folder with its three files
    tokens: str
    num_threads: int = 8


class TTSConfig(BaseModel):
    """The voice of the server, for clients that do not speak by themselves, see tts/."""

    engine: Literal["silero", "kokoro"] = "silero"
    model_path: str
    speaker: str
    speaker_male: str = ""  # empty: the same


class HomeTown(BaseModel):
    """Empty: she asks which town the weather is wanted for."""

    name: str = ""  # in the language of the talk
    local: str = ""  # in the language of its country
    country: str = ""  # two letters
    heard_as: list[str] = []  # how speech recognition misspells it


class Person(BaseModel):
    """Exact data about the person. What she finds out in talks is in the memory."""

    name: str = ""
    pronoun: str = ""  # him, her or them
    language: str = "ru"  # of the talk
    time_zone: str = ""  # empty: the clock of this computer
    signature: str = ""
    # For the voice of the server, with a plus before the stressed vowel
    stressed_names: list[str] = []
    emergency_number: str = "112"
    home_town: HomeTown = HomeTown()
    # "in Sweden" in the language of the talk: added to questions that depend on the country
    in_country: str = ""
    swedish_level: str = "A2"


class SystemConfig(BaseModel):
    host: str = "127.0.0.1"
    port: int = Field(12393, ge=0, le=65535)
    # Then the app needs the code: python manage.py code
    encrypted: bool = False
    # The same can be set by the variables LEDGEWICK_LISTEN_ALSO, _ALLOWED_HOSTS, _ALLOWED_CLIENTS and _APP_HEADER, both count
    listen_also: list[str] = []
    allowed_hosts: list[str] = []
    allowed_clients: list[str] = []
    app_header: bool = False


class Config(BaseModel):
    system_config: SystemConfig
    llm_config: LLMConfig
    asr_config: ASRConfig
    tts_config: TTSConfig
    # Start speaking at the first comma: faster, but the voice sounds choppy
    faster_first_response: bool = False
    person: Person


def read_yaml(path: str | Path) -> dict:
    return yaml.safe_load(Path(path).read_text("utf8")) or {}


def deep_merge(under: dict, over: dict) -> dict:
    """Both together, `over` wins."""
    result = dict(under)
    for key, value in over.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            value = deep_merge(result[key], value)
        result[key] = value
    return result


def load_config() -> Config:
    return config_for(load_person())


def config_for(person: Person) -> Config:
    return Config(**in_language(_with_own(DEFAULTS, SETTINGS), person.language), person=person)


def in_language(settings: dict, id: str) -> dict:
    """The settings with what is different for a talk in this language: other ears and another voice."""
    usual = {name: value for name, value in settings.items() if name != "languages"}
    return deep_merge(usual, (settings.get("languages") or {}).get(id) or {})


def load_person() -> Person:
    return Person(**_with_own(PROFILE_DEFAULTS, PROFILE))


def write_yaml(path: Path, data: dict) -> None:
    write_private(path, yaml.safe_dump(data, allow_unicode=True, sort_keys=False, width=120))


def write_private(path: Path, text: str) -> None:
    """Whole or not at all, and only the owner can read it."""
    for folder in (PRIVATE, path.parent):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    draft = path.with_name(f"{path.name}.tmp")
    draft.touch(mode=0o600)
    draft.write_text(text, "utf8")
    draft.replace(path)


def _with_own(defaults: Path, own: Path) -> dict:
    return deep_merge(read_yaml(defaults), read_yaml(own) if own.exists() else {})
