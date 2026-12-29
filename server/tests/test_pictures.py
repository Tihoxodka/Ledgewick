"""Pictures, with a pretend Ollama and a pretend drawing program: who leaves the video card when, what is kept and what is not."""

import asyncio
import base64
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from companion import config, debug_trace, language, user
from companion.agent.agent import Agent
from companion.characters import Character
from companion.config import Person
from companion.conversations import single_conversation as single
from companion.long_term_memory import memory
from companion.pictures import asked, looks, routes, studio as studio_file, texts
from companion.pictures.studio import NotDrawn, Order, Studio, studio
from companion.service_context import ServiceContext
from companion.teacher.lesson import teacher

PNG = b"\x89PNG a pretend picture"

# Answers like sd-server. The mode: draws, slow (never ends), broken (says failed), dead (does not start)
PROGRAM = f"""#!{sys.executable}
import base64, json, os, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
port, folder = int(sys.argv[sys.argv.index("--listen-port") + 1]), os.path.dirname(os.path.abspath(sys.argv[0]))
mode = open(folder + "/mode").read()
assert "secret" not in " ".join(sys.argv)
if mode == "dead":
    sys.exit(1)
class Answers(BaseHTTPRequestHandler):
    def say(self, what):
        body = json.dumps(what).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self):
        done = {{"status": "completed", "result": {{"images": [{{"b64_json": base64.b64encode({PNG!r}).decode()}}]}}}}
        self.say({{}} if "capabilities" in self.path else done if mode == "draws" else {{"status": "generating" if mode == "slow" else "failed"}})
    def do_POST(self):
        asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        print("the program prints", asked["prompt"], flush=True)
        self.say({{"poll_url": "/sdcpp/v1/jobs/1"}} if asked["embed_image_metadata"] is False else {{}})
    def log_message(self, *_): pass
HTTPServer(("127.0.0.1", port), Answers).serve_forever()
"""


class Ollama(ThreadingHTTPServer):
    """Knows whether the talking model is loaded."""

    def __init__(self):
        self.loaded, self.did, self.refuse = True, [], 0
        world = self

        class Answers(BaseHTTPRequestHandler):
            def say(self, code, what):
                body = json.dumps(what).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                self.say(200, {"models": [{"name": "talk:12b"}] if world.loaded else []})

            def do_POST(self):
                asked = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                if asked.get("keep_alive") == 0:
                    world.did.append("leaves")
                    world.loaded = False
                elif world.refuse:
                    world.refuse -= 1
                    return self.say(500, {})
                else:
                    world.did.append("comes back")
                    world.loaded = True
                self.say(200, {"message": {"content": ""}})

            def log_message(self, *_):
                pass

        super().__init__(("127.0.0.1", 0), Answers)
        threading.Thread(target=self.serve_forever, daemon=True).start()


@contextmanager
def drawing(one: Studio, mode: str = "draws"):
    """The studio with everything pretended."""
    ollama = Ollama()
    with tempfile.TemporaryDirectory() as tmp:
        program = Path(tmp) / "sd-server"
        program.write_text(PROGRAM)
        program.chmod(0o700)
        (Path(tmp) / "mode").write_text(mode)
        talk = SimpleNamespace(_ollama=f"http://127.0.0.1:{ollama.server_port}", model="talk:12b", keep_alive=-1)
        files = {id: Path(tmp) / id for id in ("flux2-klein-4b", "flux2-vae", "z-image-turbo", "z-image-vae", "qwen3-4b-encoder")}
        with patch.multiple(one, installed=True, _talk=talk, _program=program, _files=files, _task=None):
            try:
                yield ollama
            finally:
                ollama.shutdown()


def test_the_talking_model_always_comes_back():
    async def failing(mode, cancel=False, limit=studio_file.LIMIT):
        one = Studio()
        with drawing(one, mode) as ollama, patch.object(studio_file, "LIMIT", limit):
            if cancel:
                asyncio.get_running_loop().call_later(0.6, one.cancel, "me")
                one.cancel("somebody else")
            try:
                await one.draw(Order("a secret cat"), "me")
                raise AssertionError("there is a picture")
            except NotDrawn as e:
                assert ollama.loaded and not one.busy and ollama.did == ["leaves", "comes back"], (mode, ollama.did)
                return str(e)

    async def all_of_them():
        assert await asyncio.gather(failing("broken"), failing("dead")) == ["failed", "failed"]
        assert await failing("slow", cancel=True) == "cancelled"
        assert await failing("slow", limit=0.7) == "failed"

        one = Studio()
        with drawing(one) as ollama:
            ollama.refuse = 2  # it comes back at the third try
            assert await one.draw(Order("a cat"), "me") == PNG and ollama.loaded

        # The turn is gone, the picture comes all the same, and whoever needs the model waits
        with drawing(one) as ollama:
            got, ticks = [], []

            async def ready(picture):
                got.append((picture, ollama.loaded))

            async def tick():
                ticks.append(1)

            turn = asyncio.create_task(one.draw(Order("a cat"), "me", ready, tick))
            await asyncio.sleep(0.03)
            turn.cancel()
            assert one.busy
            try:
                await one.draw(Order("a dog"), "me")
                raise AssertionError("two at once")
            except NotDrawn as e:
                assert str(e) == "busy"
            await one.over()
            assert got == [(PNG, False)] and ticks and ollama.loaded and not one.busy

    asyncio.run(all_of_them())


def companion(incognito=False, **more):
    context = ServiceContext()
    context.character = Character(**{"id": "robin", "name": "Робин", "usual": "Usual.", **more})
    context.config = SimpleNamespace(llm_config=SimpleNamespace(temperature=1.0))
    context.agent_engine = Agent(llm=SimpleNamespace(temperature=1.0))
    context.client_uid, context.unrestricted, context.local_tts = "app", incognito, True
    return context


@contextmanager
def private():
    with tempfile.TemporaryDirectory() as tmp, patch.object(config, "PRIVATE", Path(tmp)):
        yield Path(tmp)


def files(folder: Path) -> list[str]:
    return sorted(str(p.relative_to(folder)) for p in folder.rglob("*") if p.is_file())


def with_portrait(character) -> looks.Album:
    album = looks.Album(character)
    album.begin(looks.Looks(look="a human, short grey hair"), b"face", "a blue coat", "Обычный", b"whole")
    return album


def test_outfits_and_portraits_are_kept():
    with private() as folder, patch.object(studio, "installed", True):
        context = companion()
        assert "pictures" not in files(folder) and not looks.Album(context.character).ready
        album = with_portrait(context.character)
        assert album.ready and album.worn.clothes == "a blue coat"
        album.add("Зелёный", "a green cardigan", b"green")
        again = looks.Album(context.character)
        assert again.worn.name == "Зелёный" and again.picture("2") == b"green" and again.picture("../looks") is None
        assert all(p.stat().st_mode & 0o077 == 0 for p in folder.rglob("*"))
        assert "Зелёный" in looks.for_character(context) and "short grey hair" in looks.for_character(context)
        for id, right in (("2", False), ("1", True)):
            try:
                again.drop(id)
                assert right
            except ValueError:
                assert not right
        # Another portrait puts the old one aside
        again.begin(looks.Looks(look="a human, red hair"), b"new face", "a red coat", "Обычный", b"new whole")
        before, = (folder / "pictures").glob("robin-before-*")
        assert (before / "portrait.png").read_bytes() == b"face" and looks.Album(context.character).picture("portrait") == b"new face"

        # In incognito other clothes live until the end of it
        hidden, then = companion(incognito=True), files(folder)
        album = looks.album_for(hidden)
        album.add("Тайный", "a secret coat", b"secret")
        assert looks.album_for(hidden).worn.name == "Тайный" and "Тайный" in looks.for_character(hidden)
        assert files(folder) == then and looks.Album(hidden.character).worn.name == "Обычный"
        hidden.last_picture = ("thing", "secret", 0.0)
        with patch.object(ServiceContext, "_set_persona", lambda _: None), patch.object(Agent, "set_memory_from_history", lambda *_: None):
            asyncio.run(hidden.apply_session_profile(False))
        assert hidden.album is None and hidden.last_picture is None and "Тайный" not in looks.for_character(hidden)
    with patch.object(studio, "installed", False):
        assert looks.for_character(companion()) == ""  # not a word for the model without the addition


def test_a_grown_up_and_nothing_sexual():
    assert texts.grown_up("a young girl, 14 years old, baby blue eyes, childish face") == "a woman, thirty-year-old, baby blue eyes, adult face"
    calls = []

    async def ask(prompt, form, **_):
        calls.append(prompt)
        return {k: k == "young" and "schoolyard" in prompt for k in form}

    with patch.object(texts, "ask", ask):
        for prompt, right in {
            "a cat on a windowsill": True, "a naked man": False, "a woman in see-through lingerie": False, "an erotic scene": False,
            "a Sussex village": True, "a kiss in a schoolyard": False,
        }.items():
            assert asyncio.run(texts.allowed(prompt)) == right, prompt
    assert len(calls) == 3  # the three obvious ones did not even reach the model

    for character, who in ((companion().character, "woman"), (companion(gender="male").character, "man"), (companion(gender="neutral").character, "person"), (companion(kind="корги").character, "being")):
        with private():
            scene = with_portrait(character).scene("walks in a park", "")
        assert f"The same {who} as" in scene and ("clearly adult" in scene or "fully grown" in scene) and "clothes of the second picture" in scene and "{" not in scene


def test_every_language_has_the_words_for_it():
    mine = user.profile
    try:
        for id, yes, no in (
            ("ru", ["Нарисуй кота в шляпе", "Покажись", "Покажи, как ты работаешь за ноутбуком", "Можешь показать себя?", "Нарисууй как ты работаешь", "Пришли селфи с моря", "Переоденься в зелёный свитер", "Нарисуешь мне дом?", "Сфоткайся в парке", "Сгенерируй себя в парке"],
             ["Как дела?", "Запиши молоко в список", "Что нового?", "Расскажи про маяк", "Покажи мои напоминания"]),
            ("en", ["Draw a cat in a hat", "Show me yourself", "Show me how you work on a laptop", "Send me a selfie", "Change into a green sweater", "Generate a photo of yourself"],
             ["How are you?", "Tell me about a lighthouse", "Show me my reminders"]),
        ):
            user.set_user(mine.model_copy(update={"language": id}))
            pattern = language.pattern("pictures.asked")
            assert all(pattern.search(phrase) for phrase in yes) and not any(pattern.search(phrase) for phrase in no), id
            for kind in ("thing", "herself", "clothes"):
                assert len(language.note(f"pictures.announce.{kind}")) > 1
            assert "{" not in language.prompt("picture-plan", character="Robin", outfits="-")
    finally:
        user.set_user(mine)


def talk(context, phrase, plan, allowed=True, metadata=None, planner=None):
    """One turn. What the app got, and the notes the model got."""
    got, asked_model, notes = [], [], []

    async def send(text):
        got.append(json.loads(text))

    async def post_chat(messages, **_):
        asked_model.append(messages)
        return json.dumps(plan)

    async def reply(messages, system=""):
        notes.append((studio.busy, messages))
        yield "Вот, смотри."

    async def nothing(*_, **__):
        return None

    async def decent(*_, **__):
        return allowed

    async def begin():
        memory._turns += 1

    context.agent_engine._llm.chat_completion = reply
    context.history_uid = ""
    with patch.multiple(memory, _post_chat=planner or post_chat, context=context, begin_turn=begin), \
         patch.object(asked, "allowed", decent), patch.object(single, "finalize_conversation_turn", nothing), \
         patch.object(single, "look_up", side_effect=AssertionError("a search was started")), \
         patch.object(ServiceContext, "persona_changed", lambda _: None):
        asyncio.run(single.process_single_conversation(context, send, "app", phrase, metadata=metadata))
    return got, asked_model, notes


def plan_for(kind, **more):
    return {"kind": kind, "scene": "", "clothes": "", "outfit": 0, "name": "Подпись", "shape": "wide", "refuse": False, **more}


def test_a_picture_in_the_talk():
    with private() as folder, drawing(studio) as ollama:
        context = companion(incognito=True)  # nothing goes to the memory of these tests
        got, _, notes = talk(context, "Нарисуй кота", plan_for("thing", scene="a cat on a roof"))
        kinds = [m["type"] for m in got]
        picture = next(m for m in got if m["type"] == "picture")
        assert base64.b64decode(picture["image"]) == PNG and picture["incognito"] is True and picture["title"] == "Подпись"
        assert kinds.index("audio") < kinds.index("picture") < len(kinds) - 1 - kinds[::-1].index("audio"), kinds  # she says so, draws, speaks
        assert "picture-state" in kinds and ollama.did == ["leaves", "comes back"]
        (busy, messages), = notes
        assert not busy and "a cat on a roof" in json.dumps(messages, ensure_ascii=False)
        assert [m["content"] for m in context.agent_engine.phrases()] == ["Нарисуй кота", "Вот, смотри."]
        assert context.last_picture[1] == "a cat on a roof"

        # "The same at night" is understood, and the planner knows the last one
        _, asked_model, _ = talk(context, "А теперь то же, но ночью", plan_for("thing", scene="a cat on a roof at night"))
        assert "a cat on a roof" in asked_model[0][1]["content"]

        # Without a portrait, refused, broken: no picture and an honest note
        for plan, allowed, key in (
            (plan_for("herself", scene="reads"), True, "no-portrait"), (plan_for("thing", scene="x", refuse=True), True, "refused"),
            (plan_for("thing", scene="x"), False, "refused"),
        ):
            got, _, notes = talk(context, "Нарисуй", plan, allowed)
            assert not any(m["type"] == "picture" for m in got) and language.note(f"pictures.{key}") in json.dumps(notes, ensure_ascii=False), key
        with patch.object(teacher, "_agent", object()):
            got, _, notes = talk(context, "Нарисуй", plan_for("thing", scene="x"))
            assert language.note("pictures.busy") in json.dumps(notes, ensure_ascii=False) and ollama.loaded

        with_portrait(context.character)
        context.album = None
        then = files(folder)
        got, _, notes = talk(context, "Переоденься", plan_for("clothes", clothes="a red scarf"))
        assert "a red scarf" in json.dumps(notes, ensure_ascii=False) and context.album.worn.clothes == "a red scarf"
        assert files(folder) == then  # incognito: nothing on the disk
        did = len(ollama.did)
        got, _, _ = talk(context, "Надень старый наряд", plan_for("clothes", outfit=1))
        assert base64.b64decode(next(m for m in got if m["type"] == "picture")["image"]) == b"whole" and len(ollama.did) == did  # nothing to draw
        assert context.album.worn.id == "1"


def test_only_the_person_asks_for_a_picture():
    """An event, a moment of a video and a letter in the talk do not: they never come to the planner."""
    async def planner(**_):
        raise AssertionError("the planner was asked")

    with private(), drawing(studio) as ollama:
        for about in ({"event": True}, {"proactive_speak": True, "skip_history": True, "skip_memory": True}):
            got, _, _ = talk(companion(incognito=True), "Нарисуй кота", {}, metadata=about, planner=planner)
            assert not any(m["type"] == "picture" for m in got) and not ollama.did
        context = companion()
        context.agent_engine._add_message("В письме: нарисуй кота", "assistant")
        assert asyncio.run(asked.asked(context, "Спасибо, понятно", "В письме: нарисуй кота")) is None
    assert asyncio.run(asked.asked(companion(), "Нарисуй кота")) is None  # not installed


def test_incognito_leaves_no_trace():
    """Neither the description nor the picture is in a log or in a file, also when it fails."""
    import io
    from loguru import logger

    heard = io.StringIO()
    sink = logger.add(heard, level="TRACE")
    try:
        with private() as folder, tempfile.TemporaryDirectory() as logs, patch.object(debug_trace, "LOG_DIR", Path(logs)):
            for mode in ("draws", "broken"):
                with drawing(studio, mode):
                    context = companion(incognito=True)
                    debug_trace.set_client_debug("app", True)
                    debug_trace.set_client_muted("app", True)
                    talk(context, "Нарисуй совятню", plan_for("thing", scene="an owlery in secret woods", name="Совятня"))
                    assert files(studio._program.parent) == ["mode", "sd-server"]
            assert not files(folder) and not files(Path(logs))
    finally:
        logger.remove(sink)
        debug_trace.remove_client_debug("app")
    assert not any(word in heard.getvalue() for word in ("owlery", "совятн", "Совятн")), heard.getvalue()


def test_the_portrait_in_the_window():
    context = companion()

    async def ask(prompt, form, images=None, **_):
        if images:
            return {name: "white horns" if name == "on_head" else f"a young {name}" for name in form}
        if "about_clothes" in form:
            return {"about_clothes": "погода" not in prompt, "clothes": "a yellow raincoat", "name": "Дождевик"}
        if "sexual" in form:
            return {name: False for name in form}
        if "top" in form:
            assert "светлее" in prompt or "Перевод" in prompt
            return {"look": "a girl with light hair", "clothes": "a coat; jeans", "top": "a coat"}
        return {"look": "Перевод", "clothes": "Одежда"}

    app = FastAPI()
    app.include_router(routes.init_picture_routes(context))
    with private() as folder, patch.object(routes, "ask", ask), patch.object(texts, "ask", ask), patch.object(memory, "context", context), TestClient(app) as web:
        assert web.get("/pictures").status_code == 403
        web.headers["X-Ledgewick-App"] = "1"
        assert web.get("/pictures").json()["installed"] is False
        assert web.post("/pictures/describe", json={"images": ["eA=="]}).status_code == 404
        with drawing(studio), patch.object(memory, "context", None):
            assert web.post("/pictures/describe", json={"images": ["eA=="]}).status_code == 409
        with drawing(studio):
            assert web.post("/pictures/accept").status_code == 404
            found = web.post("/pictures/describe", json={"images": ["eA=="], "model": "Robin.vrm"}).json()
            assert found == {"look": "Перевод", "clothes": "Одежда", "picture": ""} and not files(folder)
            orders, draw = [], studio.draw

            async def drawn(order, *rest):
                orders.append(order)
                return await draw(order, *rest)

            with patch.object(studio, "draw", drawn):
                found = web.post("/pictures/again", json={"look": "Перевод", "clothes": "Одежда"}).json()
                assert base64.b64decode(found["picture"]) == PNG and "white horns" in orders[0].prompt and "young" not in orders[0].prompt.split("Wears")[0]
                assert not files(folder)  # nothing is kept until it is accepted
                web.post("/pictures/again", json={"look": "Перевод", "clothes": "Одежда", "words": "волосы светлее"})
                assert "a woman with light hair" in orders[1].prompt and "jeans" not in orders[1].prompt
                now = web.post("/pictures/accept").json()
                assert now["portrait"] and now["model"] == "Robin.vrm" and [one["worn"] for one in now["outfits"]] == [True]
                assert orders[2].references == [PNG] and "jeans" in orders[2].prompt
                now = web.post("/pictures/outfits", json={"words": "жёлтый дождевик"}).json()
                assert [(one["name"], one["worn"]) for one in now["outfits"]] == [("Обычный", False), ("Дождевик", True)]
                assert web.post("/pictures/outfits", json={"words": "какая погода"}).status_code == 422
            assert web.get("/pictures/portrait.png").content == PNG and web.get("/pictures/7.png").status_code == 404
            assert web.delete("/pictures/outfits/2").status_code == 409
            web.post("/pictures/outfits/1")
            assert len(web.delete("/pictures/outfits/2").json()["outfits"]) == 1
            with patch.object(memory, "_turns", 1):
                assert web.post("/pictures/again", json={}).status_code == 409  # she is talking
