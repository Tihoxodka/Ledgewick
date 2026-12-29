"""The catalogue of models, the installer and the nightly copy. No internet, no Ollama, nothing outside a temporary folder."""

from contextlib import closing
from datetime import date
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import plistlib
import re
import socket
import sqlite3
import subprocess
import tarfile
import tempfile
import threading
import time
import zipfile
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import manage
from starlette.responses import PlainTextResponse
import uvicorn
from companion import catalog, config, language, nvidia_libraries
from companion.agent.llm import OllamaLLM
from companion.config import DEFAULTS, read_yaml
from companion.long_term_memory import EMBED_MODEL
from companion.pairing import Pairing
from companion.server import LocalOnly
from service import backup


def test_catalog_and_defaults_agree():
    """The default settings name exactly the recommended models: a fresh server works after `setup` without a conf.yaml."""
    models, defaults = catalog.load(), read_yaml(DEFAULTS)
    for role, about in models.roles.items():
        assert any(m.recommended for m in models.of(role)), role
        if about.needed:
            for id in language.available():
                recommended = models.best(role, 24, id)
                assert len(recommended) == 1 and recommended[0].used(config.in_language(defaults, id)), (role, id)
            assert all(m.settings for m in models.of(role)) or len(models.of(role)) == 1
    assert models.of("memory")[0].source.ollama == EMBED_MODEL
    named = {m.source.folder for m in models.of("lesson")}
    lesson = (config.SERVER / "companion" / "teacher" / "lesson.py").read_text("utf8")
    assert all(f'"{folder}"' in lesson for folder in named)
    # A card that is too small, another language: nobody decides for the person
    assert models.best("talk", 6) == [] and models.best("hearing", 24, "sv") == [] and models.best("talk", 24, "sv")


def test_a_download_goes_on_and_is_checked():
    archive = io.BytesIO()
    with tarfile.open(fileobj=archive, mode="w:bz2") as tar:
        info = tarfile.TarInfo("ears/tokens.txt")
        info.size = 3
        tar.addfile(info, io.BytesIO(b"abc"))
    data, asked = archive.getvalue(), []

    class Files(BaseHTTPRequestHandler):
        def do_GET(self):
            start = int((self.headers.get("Range") or "bytes=0-")[6:-1])
            asked.append(start)
            self.send_response(206 if start else 200)
            self.send_header("Content-Length", str(len(data) - start))
            self.end_headers()
            self.wfile.write(data[start:])

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Files)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    address = f"http://127.0.0.1:{server.server_port}/ears.tar.bz2"

    def ears(sha256):
        source = {"archive": address, "sha256": sha256, "folder": "ears", "files": ["tokens.txt"]}
        return catalog.Model(id="e", role="hearing", title="Ears", source=source, disk_gb=0, licence="MIT")

    try:
        with tempfile.TemporaryDirectory() as tmp, patch.object(catalog, "MODELS", Path(tmp)):
            good = ears(hashlib.sha256(data).hexdigest())
            assert not good.installed(set())
            part = Path(tmp) / ".ears.tar.bz2.part"
            part.write_bytes(data[:40])  # stopped half-way the last time
            catalog.download(good, lambda _: None)
            assert asked == [40] and good.installed(set()) and (Path(tmp) / "ears" / "tokens.txt").read_text() == "abc"
            assert [p.name for p in Path(tmp).iterdir()] == ["ears"]
            try:
                catalog.download(ears("0" * 64), lambda _: None)
                raise AssertionError("a wrong checksum passed")
            except ValueError as e:
                assert "checksum" in str(e) and not part.exists() and good.installed(set())
    finally:
        server.shutdown()


def test_a_program_in_a_zip_can_be_started():
    with tempfile.TemporaryDirectory() as tmp:
        archive, folder = Path(tmp) / "a.zip", Path(tmp) / "engine"

        def pack(link):
            with zipfile.ZipFile(archive, "w") as packed:
                for name, mode, text in (("run", 0o100755, "#!/bin/sh\necho draws"), ("lib.so.1", 0o100644, "library"), ("lib.so", 0o120777, link)):
                    about = zipfile.ZipInfo(name)
                    about.create_system, about.external_attr = 3, mode << 16
                    packed.writestr(about, text)

        pack("lib.so.1")
        catalog._unpack(archive, folder)
        assert subprocess.run([folder / "run"], capture_output=True, text=True).stdout == "draws\n"
        assert (folder / "lib.so").is_symlink() and (folder / "lib.so").read_text() == "library"
        pack("../../etc/passwd")
        try:
            catalog._unpack(archive, folder)
            raise AssertionError("a link out of the folder was made")
        except ValueError:
            assert (folder / "run").exists()  # the old one stays


def test_the_libraries_of_nvidia_come_once_only_when_needed_and_are_those_of_the_lock():
    for machine in ("x86_64", "aarch64"):
        assert [address.rsplit("/", 1)[-1].split("-")[0] for address, _ in nvidia_libraries.wheels(machine)] == ["nvidia_cublas_cu12", "nvidia_cudnn_cu12"]
        assert all(address.endswith(f"{machine}.whl") and len(sha256) == 64 for address, sha256 in nvidia_libraries.wheels(machine))
    for lesson, has, said, wanted in ((True, True, "", True), (True, True, "no", False), (False, True, "", False), (True, False, "", False)):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.multiple(nvidia_libraries, in_environment=lambda tmp=tmp: Path(tmp) / "env", has_card=lambda has=has: has),
            patch.object(nvidia_libraries.platform, "system", lambda: "Linux"),
            patch.object(catalog, "MODELS", Path(tmp)),
        ):
            if lesson:
                (Path(tmp) / "kb-whisper-medium").mkdir()
            with patch.dict(os.environ, LEDGEWICK_NVIDIA_LIBRARIES=said):
                assert nvidia_libraries.wanted() == wanted, (lesson, has, said)
                assert nvidia_libraries.place() == nvidia_libraries.FOLDER / "nvidia"
                (Path(tmp) / "env" / "cublas").mkdir(parents=True)  # an older installation keeps its own
                assert not nvidia_libraries.wanted() and nvidia_libraries.place() == Path(tmp) / "env"
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / "data" / "libraries"

        def fetch(address, part, sha256, say):
            if sha256 == "broken":
                raise ValueError("no internet")
            with zipfile.ZipFile(part, "w") as packed:
                packed.writestr(f"nvidia/{address}/lib/lib{address}.so", sha256)
            return part

        with patch.object(catalog, "_fetch", fetch):
            nvidia_libraries.bring(folder, [("cublas", "1"), ("cudnn", "2")], print)
            assert nvidia_libraries.here(folder, [("cublas", "1"), ("cudnn", "2")]) and not nvidia_libraries.here(folder, [("cublas", "1"), ("cudnn", "3")])
            try:
                nvidia_libraries.bring(folder, [("cublas", "3"), ("cudnn", "broken")], print)
                raise AssertionError("half of the libraries passed")
            except ValueError:
                assert (folder / "nvidia/cublas/lib/libcublas.so").read_text() == "1"  # the old ones stay
            nvidia_libraries.bring(folder, [("cublas", "3"), ("cudnn", "4")], print)
        assert (folder / "nvidia/cublas/lib/libcublas.so").read_text() == "3" and [p.name for p in folder.parent.iterdir()] == ["libraries"]


def test_drawing_is_only_for_a_computer_that_can_do_it():
    models = catalog.load()
    for system, machine, video, can in (("Linux", "x86_64", 12, True), ("Linux", "x86_64", 8, False), ("Linux", "aarch64", 24, False), ("Darwin", "arm64", 24, False)):
        with patch.multiple(catalog.platform, system=lambda: system, machine=lambda: machine):
            assert models.possible("pictures", video) == can and models.possible("talk", video), (system, machine, video)
    assert len({m.source.sha256 for m in models.of("pictures")}) == 6
    said, told = SimpleNamespace(talk="", add=["pictures"], yes=True), []
    with patch.multiple(manage, bring=lambda model, _: told.append(model.id), video_memory=lambda: (24, 0), card_name=lambda: "", print=lambda *a, **k: told.append(a and a[0]), create=True), \
         patch.object(catalog.Catalog, "possible", lambda self, role, _: role != "pictures"), patch.object(catalog, "in_ollama", lambda *_: set()), \
         patch.object(manage, "add_settings", lambda _: None):
        manage.choose_models(said)
    assert any("No drawing pictures here" in str(line) for line in told) and "z-image-turbo" not in told


def test_settings_are_added_and_not_replaced():
    with tempfile.TemporaryDirectory() as tmp:
        file = Path(tmp) / "conf.yaml"
        with patch.object(manage, "SETTINGS", file), patch.object(config, "PRIVATE", Path(tmp)):
            file.write_text("system_config:\n  host: 10.1.1.1 # the cable\n", "utf8")
            manage.add_settings({"system_config": {"host": "10.1.1.1"}})
            assert "the cable" in file.read_text("utf8")  # nothing new, nothing touched
            manage.add_settings({"system_config": {"port": 5}, "llm_config": {"model": "x"}})
            assert read_yaml(file) == {"system_config": {"host": "10.1.1.1", "port": 5}, "llm_config": {"model": "x"}}
            assert "the cable" in (Path(tmp) / "conf.yaml.before").read_text("utf8")


def test_service_files_are_filled_in():
    clocks = catalog.load().video_cards["NVIDIA GeForce RTX 3080 Ti"]
    files = {path.name: text for path, text in manage.service_files(clocks).items()}
    assert files.keys() == {"ledgewick.service", "ledgewick-backup.service", "ledgewick-backup.timer", "ledgewick-gpu-clocks.service", "ledgewick-gpu-clocks.py"}
    for name, text in files.items():
        if not name.endswith(".py"):
            assert not re.search(r"\{\w+\}", text), name
    assert f"WorkingDirectory={config.SERVER}\n" in files["ledgewick.service"] and " 1500 2130 9501\n" in files["ledgewick-gpu-clocks.service"]
    assert not any("clocks" in path.name for path in manage.service_files(None))  # an unknown card is left alone


def test_service_files_of_a_mac():
    with patch.object(manage, "MAC", True):
        files = {path.name: text for path, text in manage.service_files(None).items()}
    assert files.keys() == {"local.ledgewick.server.plist", "local.ledgewick.backup.plist"}
    for name, text in files.items():
        agent = plistlib.loads(text.encode())
        assert agent["Label"] == name.removesuffix(".plist") and agent["Umask"] == 0o077 and not re.search(r"\{\w+\}", text), name
        assert agent["ProgramArguments"][0] == f"{config.SERVER}/.venv/bin/python"


def test_the_service_takes_over_from_its_old_name():
    with tempfile.TemporaryDirectory() as tmp:
        units, copies, calls = Path(tmp) / "units", Path(tmp) / "ledgewick", []
        (units / "millina.service.d").mkdir(parents=True)
        (units / "millina.service.d" / "net.conf").write_text("[Service]\nEnvironment=MILLINA_ALLOWED_HOSTS=pc\n")
        for name in ("millina.service", "millina-backup.timer", "millina.service.before", "ledgewick.service"):
            (units / name).write_text(name)
        (Path(tmp) / "millina").mkdir()
        (Path(tmp) / "millina" / "millina-2026-12-24.tar.gz").write_text("copy")

        def sudo(*command):
            calls.append([*map(str, command)])
            if command[0] != "systemctl":
                subprocess.run([str(x) for x in command], check=True)

        with patch.multiple(manage, MAC=False, UNITS=units, COPIES=copies, OLD_COPIES=Path(tmp) / "millina", sudo=sudo):
            manage.move_from_old_name()
            assert calls[0] == ["systemctl", "disable", "--now", "millina-backup.timer", "millina.service"]
            done = len(calls)
            manage.move_from_old_name()
            assert len(calls) == done  # the second time there is nothing to do
        assert (units / "ledgewick.service.d" / "net.conf").read_text() == "[Service]\nEnvironment=LEDGEWICK_ALLOWED_HOSTS=pc\n"
        assert (units / "ledgewick.service").read_text() == "ledgewick.service" and (units / "millina.service.old-name").exists()
        assert [p.name for p in copies.iterdir()] == ["ledgewick-2026-12-24.tar.gz"] and not (Path(tmp) / "millina").exists()


def test_a_short_context_is_made_longer():
    """Ollama takes 4096 tokens by itself on a small card and drops the beginning of a talk without a word."""
    asked, given = [], {"small": 4096, "small-32k": 32768, "big:1b": 131072}

    class Ollama(BaseHTTPRequestHandler):
        loaded = ""

        def do_GET(self):
            name = Ollama.loaded if ":" in Ollama.loaded else f"{Ollama.loaded}:latest"
            self.answer({"models": [{"name": name, "context_length": given[Ollama.loaded], "size": 9, "size_vram": 9}]})

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == "/api/create":
                asked.append(body)
            elif body.get("keep_alive") != 0:
                Ollama.loaded = body["model"]
            self.answer({})

        def answer(self, data):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps(data).encode())

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Ollama)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        address = f"http://127.0.0.1:{server.server_port}/v1"
        assert OllamaLLM("big:1b", address, unload_at_exit=False).model == "big:1b" and not asked
        assert OllamaLLM("small", address, unload_at_exit=False).model == "small-32k"
        assert asked == [{"model": "small-32k", "from": "small", "parameters": {"num_ctx": 32768}, "stream": False}]
    finally:
        server.shutdown()


def test_an_encrypted_server_lets_in_only_those_with_the_code():
    async def hello(scope, receive, send):
        if scope["type"] == "http":
            await PlainTextResponse("hello")(scope, receive, send)

    with tempfile.TemporaryDirectory() as tmp:
        pairing = Pairing(Path(tmp) / "connection")
        pairing.make()
        code = pairing.code()
        again = Pairing(Path(tmp) / "connection")
        again.make()
        assert again.code() == code and re.fullmatch(r"[\w-]{22}\.[\w-]{22}", code)  # the apps go on working
        assert all(file.stat().st_mode & 0o077 == 0 for file in (pairing.private_key, Path(tmp) / "connection/key.txt"))
        with closing(socket.socket()) as free:
            free.bind(("127.0.0.1", 0))
            port = free.getsockname()[1]
        guard = LocalOnly(hello, port=port, app_header=True, pairing=pairing)
        server = uvicorn.Server(uvicorn.Config(guard, port=port, log_level="error", lifespan="off", ssl_certfile=pairing.certificate, ssl_keyfile=pairing.private_key))
        thread = threading.Thread(target=server.run, daemon=True)
        thread.start()
        while not server.started:
            time.sleep(0.01)
        try:
            address, asking = f"https://127.0.0.1:{port}/", pairing.for_asking()
            assert httpx.get(address, trust_env=False, **asking).text == "hello"
            new_address = {**asking["headers"], "Host": f"brain.local:{port}", "Origin": f"https://brain.local:{port}"}
            assert httpx.get(address, trust_env=False, verify=asking["verify"], headers=new_address).status_code == 200
            for wrong in ({}, {"X-Ledgewick-Key": ""}, {"X-Ledgewick-Key": pairing.key[:-1]}, {"X-Ledgewick-Key": "ключ".encode()}):
                assert httpx.get(address, trust_env=False, verify=asking["verify"], headers=wrong).status_code == 403, wrong
            try:
                httpx.get(address, trust_env=False)
                raise AssertionError("a certificate nobody knows was taken")
            except httpx.ConnectError:
                pass
        finally:
            server.should_exit = True
            thread.join(5)


def test_nightly_copy():
    with tempfile.TemporaryDirectory() as tmp:
        root, copies = Path(tmp) / "companion", Path(tmp) / "copies"
        server = root / "server"
        for folder in (server / "memory", server / "private", root / "packs/characters/default", root / "packs/characters/mine", copies):
            folder.mkdir(parents=True)
        (server / "private/profile.yaml").write_text("name: Anna")
        (root / "packs/characters/mine/usual.md").write_text("Kind.")
        for day in range(1, 10):
            (copies / f"ledgewick-2020-01-0{day}.tar.gz").write_text("old")
        with closing(sqlite3.connect(server / "memory/default.db")) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("CREATE TABLE facts (text)")
            db.execute("INSERT INTO facts VALUES ('tea')")
            db.commit()  # open and not yet written into the main file
            done = backup.back_up(server, copies)
        assert done.name == f"ledgewick-{date.today().isoformat()}.tar.gz" and done.stat().st_mode & 0o077 == 0
        assert len(list(copies.iterdir())) == backup.KEEP and not (copies / "ledgewick-2020-01-03.tar.gz").exists()
        with tarfile.open(done) as tar:
            names = set(tar.getnames())
            tar.extractall(Path(tmp) / "out", filter="data")
        assert {"server/memory/default.db", "server/private/profile.yaml", "packs/characters/mine/usual.md"} <= names
        assert not any("default/" in name or name.endswith("characters/default") for name in names)
        with closing(sqlite3.connect(Path(tmp) / "out/server/memory/default.db")) as db:
            assert db.execute("SELECT text FROM facts").fetchall() == [("tea",)]


def test_setup_asks_only_what_it_must():
    said = SimpleNamespace(yes=True, language="", talk="", add=[], address="", allow=[], service=False, no_service=True)
    brought = []
    with tempfile.TemporaryDirectory() as tmp:
        with patch.multiple(manage, SETTINGS=Path(tmp) / "conf.yaml", bring=lambda model, _: brought.append(model.id), print=lambda *a, **k: None,
                            video_memory=lambda: (12.0, 0.0), card_name=lambda: "A card", addresses=lambda: {"100.1.1.1": "tailscale0", "192.168.1.5": "eth0"}, create=True), \
             patch.object(config, "SETTINGS", Path(tmp) / "conf.yaml"), patch.object(config, "PRIVATE", Path(tmp)), \
             patch.object(catalog, "in_ollama", lambda *_: set()), \
             patch.object(manage, "Pairing", lambda: Pairing(Path(tmp) / "connection")):
            assert manage.setup(said) == 0
            assert brought == ["gemma4-12b", "qwen3-embedding", "gigaam-v3", "silero-v5-ru"]
            assert read_yaml(Path(tmp) / "conf.yaml") == {"system_config": {"host": "100.1.1.1", "encrypted": True}}
            said.address = manage.EVERYWHERE  # as install.sh does for another computer
            assert manage.setup(said) == 0 and read_yaml(Path(tmp) / "conf.yaml")["system_config"] == {"host": "0.0.0.0", "encrypted": True}
            assert re.fullmatch(r"100\.1\.1\.1:12393#\S{45}", manage.app_address())
            said.add, said.address, said.allow = ["lesson"], "192.168.1.5", ["192.168.1.9"]
            assert manage.setup(said) == 0 and brought[-1] == "piper-alma"
            assert read_yaml(Path(tmp) / "conf.yaml")["system_config"] == {"host": "192.168.1.5", "allowed_clients": ["192.168.1.9"], "encrypted": True}


def test_a_copy_is_put_back():
    def remember(path, text):
        with closing(sqlite3.connect(path)) as db, db:
            db.execute("CREATE TABLE IF NOT EXISTS messages (text)")
            db.execute("DELETE FROM messages")
            db.execute("INSERT INTO messages VALUES (?)", (text,))

    def remembered(path):
        with closing(sqlite3.connect(path)) as db:
            return db.execute("SELECT text FROM messages").fetchone()[0]

    with tempfile.TemporaryDirectory() as folder:
        top, copies = Path(folder) / "top", Path(folder) / "copies"
        server, mine = top / "server", top / "packs" / "characters" / "mine"
        for path in (server / "memory", server / "private", mine, copies):
            path.mkdir(parents=True)
        memory, conf, base = server / "memory" / "she.db", server / "conf.yaml", mine / "usual.md"
        remember(memory, "then")
        conf.write_text("then")
        base.write_text("then")
        (server / "private" / "profile.yaml").write_text("then")
        then = backup.back_up(server, copies, "ledgewick-2026-12-24")
        remember(memory, "now")
        for path in (conf, base, server / "private" / "profile.yaml", server / "private" / "new.txt"):
            path.write_text("now")
        (server / "memory" / "she.db-wal").write_bytes(b"of the present one")

        with patch.object(manage, "COPIES", copies), patch.object(manage, "SERVER", server):
            with patch.object(manage, "is_running", lambda: True):
                assert manage.restore("2026-12-24", yes=True) == 1 and conf.read_text() == "now"
            with patch.object(manage, "is_running", lambda: False):
                assert manage.restore("2026-12-25", yes=True) == 1 and conf.read_text() == "now"
                assert manage.restore("2026-12-24", yes=True) == 0
        assert remembered(memory) == conf.read_text() == base.read_text() == "then"
        assert [p.name for p in (server / "private").iterdir()] == ["profile.yaml"]
        assert not [p for p in server.iterdir() if p.name.startswith(".restore")]
        # The way back
        before, = copies.glob("before-restore-*.tar.gz")
        backup.restore(before, server, copies)
        assert remembered(memory) == conf.read_text() == "now" and (server / "private" / "new.txt").exists()

        # A broken copy changes nothing, an old state does not outlive "forget it"
        (server / "memory" / "she.db").write_bytes(b"SQLite format 3\0" + b"x" * 5000)
        with tarfile.open(copies / "broken.tar.gz", "w:gz") as tar:
            tar.add(memory, "server/memory/she.db")
        settings = conf.read_text()
        backup.restore(then, server, copies)  # the memory of now is broken: that is when a copy is needed
        assert remembered(memory) == "then"
        conf.write_text(settings)
        try:
            backup.restore(copies / "broken.tar.gz", server, copies)
            raise AssertionError("a broken copy was taken")
        except (SystemExit, sqlite3.DatabaseError):
            pass
        assert remembered(memory) == "then" and conf.read_text() == settings
        os.utime(before, (0, 0))
        backup.back_up(server, copies)
        assert then.exists() and not before.exists()


def test_the_version_is_that_of_the_app():
    """By it the app sees that a server is older. A release raises all three, see docs/RELEASES.md."""
    lock = (config.SERVER / "uv.lock").read_text("utf8")
    assert re.search(r'name = "companion-server"\nversion = "([^"]+)"', lock)[1] == config.VERSION
    package = config.SERVER.parent / "apps" / "desktop" / "package.json"
    if package.exists():
        assert json.loads(package.read_text("utf8"))["version"] == config.VERSION


def test_who_installed_the_server():
    from companion import setup

    with tempfile.TemporaryDirectory() as tmp:
        for name, who in (("ledgewick-server", "app"), ("Ledgewick Server", "app"), ("companion", "hand")):
            with patch.object(setup, "SERVER", Path(tmp) / name / "server"), patch.dict(os.environ):
                os.environ.pop("LEDGEWICK_DOCKER", None)
                assert setup.installed() == who
                os.environ["LEDGEWICK_DOCKER"] = "1"
                assert setup.installed() == "docker"
        (Path(tmp) / "ledgewick-server" / ".git").mkdir(parents=True)
        with patch.object(setup, "SERVER", Path(tmp) / "ledgewick-server" / "server"):
            assert setup.installed() == "hand", "somebody's own copy of the repository"


def test_an_update_keeps_what_the_person_has_chosen():
    own = {"llm_config": {"model": "somebody/else:7b"}, "asr_config": {"num_threads": 2}}
    brought = []
    with tempfile.TemporaryDirectory() as tmp:
        settings, before = Path(tmp) / "conf.yaml", Path(tmp) / "before"
        config.write_yaml(settings, own)
        (before / "catalog").mkdir(parents=True)
        (before / "catalog" / "models.yaml").write_text(catalog.FILE.read_text("utf8"), "utf8")
        lesson = {m.id for m in catalog.load().of("lesson")}
        with patch.multiple(manage, SETTINGS=settings, bring=lambda model, _: brought.append(model.id), print=lambda *a, **k: None,
                            video_memory=lambda: (12.0, 0.0), card_name=lambda: "A card", create=True), \
             patch.object(config, "SETTINGS", settings), patch.object(config, "PRIVATE", Path(tmp)), \
             patch.object(catalog, "in_ollama", lambda *_: set()), \
             patch.object(catalog.Model, "installed", lambda self, _: self.role == "lesson"):
            asked = manage.for_update(before)
            assert asked.add == ["lesson"], "what was there is brought up to date, new additions are not"
            manage.choose_models(asked)
            assert not {"gemma4-12b", "gemma4-e4b"} & {*brought}, "a model that is not in the catalogue stays"
            assert lesson <= {*brought} and "gigaam-v3" in brought
            assert read_yaml(settings) == own
            assert manage.for_update(Path(tmp) / "nothing").add == ["lesson"], "the old catalogue cannot be read"


def test_what_an_update_leaves_is_deleted_in_time():
    with tempfile.TemporaryDirectory() as folder:
        top, copies = Path(folder) / "top", Path(folder) / "copies"
        for path in (top / "server" / "memory", top / ".update" / "data", copies):
            path.mkdir(parents=True)
        made = backup.back_up(top / "server", copies, f"{backup.UPDATE}2026-12-24-101010")
        assert made.exists() and (top / ".update").exists()
        for path in (made, top / ".update"):
            os.utime(path, (time.time() - (backup.KEEP + 1) * 86400,) * 2)
        backup.back_up(top / "server", copies)
        assert not made.exists() and not (top / ".update").exists()
