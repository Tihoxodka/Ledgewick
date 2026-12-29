"""Puts the server on this computer and checks it. Run it with the Python of the environment, see README.md.

  python manage.py setup      download the models, choose the address, start as a service. Can be run again at any time
  python manage.py doctor     what works and what does not, with a hint for every problem
  python manage.py models     every model of the catalogue: recommended, here, used
  python manage.py use <id>   download a model and switch to it
  python manage.py restore    put back the memory, the profile and the settings from a copy of the night, see `restore --help`
  python manage.py code       what to paste into the app when the connection is encrypted

update.sh calls three more by itself: prepare-update, finish-update, answers.
"""

import argparse
from datetime import datetime
import getpass
import grp
import json
import os
from pathlib import Path
import platform
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from xml.sax.saxutils import escape

import httpx

from companion import catalog, nvidia_libraries
from companion.characters import has_own, load_character
from companion.config import COPIES, PRIVATE, PROFILE, SERVER, SETTINGS, VERSION, deep_merge, in_language, load_config, read_yaml, write_yaml
from companion.language import available
from companion.languages import rules_of
from companion.gpu_clocks import card_name
from companion.pairing import Pairing
from service import backup

MAC = sys.platform == "darwin"
EVERYWHERE = "0.0.0.0"  # on every address of this computer, also on those it gets later
UNITS = Path("/etc/systemd/system")
AGENTS = Path.home() / "Library" / "LaunchAgents"
OLD_NAME = "millina"
OLD_COPIES = COPIES.parent.with_name("Millina Server") / "copies" if MAC else COPIES.with_name(OLD_NAME)
CLOCK_HELPER = Path("/usr/local/libexec/ledgewick-gpu-clocks.py")
OUTPUT = sys.stdout
# install.sh runs this for the app, which shows how far it is
FOR_APP = bool(os.environ.get("LEDGEWICK_PROGRESS"))
START = "launchctl kickstart -k gui/$(id -u)/local.ledgewick.server" if MAC else "sudo systemctl restart ledgewick"
STOP = "launchctl bootout gui/$(id -u)/local.ledgewick.server" if MAC else "sudo systemctl stop ledgewick"
START_AGAIN = f"launchctl bootstrap gui/$(id -u) '{AGENTS}/local.ledgewick.server.plist'" if MAC else "sudo systemctl start ledgewick"


# --- Talking with the person ---

_told = 0.0


def ask(question: str, default: str, yes: bool) -> str:
    """An empty answer or --yes: the default."""
    if yes or not sys.stdin.isatty():
        print(f"{question} {default or '-'}")
        return default
    return input(f"{question} [{default or '-'}]: ").strip() or default


def agree(question: str, default: bool, yes: bool) -> bool:
    return ask(f"{question} (y/n)", "y" if default else "n", yes).lower().startswith("y")


def tell_app(line: str) -> None:
    if FOR_APP:
        print(f"@{line}", flush=True)


def progress(text: str) -> None:
    global _told
    if FOR_APP:
        if time.monotonic() - _told > 0.5:
            _told = time.monotonic()
            tell_app(f"progress {text}")
    elif OUTPUT.isatty():
        print(f"\r    {text}   ", end="", flush=True)


# --- What this computer has ---


def said_by(*command) -> str:
    """What a program prints, nothing if it is not there or refuses."""
    try:
        return subprocess.run(command, capture_output=True, text=True, timeout=10, check=True).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        return ""


def graphics() -> str:
    return said_by("sysctl", "-n", "machdep.cpu.brand_string") if MAC else card_name()


def video_memory() -> tuple[float, float]:
    """Of the first card, in GB: all of it and what is taken now."""
    if MAC:  # one memory for everything: macOS, the app and its voice need the rest
        return int(said_by("sysctl", "-n", "hw.memsize") or 0) / 2**30 * 0.6, 0
    try:
        said = subprocess.run(
            ["nvidia-smi", "--query-gpu=memory.total,memory.used", "--format=csv,noheader,nounits"],
            capture_output=True, text=True, timeout=10, check=True,
        ).stdout.splitlines()[0]
    except (OSError, subprocess.SubprocessError, IndexError):
        return 0, 0
    total, used = (float(x) / 1024 for x in said.split(","))
    return total, used


def addresses() -> dict[str, str]:
    """The addresses of this computer the app could use, address -> network card. The best one for a server is the first."""
    if MAC:  # the app is usually on the same Mac; another one finds it by the address in its network
        cards = said_by("sh", "-c", "for c in $(ifconfig -l); do echo $c $(ipconfig getifaddr $c); done").splitlines()
        return {"127.0.0.1": "this Mac, no other computer", **{a: name for name, a in (c.split() for c in cards if len(c.split()) == 2)}}
    try:
        found = json.loads(subprocess.run(["ip", "-j", "-4", "addr"], capture_output=True, text=True, timeout=5, check=True).stdout)
    except (OSError, subprocess.SubprocessError, ValueError):
        return {}
    cards = {a["local"]: card["ifname"] for card in found for a in card["addr_info"]}
    foreign = ("lo", "docker", "br-", "veth", "virbr")
    # Tailscale first: its connection is encrypted
    return dict(sorted(((a, name) for a, name in cards.items() if not name.startswith(foreign)), key=lambda x: "tailscale" not in x[1]))


def settings() -> dict:
    return read_yaml(SETTINGS) if SETTINGS.exists() else {}


def add_settings(new: dict) -> None:
    """Into conf.yaml, next to what is there. A file with comments of the person is copied first: YAML loses them."""
    now = settings()
    if deep_merge(now, new) == now:
        return
    if SETTINGS.exists() and "#" in SETTINGS.read_text("utf8"):
        shutil.copy2(SETTINGS, SETTINGS.with_suffix(".yaml.before"))
    write_yaml(SETTINGS, deep_merge(now, new))


def choose(model: catalog.Model, language: str) -> None:
    """Write down that it is used. One that knows only some languages is chosen for this one."""
    add_settings({"languages": {language: model.settings}} if model.languages else model.settings)


# --- Models ---


def bring(model: catalog.Model, here: set[str]) -> None:
    """Download if it is not here yet."""
    if model.installed(here):
        print(f"  ✔ {model.title}")
        return
    tell_app(f"model {model.title}")
    print(f"  ↓ {model.title}, {model.disk_gb} GB, {model.licence}{'' if model.commercial else ', not for commercial use'}")
    catalog.download(model, progress)
    progress("done")
    print()


def wanted_models(args) -> tuple[list[catalog.Model], set[str], str]:
    """Those to use, those Ollama has, and the language of the talk."""
    models, here = catalog.load(), catalog.in_ollama()
    if here is None:
        raise SystemExit("Ollama does not answer. Install it (https://ollama.com/download), start it and run this again.")
    total, _ = video_memory()
    print(f"\nThe video card: {graphics() or 'none found'}{f', {total:.0f} GB' if total else ''}{' of the common memory for models' if MAC else ''}")
    now, wanted = load_config().model_dump(), []
    talk = now["person"]["language"]
    chosen_before = in_language(settings(), talk)
    for role, about in models.roles.items():
        if role == "lesson" and not rules_of(talk).LESSON:
            continue
        if not models.possible(role, total):
            if role in args.add:
                print(f"No {about.title} here: it needs Linux on x86-64 and an NVIDIA card with 12 GB.")
            continue
        own = [m for m in models.of(role) if m.id == args.talk] or [m for m in models.of(role) if m.settings and m.used(chosen_before) and m.speaks(talk)]
        if own:  # chosen now or before
            wanted += own
            continue
        if getattr(args, "update", False) and any(names(chosen_before, m.settings) for m in models.of(role)):
            continue  # the person's own choice, not in the catalogue
        fits = models.best(role, total or 0, talk)
        if not about.needed:
            size = sum(m.disk_gb for m in models.of(role) if not m.installed(here))
            chosen = role in args.add or not size
            if not chosen and not agree(f"Also {about.title}? {size:.1f} GB", False, args.yes):
                continue
            wanted += models.of(role)
        elif fits:
            wanted += fits[:1]
        else:
            tested = next(m for m in models.of(role) if m.recommended)
            print(f"No tested model for {about.title} fits: {tested.title} needs {tested.video_gb:.0f} GB of video memory.")
            choices = "\n".join(f"    {m.id}: {m.title}, {m.video_gb:.0f} GB{f'. {m.note}' if m.note else ''}" for m in models.of(role))
            picked = ask(f"{choices}\n  Which one?", tested.id, args.yes)
            wanted += [next((m for m in models.of(role) if m.id == picked), tested)]
    return wanted, here, talk


def choose_models(args) -> None:
    wanted, here, talk = wanted_models(args)
    print("\nModels:")
    if not getattr(args, "update", False):  # there it was before the server stopped
        tell_app("step models")
    for model in wanted:
        bring(model, here)
        # What the default settings say already is not repeated
        if model.settings and not model.used(load_config().model_dump()):
            choose(model, talk)


def names(settings: dict, part: dict) -> bool:
    """Whether the settings say anything about what this part is about."""
    return any(key in settings and (names(settings[key] or {}, value) if isinstance(value, dict) else True) for key, value in part.items())


def bring_nvidia_libraries(yes: bool) -> None:
    """For the lesson on the video card. It works without them too."""
    if not nvidia_libraries.wanted():
        return
    needed = nvidia_libraries.wheels(platform.machine())
    if nvidia_libraries.here(nvidia_libraries.FOLDER, needed):
        return
    if not agree("Also the libraries of NVIDIA, 1.3 GB, under its own licence? Without them the lesson listens on the processor", True, yes):
        return
    tell_app("model NVIDIA CUDA")
    print("  ↓ the libraries of NVIDIA for the lesson, 1.3 GB, under the licence of NVIDIA")
    try:
        nvidia_libraries.bring(nvidia_libraries.FOLDER, needed, progress)
        progress("done")
        print()
    except (OSError, ValueError, httpx.HTTPError) as e:
        print(f"\nThey did not come, the lesson listens on the processor. Run this again to try once more. {e}")


def list_models() -> None:
    models, here, now = catalog.load(), catalog.in_ollama() or set(), load_config().model_dump()
    for role, about in models.roles.items():
        print(f"\n{about.title}{'' if about.needed else ' (an addition)'}")
        for m in models.of(role):
            marks = [
                "recommended" if m.recommended else "not tested",
                "here" if m.installed(here) else "not downloaded",
                "used" if m.settings and m.used(now) else "",
                "" if m.commercial else "not for commercial use",
            ]
            size = f"{m.disk_gb} GB" + (f", {m.video_gb:.0f} GB of video memory" if m.video_gb else "")
            print(f"  {m.id:18} {m.title:22} {size:34} {', '.join(filter(None, marks))}{f'. {m.note}' if m.note else ''}")


def use(id: str) -> None:
    model = next((m for m in catalog.load().models if m.id == id), None)
    if not model:
        raise SystemExit(f"There is no {id!r} in {catalog.FILE}, see: python manage.py models")
    if not catalog.load().possible(model.role, video_memory()[0]):
        raise SystemExit(f"{model.title} does not work here: it needs Linux on x86-64 and an NVIDIA card with 12 GB.")
    talk = load_config().person.language
    if not model.speaks(talk) and model.settings:
        raise SystemExit(f"{model.title} is for {', '.join(model.languages)}, and the language of the talk is {talk}.")
    bring(model, catalog.in_ollama() or set())
    if model.settings:
        choose(model, talk)
    print(f"Restart the server to use it: {START}")


# --- The address ---


def choose_address(args) -> None:
    system = load_config().system_config
    if system.host != "127.0.0.1" and not args.address:
        print(f"\nThe address stays {system.host}:{system.port}")
        return
    found = addresses()
    print("\nWhere will the app find this server?")
    for address, card in found.items():
        print(f"    {address} ({card})")
    if "127.0.0.1" not in found:
        print("    127.0.0.1 (only this computer)")
    address = args.address or ask("  Address", next(iter(found), "127.0.0.1"), args.yes)
    allowed, encrypted = args.allow, False
    if address != "127.0.0.1":
        # Not over a direct cable and not through a VPN: anybody in the network hears the talk
        encrypted = agree("  Encrypt the connection? The app then needs a code, shown at the end", True, args.yes)
    if address != "127.0.0.1" and not allowed and not encrypted:
        said = ask("  Addresses of the computers with the app, through a comma. Empty: everybody in that network", "", args.yes)
        allowed = [x.strip() for x in said.split(",") if x.strip()]
    if address == EVERYWHERE and not encrypted:
        raise SystemExit("On every address only with encryption.")
    # A server that was open before stays so only if the person has just said it
    said = {"encrypted": encrypted} if encrypted or system.encrypted else {}
    add_settings({"system_config": {"host": address, **({"allowed_clients": allowed} if allowed else {}), **said}})


# --- The service ---


def service_files(clocks: dict | None) -> dict[Path, str]:
    """What goes where, filled in for this computer."""
    if MAC:
        values = {"server": escape(str(SERVER)), "copies": escape(str(COPIES))}
        return {AGENTS / source.name: fill(source.read_text("utf8"), values) for source in sorted((SERVER / "service").glob("*.plist"))}
    user = getpass.getuser()
    home = [f"BindReadOnlyPaths={Path(sys.base_prefix).parent}"] if Path(sys.base_prefix).is_relative_to(Path.home()) else []
    if SERVER.is_relative_to(Path.home()):  # the home folder is hidden from the service, this part of it is not
        home.append(f"BindPaths={SERVER.parent}")
    values = {
        "user": user, "group": grp.getgrgid(os.getgid()).gr_name, "server": SERVER, "copies": COPIES,
        "nvidia": nvidia_libraries.place(), "home": "\n".join(home) or "# the home folder is not needed",
        "clocks": "{} {} {}".format(*clocks["core"], clocks["memory"]) if clocks else "",
    }
    files = {}
    for source in sorted((SERVER / "service").glob("ledgewick*")):
        if "clocks" in source.name and not clocks:
            continue
        files[UNITS / source.name] = fill(source.read_text("utf8"), values)
    if clocks:
        files[CLOCK_HELPER] = (SERVER / "service" / "gpu_clocks.py").read_text("utf8")
    return files


def fill(text: str, values: dict) -> str:
    for name, value in values.items():
        text = text.replace(f"{{{name}}}", str(value))
    return text


def install_service(args) -> None:
    if not MAC and not shutil.which("systemctl"):
        print("\nNo systemd here: start the server yourself, see README.md.")
        return
    files = service_files(catalog.load().video_cards.get(card_name()))
    changed = {path: text for path, text in files.items() if not path.exists() or path.read_text("utf8") != text}
    if changed:
        print("\nTo start with the computer, and to copy the memory every night, the server needs these files:")
        for path in changed:
            print(f"    {path}{' (another one is there, it will be kept as .before)' if path.exists() else ''}")
        if not (args.service or agree(f"  Write them{'' if MAC else ' with sudo'} and start the server?", False, args.yes)):
            return
        with tempfile.TemporaryDirectory() as folder:
            for path, text in changed.items():
                draft = Path(folder) / path.name
                draft.write_text(text, "utf8")
                if path.exists():
                    sudo("cp", "-p", path, f"{path}.before")
                if MAC:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(draft, path)
                    path.chmod(0o644)
                else:
                    sudo("install", "-D", "-m", "755" if path == CLOCK_HELPER else "644", draft, path)
    move_from_old_name()
    # systemd refuses to start a service whose folders are missing
    for name in ("memory", "private", "logs", "cache", "models"):
        (SERVER / name).mkdir(mode=0o700, exist_ok=True)
    if MAC:
        COPIES.mkdir(mode=0o700, parents=True, exist_ok=True)
        for path in files:
            start_agent(path)
        return
    sudo("install", "-d", "-m", "700", "-o", getpass.getuser(), COPIES)
    sudo("systemctl", "daemon-reload")
    units = [path.name for path in files if path.parent == UNITS and path.name != "ledgewick-backup.service"]
    sudo("systemctl", "enable", *units)
    sudo("systemctl", "restart", *units)  # also those that ran with the old files


def move_from_old_name() -> None:
    """The service and the copies were called "millina" before the app was Ledgewick. Two servers must not run at once. The old
    files stay beside the new ones as .old-name, nothing reads them."""
    if MAC:
        for path in AGENTS.glob(f"local.{OLD_NAME}.*.plist"):
            subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{path.stem}"], capture_output=True)
            path.rename(f"{path}.old-name")
    else:
        old = [path for path in sorted(UNITS.glob(f"{OLD_NAME}*")) if path.suffix in (".service", ".timer")]
        if old:
            sudo("systemctl", "disable", "--now", *(path.name for path in old))
        for path in old:
            sudo("mv", path, f"{path}.old-name")
        for folder in UNITS.glob(f"{OLD_NAME}*.d"):  # what the person has set for the service
            new = UNITS / folder.name.replace(OLD_NAME, "ledgewick", 1)
            if not new.exists():
                sudo("cp", "-a", folder, new)
                sudo("find", new, "-type", "f", "-exec", "sed", "-i", f"s/{OLD_NAME.upper()}_/LEDGEWICK_/g; s/{OLD_NAME}/ledgewick/g", "{}", "+")
            sudo("mv", folder, f"{folder}.old-name")
    if not OLD_COPIES.exists():
        return
    if not COPIES.exists():
        if MAC:
            COPIES.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            OLD_COPIES.rename(COPIES)
        else:
            sudo("mv", OLD_COPIES, COPIES)
    for copy in COPIES.glob(f"{OLD_NAME}-*.tar.gz"):  # only under the new name they are listed, and deleted in time
        new = copy.with_name(copy.name.replace(OLD_NAME, "ledgewick", 1))
        if not new.exists():
            copy.rename(new)


def start_agent(path: Path) -> None:
    """Also one that runs with the old file. The old one stops for some seconds, and until then macOS refuses the new one."""
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{path.stem}"], capture_output=True)
    for _ in range(30):
        done = subprocess.run(["launchctl", "bootstrap", f"gui/{os.getuid()}", str(path)], capture_output=True, text=True)
        if not done.returncode:
            return
        time.sleep(1)
    print(f"  {path.stem} did not start: {done.stderr.strip()}")


def sudo(*command) -> None:
    """On a Mac these files belong to the person."""
    subprocess.run([*(["sudo"] if os.getuid() and not MAC else []), *map(str, command)], check=True)


# --- An update, see update.sh ---


def for_update(before: Path) -> SimpleNamespace:
    """What setup is asked for. before: the folder with the files of the version that was here. The additions it had are brought up to date
    as well, new ones are not offered: nobody is there to answer."""
    here = catalog.in_ollama() or set()
    try:
        old = catalog.load(before / "catalog" / "models.yaml")
    except (OSError, ValueError):
        old = catalog.load()
    added = [role for role, about in old.roles.items() if not about.needed and all(m.installed(here) for m in old.of(role))]
    return SimpleNamespace(yes=True, update=True, talk="", add=added, service=True)


def prepare_update(before: Path) -> None:
    """Runs from the folder of the new version while the old one works: only downloads, no setting is changed. Whatever would keep the new
    version from starting has to be found here."""
    from companion import server  # noqa: F401  with all its libraries

    config = load_config()
    load_character(talk=config.person.language)
    wanted, here, _ = wanted_models(for_update(before))
    tell_app("step models")
    for model in wanted:
        bring(model, here)
    if nvidia_libraries.FOLDER.exists():  # whoever has refused them is not asked again
        bring_nvidia_libraries(True)


def finish_update(before: Path) -> None:
    """The files are in their places and the server is stopped."""
    asked = for_update(before)
    choose_models(asked)
    try:
        backup.back_up(SERVER, COPIES, f"{backup.UPDATE}{datetime.now():%Y-%m-%d-%H%M%S}", even_broken=True)
    except OSError as e:
        print(f"No copy of the memory was made, the nightly ones stay: {e}")
    tell_app("step service")
    install_service(asked)


def answers(seconds: int, any_version: bool) -> int:
    """Waits until the server answers, and this very version of it."""
    until, said = time.monotonic() + seconds, "nothing"
    while time.monotonic() < until:
        try:  # the settings too: it may be writing them
            address, known = _own_address(load_config().system_config)
            version = httpx.get(address, timeout=10, trust_env=False, **known).raise_for_status().json().get("version", "")
            if any_version or version == VERSION:
                return 0
            said = f"version {version or 'without a number'}"
        except (httpx.HTTPError, OSError, ValueError) as e:
            said = type(e).__name__
        time.sleep(1)
    print(f"The server does not answer as it should: {said}. What it says: {f'{SERVER}/logs/service.log' if MAC else 'journalctl -u ledgewick -n 50'}")
    return 1


def _own_address(system, host: str = "") -> tuple[str, dict]:
    """Where this computer itself asks its server, and what it needs for that."""
    known = Pairing().for_asking() if system.encrypted and Pairing().certificate.exists() else {}
    host = host or ("127.0.0.1" if system.host == EVERYWHERE else system.host)
    return f"{'https' if system.encrypted else 'http'}://{host}:{system.port}/setup", known


# --- The doctor ---


class Findings:
    def __init__(self):
        self.bad = 0

    def ok(self, text: str) -> None:
        print(f"  ✅ {text}")

    def warn(self, text: str, hint: str = "") -> None:
        print(f"  ⚠️  {text}{f' -> {hint}' if hint else ''}")

    def fail(self, text: str, hint: str = "") -> None:
        self.bad += 1
        print(f"  ❌ {text}{f' -> {hint}' if hint else ''}")

    def check(self, right: bool, good: str, wrong: str, hint: str = "") -> bool:
        if right:
            self.ok(good)
        else:
            self.fail(wrong, hint)
        return right


def doctor() -> int:
    """Shows no names, addresses of people or anything from the memory, only numbers of records."""
    see = Findings()
    print("This computer")
    see.check(sys.version_info[:2] == (3, 12), f"Python {platform.python_version()}", f"Python {platform.python_version()}, 3.12 is needed")
    total, used = video_memory()
    if MAC:
        see.ok(f"{graphics()}, {total:.0f} GB of the common memory for models")
    elif total:
        see.ok(f"{card_name()}, {used:.1f} of {total:.0f} GB are taken")
    else:
        see.warn("no NVIDIA card", "the talking model will be slow on the processor")
    free = shutil.disk_usage(SERVER).free / 1e9
    see.check(free > 5, f"{free:.0f} GB free on the disk", f"only {free:.1f} GB free on the disk")

    print("Settings")
    try:
        config = load_config()
        character = load_character(talk=config.person.language)
        see.ok(f"conf.yaml, the profile and the character are read, language: {config.person.language}")
    except Exception as e:  # any mistake of a person in a file
        see.fail(f"the settings are not read: {type(e).__name__}: {str(e)[:300]}")
        return 1
    if not (has_own() and PROFILE.exists()):
        see.warn("nobody has introduced themselves yet", "the app asks at its first start")
    open_to_others = [p.name for p in (PRIVATE, SERVER / "memory", SERVER / "logs") if p.exists() and p.stat().st_mode & 0o077]
    see.check(not open_to_others, "private files are readable only by you", f"others can read {', '.join(open_to_others)}", "chmod go= private memory logs")

    print("Models")
    ollama = config.llm_config.base_url.removesuffix("/v1")
    models, here, now = catalog.load(), catalog.in_ollama(ollama), config.model_dump()
    see.check(here is not None, "Ollama answers", "Ollama does not answer", "open -a Ollama" if MAC else "sudo systemctl start ollama")
    for name, share in on_processor(ollama):
        see.warn(f"{share:.0%} of {name} works on the processor, she answers slowly", "OLLAMA_FLASH_ATTENTION=1 and OLLAMA_KV_CACHE_TYPE=q8_0 in the settings of Ollama, or a smaller model")
    for role, about in models.roles.items():
        if not models.possible(role, total):
            continue
        chosen = [m for m in models.of(role) if m.used(now)]
        missing = [m.id for m in chosen if not m.installed(here or set())]
        if not about.needed and len(missing) == len(chosen):
            see.warn(f"{about.title}: not installed", f"python manage.py setup --add {role}")
        elif not chosen:
            see.warn(f"{about.title}: a model that is not in the catalogue")
        else:
            see.check(not missing, f"{about.title}: {', '.join(m.title for m in chosen)}", f"{about.title}: {', '.join(missing)} is not downloaded", "python manage.py setup")

    print("The server")
    system = config.system_config
    for host in dict.fromkeys(["127.0.0.1" if system.host == EVERYWHERE else system.host, *system.listen_also]):
        try:
            address, known = _own_address(system, host)
            code = httpx.get(address, timeout=10, trust_env=False, **known).status_code
            see.check(code == 200, f"answers on {host}:{system.port}", f"refuses on {host}:{system.port}: {code}", "see allowed_clients and allowed_hosts")
        except httpx.HTTPError as e:
            see.fail(f"does not answer on {host}:{system.port}: {type(e).__name__}", f"{START}, or: python run_server.py")
    limited = system.allowed_clients or os.environ.get("LEDGEWICK_ALLOWED_CLIENTS") or _in_unit("LEDGEWICK_ALLOWED_CLIENTS")
    if system.encrypted:
        see.ok("the connection is encrypted, only an app with the code may connect")
    elif system.host != "127.0.0.1" and not limited:
        see.warn("everybody in the network may connect", "system_config.encrypted, or the address of your Mac in allowed_clients")
    if shutil.which("systemctl"):
        for unit, why in (("ledgewick.service", "it will not start with the computer"), ("ledgewick-backup.timer", "the memory is not copied")):
            state = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True).stdout.strip()
            if state == "active":
                see.ok(f"{unit} works")
            else:
                see.warn(f"{unit} is {state}: {why}", "python manage.py setup")
    elif MAC:
        for agent, why in (("local.ledgewick.server", "it will not start with the computer"), ("local.ledgewick.backup", "the memory is not copied")):
            if said_by("launchctl", "print", f"gui/{os.getuid()}/{agent}"):
                see.ok(f"{agent} works")
            else:
                see.warn(f"{agent} is not there: {why}", "python manage.py setup")

    print("The memory")
    base = SERVER / "memory" / f"{character.id}.db"
    if base.exists():
        with sqlite3.connect(f"file:{base}?mode=ro", uri=True) as db:
            state = db.execute("PRAGMA quick_check").fetchone()[0]
            count = db.execute("SELECT (SELECT count(*) FROM messages), (SELECT count(*) FROM facts)").fetchone()
        see.check(state == "ok", f"whole: {count[0]} phrases, {count[1]} facts", f"the database is damaged: {state[:100]}")
    else:
        see.ok("empty, nobody has talked yet")
    copies = sorted(COPIES.glob("ledgewick-*.tar.gz")) if os.access(COPIES, os.R_OK) else []
    if copies:
        age = (datetime.now() - datetime.fromtimestamp(copies[-1].stat().st_mtime)).days
        (see.ok if age < 3 else see.warn)(f"{len(copies)} copies, the last one is {age} days old")
    else:
        see.warn("no copies yet")
    print(f"\n{'Everything needed works.' if not see.bad else f'Problems: {see.bad}'}")
    return min(see.bad, 1)


def on_processor(ollama: str) -> list[tuple[str, float]]:
    """The models that did not fit into the video memory as a whole. The one for the memory is there on purpose."""
    try:
        loaded = httpx.get(f"{ollama}/api/ps", timeout=5).raise_for_status().json().get("models", [])
    except (httpx.HTTPError, ValueError):
        return []
    return [(m["name"], 1 - m["size_vram"] / m["size"]) for m in loaded if 0 < m.get("size_vram", 0) < m.get("size", 0)]


def _in_unit(variable: str) -> bool:
    """Whether the service gets this variable: the network may be set there and not in conf.yaml."""
    if not shutil.which("systemctl"):
        return False
    said = subprocess.run(["systemctl", "show", "ledgewick.service", "-p", "Environment"], capture_output=True, text=True).stdout
    return f"{variable}=" in said


def app_address() -> str:
    system = load_config().system_config
    if not system.encrypted:
        return f"{system.host}:{system.port}"
    pairing = Pairing()
    pairing.make()
    host = next(iter(addresses()), system.host) if system.host == EVERYWHERE else system.host
    return f"{host}:{system.port}#{pairing.code()}"


# --- The copies ---


def is_running() -> bool:
    system = load_config().system_config
    try:
        socket.create_connection(("127.0.0.1" if system.host == EVERYWHERE else system.host, system.port), timeout=2).close()
        return True
    except OSError:
        return False


def restore(day: str, yes: bool) -> int:
    copies = sorted(COPIES.glob("*.tar.gz")) if os.access(COPIES, os.R_OK) else []
    if not copies:
        print(f"There are no copies in {COPIES}")
        return 1
    if not day:
        print(f"Copies in {COPIES}:")
        for copy in copies:
            print(f"  {copy.name.removesuffix('.tar.gz').removeprefix('ledgewick-'):36} {copy.stat().st_size / 1e6:.1f} MB")
        print("To put one back: python manage.py restore <name>")
        return 0
    copy = next((c for c in copies if c.name.removesuffix(".tar.gz").removeprefix("ledgewick-") == day), None)
    if not copy:
        print(f"There is no copy {day}. Without a name the command lists them.")
        return 1
    if is_running():
        print(f"The server is running and would write over it. Stop it first: {STOP}")
        return 1
    print("The memory, the profile, the settings and your characters become what they were then. What was forgotten since then comes back.")
    if not agree("Go on?", False, yes) and not yes:
        return 1
    now = backup.restore(copy, SERVER, COPIES)
    print(f"Done. How it was a moment ago is kept for {backup.KEEP} days as {now.name.removesuffix('.tar.gz')}.\nStart the server: {START_AGAIN}")
    return 0


# --- Start ---


def setup(args) -> int:
    if args.language:
        write_yaml(PROFILE, {**(read_yaml(PROFILE) if PROFILE.exists() else {}), "language": args.language})
    choose_models(args)
    bring_nvidia_libraries(args.yes)
    choose_address(args)
    if not args.no_service:
        tell_app("step service")
        install_service(args)
    if FOR_APP:  # install.sh says the address, and nobody shows that line
        return 0
    system = load_config().system_config
    print(f"\nDone. The address for the app: {app_address()}")
    if system.host == "127.0.0.1":
        print("Only this computer can connect. For another one: python manage.py setup --address <address>")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    s = commands.add_parser("setup")
    s.add_argument("--yes", action="store_true", help="ask nothing, take what is recommended")
    s.add_argument("--language", default="", choices=["", *available()], metavar="ID", help=f"of the talk: {', '.join(available())}")
    s.add_argument("--add", action="append", default=[], choices=["lesson", "video", "pictures"], help="an addition to install")
    s.add_argument("--talk", default="", choices=["", *(m.id for m in catalog.load().of("talk"))], metavar="ID", help="the talking model")
    s.add_argument("--address", default="", help="the address the app connects to")
    s.add_argument("--allow", action="append", default=[], help="the address of a computer that may connect")
    s.add_argument("--service", action="store_true", help="install the service without asking")
    s.add_argument("--no-service", action="store_true", help="do not offer it")
    commands.add_parser("doctor")
    commands.add_parser("models")
    commands.add_parser("use").add_argument("id")
    r = commands.add_parser("restore", help="without a name it lists the copies")
    r.add_argument("copy", nargs="?", default="", metavar="NAME", help="a day like 2026-12-24")
    r.add_argument("--yes", action="store_true", help="ask nothing")
    commands.add_parser("code")
    for name in ("prepare-update", "finish-update"):
        commands.add_parser(name).add_argument("before", type=Path)
    a = commands.add_parser("answers")
    a.add_argument("seconds", type=int)
    a.add_argument("--any-version", action="store_true")
    args = parser.parse_args()
    if args.command != "doctor" and not os.getuid():
        raise SystemExit("Run it as an ordinary user: the server must not have the rights of root. It asks for sudo itself.")
    os.umask(0o077)
    os.chdir(SERVER)
    match args.command:
        case "setup":
            return setup(args)
        case "doctor":
            return doctor()
        case "models":
            list_models()
        case "use":
            use(args.id)
        case "restore":
            return restore(args.copy, args.yes)
        case "code":
            print(app_address())
        case "prepare-update":
            prepare_update(args.before)
        case "finish-update":
            finish_update(args.before)
        case "answers":
            return answers(args.seconds, args.any_version)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit("\nStopped. Run it again, it goes on from here.")
