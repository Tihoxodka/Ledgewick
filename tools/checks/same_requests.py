"""Writes down everything the server sends to the model, and everything it says, during a fixed talk.

Run by same-requests.sh in a copy of the server folder: same_requests.py <character> <result file>
The model, the ears and the weather are imitated, so the talk is the same every time and needs neither Ollama nor the
video card. If two versions of the server write the same, the character, the rules and the memory reach the model word for
word. The same file talks with both versions.
What the talk does not reach is called directly by same_functions.py. Not covered: recognition itself, the voice, what the
Mac does.
"""

from array import array
import asyncio
import base64
from datetime import date, timedelta
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import threading

HERE = Path.cwd()
sys.path.insert(0, str(HERE))

# --- What is heard: the first sample of a sound is the number of the line ---

HEARD = [
    "",
    "Привет! Который час?",
    "И тут повар роняет торт прямо на жениха, а потом говорит, что так и было задумано с самого начала.",
    "Гости смеются, невеста вытирает крем, а фотограф снимает всё подряд и просит повторить на бис.",
    "Сейчас будет угловой, вратарь выходит далеко вперёд и ошибается, мяч летит в пустые ворота!",
    "Хочу сказать, что я устал",  # the lesson: heard by the usual recognizer
    "яг хар тво хунд",
    "как это холодильник",
    "яг эр трёт",
]
# number -> what the two Swedish recognizers heard
SWEDISH = {
    5: ("Tjocka skalla", "hotjet skasat"),
    6: ("Jag har två hund.", "jag har två hund"),
    7: ("Jag behöver en ny stol", "jag behöver en ny kaketa chaladilnik"),
    8: ("Jag är trött.", "jag är trött"),
}
WEATHER = {
    "current": {"temperature_2m": 3.4, "apparent_temperature": -1.2, "weather_code": 61, "wind_speed_10m": 6.7},
    "daily": {
        "time": [(date.today() + timedelta(days=n)).isoformat() for n in range(7)],
        "weather_code": [61, 71, 0, 3, 95, 45, 123],
        "temperature_2m_min": [-2, -4, -6, 0, 1, 2, 3],
        "temperature_2m_max": [4, 1, 0, 5, 7, 8, 9],
        "precipitation_probability_max": [80, 60, None, 5, 40, 10, 0],
    },
}


def serve(character: str) -> None:
    import random

    import run_server
    from companion import ask_claude, gpu_clocks, long_term_memory, service_context, watch_together
    from companion.teacher import lesson

    number = lambda audio: round(float(audio[0]) * 32768) if len(audio) else 0

    class Ears:
        async def async_transcribe_np(self, audio) -> str:
            return HEARD[number(audio)]

    class SwedishEars:
        load = unload = lambda self: None

        async def hear(self, audio) -> tuple[str, str]:
            return SWEDISH.get(number(audio), ("", ""))

    class Weather:
        async def get(self, url: str, params: dict):
            known = params.get("name") not in ("Нигдеград", "Nowhere")
            towns = [{"feature_code": "PPL", "latitude": 57.7, "longitude": 11.9}] if known else []
            data = {"results": towns} if "geocoding" in url else WEATHER
            return type("Answer", (), {"json": lambda self: data, "raise_for_status": lambda self: None})()

    random.seed(1)
    gpu_clocks._no_permission = True  # the clocks belong to the real server
    service_context.SpeechRecognizer = lambda **_: Ears()
    lesson.Ears = SwedishEars
    ask_claude._weather_http = lambda: Weather()
    long_term_memory.IDLE_BEFORE_EXTRACT = 4
    long_term_memory.IDLE_BEFORE_REVIEW = 5
    long_term_memory.RAISE_INTERVAL = timedelta(0)
    # When exactly a new phrase becomes searchable is a matter of chance, so only after the talk
    embed_new = long_term_memory.LongTermMemory._embed_new

    async def embed_when_quiet(self) -> None:
        if self._quiet() > 3:
            await embed_new(self)

    long_term_memory.LongTermMemory._embed_new = embed_when_quiet
    watch_together.WatchSession.ready_to_evaluate = lambda self, now=None: self.unseen_chars > 0
    run_server.run("WARNING", character)


# --- The model ---

REPLY = "[joy] Хорошо. Так и сделаем в 15:00."
# What the talk needs from the inner steps: a part of the user's phrase -> the answer
NEEDS = {
    "который час": {"need": "time", "question": ""},
    "отпуска": {"need": "fact", "question": "Сколько дней отпуска положено по закону?"},
    "что надеть": {"need": "weather", "question": ""},
    "погода в осло": {"need": "weather", "question": "Осло|Oslo|NO"},
    "погода в нигдеграде": {"need": "weather", "question": "Нигдеград|Nowhere|NO"},
    "про этих музыкантов": {"need": "fresh", "question": "Что известно об этих музыкантах?"},
    "мой телефон": {"need": "fact", "question": "Чей это телефон +46 70 123 45 67?"},
    "курс кроны": {"need": "fresh", "question": "Какой сейчас курс кроны?"},
    "финанцамт": {"need": "fresh", "question": "Что такое Finanzamt?"},
    "кто сейчас играет": {"need": "fresh", "question": "Кто играет в матче Арсенал и Челси?"},
}
STEPS = {
    "в напоминаниях": {"action": "reminders_list", "args": {}},
    "о чём это письмо": {"action": "mail_current", "args": {}},
    "добавь в список": {"action": "reminders_add", "args": {"titles": ["Молоко", "Хлеб"]}},
    "в календаре": {"action": "calendar_list", "args": {}},
    "прочитай вслух": {"action": "safari_page", "args": {}},
    "черновик": {"action": "mail_draft", "args": {"subject": "Re: Room", "content": "Hi Karin,\n\nYes.\n\nBest regards,"}},
    "нажми кнопку": {"action": "ui_click", "args": {"label": "OK"}},
    "сообщения": {"action": "messages_search", "args": {"days": 30}},
    "разбери файл": {"action": "cloud_analyze", "args": {"paths": ["~/a.pdf"], "question": "?"}},
}
requests: list[str] = []
last_phrase = ""
steps_done: dict[str, int] = {}


def sample(schema: dict):
    """The shortest answer that fits the format."""
    if "enum" in schema:
        return schema["enum"][0]
    kind = schema.get("type")
    if kind == "object":
        return {name: sample(s) for name, s in schema.get("properties", {}).items()}
    if kind == "array":
        return []
    return {"string": "", "integer": 0, "number": 0, "boolean": False}.get(kind)


def embedding(text: str) -> list[float]:
    seed = sum(text.encode())
    return [((seed * (i + 7)) % 97) / 97 - 0.5 for i in range(512)]


def inner_answer(body: dict) -> dict:
    fields = body["format"].get("properties", {})
    phrase = last_phrase.lower()
    asked = body["messages"][-1]["content"]
    if "need" in fields:
        return next((a for part, a in NEEDS.items() if part in phrase), sample(body["format"]))
    if "action" in fields:
        steps = steps_done.setdefault(phrase, 0)
        steps_done[phrase] += 1
        step = next((a for part, a in STEPS.items() if part in phrase), None)
        return step if step and not steps else {"action": "done" if step else "none", "args": {}, "reason": ""}
    if "react" in fields:
        n = steps_done["react"] = steps_done.get("react", 0) + 1
        hooks = ["повар уронил торт на жениха", "вратарь привёз гол в пустые ворота", "собака украла микрофон"]
        return {"react": True, "hook": hooks[n % 3], "tone": ("laugh", "sarcasm", "surprise", "warm")[n % 4]}
    if "found" in fields:  # what to forget
        found = re.findall(r"^(\d+)\. (?=.*кофе)", asked, re.M) if "кофе" in phrase else []
        return {"topic": "кофе" if "кофе" in phrase else "чай",
                "found": [{"id": int(n), "quote": "кофе", "same": True} for n in found]}
    if "unfinished" in fields:
        return {"text": "Он рассказывал про ремонт кухни.", "unfinished": "Собирался выбрать плитку."}
    if "guesses" in fields:
        guess = {"why": "Одно к одному.", "text": "Он готовит кухню к приезду гостей.", "offer": "Составим меню?"}
        return {"guesses": [guess | {"sources": [1, 2]}]}
    if "slag" in fields:
        word = "холодильник" in asked
        return {"slag": "ord" if word else "mening", "svenska": "ett kylskåp" if word else "Jag är väldigt trött idag"}
    if "rattad" in fields:
        return {"rattad": "Jag har två hundar." if "hund" in asked else asked}
    return sample(body["format"])


def plain(body: dict) -> str:
    text = json.dumps(body, ensure_ascii=False, indent=1, sort_keys=True).replace("\\n", "\n")
    text = re.sub(r"data:image[^\"]*", "<image>", text)
    text = re.sub(r"\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b", "<id>", text)
    text = re.sub(r"\[-\d+с\]", "[-<ago>с]", text)
    return re.sub(r"\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b", "<time>", text)


class Model(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/api/embed":
            return self.answer({"embeddings": [embedding(body["input"])]})
        # Reading the prompt ahead repeats the usual request, and when it happens is a matter of chance
        if body.get("options", {}).get("num_predict") != 1:
            requests.append(f"{self.path}\n{plain(body)}")
        if self.path == "/api/chat":
            content = json.dumps(inner_answer(body), ensure_ascii=False) if "format" in body else REPLY
            return self.answer({"message": {"role": "assistant", "content": content}})
        head = {"id": "1", "object": "chat.completion.chunk", "created": 0, "model": body["model"]}
        pieces = [{"choices": [{"index": 0, "delta": {"content": REPLY}, "finish_reason": None}]},
                  {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}]
        events = [f"data: {json.dumps(head | piece)}\n\n" for piece in pieces]
        self.answer("".join([*events, "data: [DONE]\n\n"]), "text/event-stream")

    def answer(self, data, kind: str = "application/json") -> None:
        raw = (data if isinstance(data, str) else json.dumps(data)).encode()
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *_):
        pass


# --- The talk ---


def day(n: int) -> str:
    return (date.today() + timedelta(days=n)).isoformat()


LETTER = {"subject": "Room booking", "sender": "Karin Berg <k.berg@firma.example>", "date": "2026-12-20",
          "content": "Hi! Can you come on Friday to see the room? Code ABC-12345. https://firma.example/r/77 Karin", "lang": "en"}
STORY = "Жил-был смотритель маяка. Каждый вечер он поднимался наверх и зажигал лампу.\n\n" * 70
TOOLS = {
    "reminders_list": {"data": {"count": 1, "reminders": [
        {"id": "1", "title": "Позвонить в банк", "list": "Дела", "completed": False, "due": f"{day(1)}T09:30:00Z"}]}},
    "reminders_add": {"data": {"added": ["Молоко", "Хлеб"], "list": "Дела"}},
    "mail_current": {"data": {"messages": [LETTER]}},
    "mail_draft": {"data": {"subject": "Re: Room", "opened": True}},
    "calendar_list": {"data": {
        "from": f"{day(0)}T00:00:00Z", "to": f"{day(6)}T00:00:00Z", "total": 5, "calendars": ["Дом", "Работа"],
        "events": [
            {"title": "Фика", "start": f"{day(1)}T13:00:00Z", "end": f"{day(1)}T14:00:00Z", "calendar": "Дом", "location": "кафе"},
            {"title": "", "start": f"{day(2)}T00:00:00Z", "end": f"{day(3)}T00:00:00Z", "allDay": True, "notes": "взять паспорт"},
            {"title": "Отпуск", "start": f"{day(3)}T08:00:00Z", "end": f"{day(6)}T08:00:00Z"},
        ]}},
    "safari_page": {"data": {"title": "Маяк", "url": "https://skazki.example/mayak", "text": STORY}},
    "ui_click": {"ok": False, "cancelled": True, "error": "Отменено"},
    "messages_search": {"ok": False, "permission": "full_disk_access", "error": "Нет доступа"},
}
SCREEN = [{"app": "Safari", "title": "Рецепты", "text": "Сырники. 500 г творога, 2 яйца, 3 ложки муки."},
          {"app": "Telegram", "title": "", "text": "Гоша: ты где?"}]
MAIL = [{"app": "Mail", "title": "Room booking", "text": ""}]
PICTURE = {"source": "screen", "data": "data:image/jpeg;base64,/9j/4AAQ", "mime_type": "image/jpeg"}


def phrase(text: str, **more) -> dict:
    return {"type": "text-input", "text": text, **more}


def sound(number: int) -> str:
    return base64.b64encode(number.to_bytes(2, "little") * 1000).decode()


def spoken(number: int) -> list[dict]:
    return [{"type": "mic-audio-data", "pcm16": sound(number)}, {"type": "mic-audio-end"}]


def event(name: str, **more) -> dict:
    return {"type": "event", "event": name, **more}


def search(status: str, provider: str = "claude") -> dict:
    return {"type": "claude-status", "status": status, "provider": provider}


def video(number: int, title: str = "Свадьба века", app: str = "Safari") -> dict:
    return {"type": "watch-chunk", "pcm16": sound(number), "image": PICTURE["data"], "app": app, "title": title}


def tease(turn: int) -> dict:
    kind = ("switch", "long", "hop")[turn % 3]
    return event("tease", kind=kind, apps=["Figma", "Mail", "Safari"][: 3 if kind == "hop" else 1], turn=turn)


# What the user says and what the app tells, in this order
TALK = [
    event("first-start", facts=0),
    event("first-start", facts=3),
    phrase("Привет! Назови столицу Японии."),
    phrase("Который час"),
    *spoken(1),
    phrase("Сколько дней отпуска положено по закону?"),
    phrase("Что ты видишь на экране?", screen=SCREEN, images=[PICTURE]),
    phrase("А телега открыта?", screen=SCREEN),
    phrase("Что надеть сегодня на улицу?"),
    phrase("Какая погода в Осло?"),
    phrase("Погугли, какая погода в Нигдеграде"),
    phrase("Найди в интернете про этих музыкантов"),
    phrase("Узнай, чей это мой телефон?"),
    phrase("Ну как, нашла информацию?"),
    phrase("Что у меня в напоминаниях?"),
    phrase("О чём это письмо?", screen=MAIL),
    phrase("Проверь этот финанцамт в интернете", screen=MAIL),
    phrase("Напиши черновик: приду в пятницу", screen=MAIL),
    phrase("Добавь в список молоко и хлеб"),
    phrase("Что у меня в календаре на неделе?"),
    phrase("А в пятницу во сколько?"),
    phrase("Какие у меня календари и что в календаре?"),
    phrase("Прочитай вслух эту страницу", screen=SCREEN[:1]),
    phrase("Дальше"),
    phrase("Нажми кнопку сохранить в приложении"),
    phrase("Посмотри мои сообщения за неделю"),
    phrase("Разбери файл договор.pdf"),
    *(tease(turn) for turn in range(8)),
    *({"type": "ai-speak-signal"} for _ in range(5)),
    phrase("Помнишь, что я говорил про чай?"),
    phrase("О чём мы говорили вчера?"),
    phrase("Что я делал 3 дня назад?"),
    phrase("Забудь, что я люблю чай"),
    phrase("Забудь про кофе"),
    phrase("Завтра еду к зубному"),
    phrase("Забудь это"),
    search("off"),
    phrase("Спроси у Клода, какой сейчас курс кроны?"),
    phrase("Какая погода в Нигдеграде?"),
    search("saving"),
    phrase("Какой сейчас курс кроны?"),
    search("on", "gemini"),
    phrase("Спроси у Джемини, какой сейчас курс кроны?"),
    phrase("Погугли про этих музыкантов"),
    phrase("Погугли, какая погода в Осло"),
    search("on"),
    phrase("Давай посмотрим ютуб вместе"),
    {"type": "watch-mode", "enabled": True},
    video(2),
    video(3),
    phrase("Ха-ха, видела?", images=[PICTURE]),
    video(4, title="Арсенал — Челси прямой эфир", app="Google Chrome"),
    video(4, title="Арсенал — Челси прямой эфир", app="Google Chrome"),
    phrase("А кто сейчас играет, узнай?"),
    phrase("Хватит смотреть видео"),
    {"type": "watch-mode", "enabled": False},
    phrase("Я на следующей неделе лечу в Осло, а брата зовут Гоша."),
    {"type": "session-profile", "unrestricted": True},
    phrase("Привет. Посоветуй фильм на вечер."),
    phrase("Сколько дней отпуска положено по закону?"),
    phrase("Погугли, чей это мой телефон?"),
    phrase("Прочти, что там в напоминаниях?"),
    phrase("Забудь это"),
    phrase("Забудь про чай"),
    {"type": "ai-speak-signal"},
    {"type": "session-profile", "unrestricted": False},
    phrase("Ещё тут?"),
    {"type": "mode", "mode": "teacher"},
    event("lesson-started"),
    phrase("Hej! Jag har två hund."),
    *spoken(5),
    *spoken(6),
    *spoken(7),
    *spoken(8),
    phrase("Как сказать ложка?"),
    phrase("Закончим урок"),
    {"type": "mode", "mode": ""},
    phrase("Давай начнём урок шведского"),
    phrase("Компаньон, давай позанимаемся шведским, урок"),
    phrase("Спасибо, на сегодня хватит."),
]
WITH_A_REPLY = {"text-input", "mic-audio-end", "ai-speak-signal", "event"}

def told(m: dict) -> str | None:
    """What the person hears or sees of a message of the server."""
    match m["type"]:
        case "audio":
            faces = " ".join((m.get("actions") or {}).get("expressions", []))
            return f"says [{faces}] {m['display_text']['text']!r} aloud {m.get('tts_text')!r}"
        case "claude-ask" | "watch-brief-ask":
            return f"{m['type']}: {m.get('title', '')} {m['question']}"
        case "mac-tool-call":
            return f"tool {m['tool']} {json.dumps(m['args'], ensure_ascii=False)}"
        case "mode" | "watch-mode" | "user-input-transcription" | "error" | "claude-cancel" | "mac-action-done":
            return json.dumps(m, ensure_ascii=False, sort_keys=True)
    return None


async def talk(port: int) -> None:
    global last_phrase
    import websockets

    url = f"ws://127.0.0.1:{port}/client-ws"
    for _ in range(240):
        try:
            ws = await websockets.connect(url, max_size=None)
            break
        except OSError:
            await asyncio.sleep(0.25)
    else:
        raise SystemExit("The server did not start, see server.log")

    async with ws:
        heard: list[str] = []

        async def send(message: dict) -> None:
            await ws.send(json.dumps(message))

        async def until(done) -> str | bool:
            """Answers for the app until `done`. Returns the id of a question to Claude, if there was one."""
            asked = False
            while True:
                m = json.loads(await asyncio.wait_for(ws.recv(), 20))
                if line := told(m):
                    heard.append(re.sub(r"\b\d{1,2}:\d{2}\b", "<time>", line))
                if m["type"] == "mac-tool-call":
                    await send({"type": "mac-tool-result", "id": m["id"], "ok": True, **TOOLS[m["tool"]]})
                elif m["type"] == "claude-ask":
                    asked = m["id"]
                elif m["type"] == "watch-brief-ask":
                    await send({"type": "watch-brief-answer", "id": m["id"], "title": m["title"],
                                "text": "Полуфинал. Вратарь Рая в жёлтом."})
                elif m["type"] == "backend-synth-complete":
                    await send({"type": "frontend-playback-complete"})
                elif done(m):
                    return asked

        def write_down() -> None:
            requests.extend(f"--> {line}" for line in heard)
            heard.clear()

        ended = lambda m: m["type"] == "control" and m.get("text") == "conversation-chain-end"
        await until(lambda m: m["type"] == "set-model-and-conf")
        await send({"type": "create-new-history"})
        await until(lambda m: m["type"] == "new-history-created")
        await send({"type": "tts-mode", "local": True})
        await send(search("on"))
        await send({"type": "mac-tools-status", "enabled": True, "confirmMode": "smart", "reminderList": "Дела",
                    "writableDirs": ["~/Documents"], "permissions": {"reminders": "granted", "calendar": "granted"}})
        answers = iter(["По закону положено 25 дней отпуска в год.", "", "Есть 3 версии: 2024, 2025 и 2026."] * 20)
        for message in TALK:
            last_phrase = message.get("text", "")
            shown = {k: v for k, v in message.items() if k not in ("pcm16", "image")}
            requests.append(f"=== {json.dumps(shown, ensure_ascii=False)}")
            await send(message)
            if message["type"] == "watch-chunk":
                try:  # a reaction to the video, if it is worth one
                    async with asyncio.timeout(1.5):
                        await until(ended)
                except TimeoutError:
                    pass
            elif message["type"] not in WITH_A_REPLY:
                await asyncio.sleep(0.3)
                continue
            elif asked := await until(ended):
                text = next(answers)
                await send({"type": "claude-answer", "id": asked, "text": text, "error": "" if text else "login"})
                await until(ended)
            write_down()
        last_phrase = ""
        await asyncio.sleep(9)  # the work of the memory
        await send({"type": "ai-speak-signal"})  # with the new diary and the new guess in the prompt
        await until(ended)
        write_down()


def fill_memory(conf_uid: str) -> None:
    """Made-up facts and talks: they have to be in the prompt too."""
    from companion.chat_history_manager import open_db

    def at(n: int, clock: str = "10:00:00") -> str:
        return f"{day(n)}T{clock}"

    with open_db(conf_uid) as db:
        db.executemany(
            "INSERT INTO facts (at, text, kind, until) VALUES (?, ?, ?, ?)",
            [(at(-20), "Любит зелёный чай.", "about", None), (at(-19), "Работает дизайнером.", "about", None),
             (at(-18), "Собирается к стоматологу.", "plan", "2099-01-15"), (at(-17), "Купил синий чайник.", "small", None),
             (at(-3), "Сдаёт отчёт.", "plan", day(-1)), (at(-4), "Хочет выбрать плитку.", "plan", None),
             (at(-5), "Идёт на концерт.", "plan", day(1)), (at(-9), "Ходил на выставку.", "plan", day(-4)),
             (at(-8), "Пьёт кофе без сахара.", None, None)],
        )
        db.executemany(
            "INSERT INTO messages (chat, at, role, content, name) VALUES ('old', ?, ?, ?, ?)",
            [(at(-1, "18:00:00"), "human", "Я начал ремонт кухни, сниму старый кафель.", "друг"),
             (at(-1, "18:00:20"), "ai", "[smirk] Смело. Начни с угла.", "она"),
             (at(-1, "18:01:00"), "event", "(Собеседник взял тебя за руку. Отреагируй одной короткой фразой.)", None),
             (at(-1, "18:02:00"), "human", "Ещё купил кофе в зёрнах.", "друг"),
             (at(-1, "18:02:20"), "ai", "[joy] Хороший выбор.", "она")],
        )
        db.execute("INSERT INTO diary (chat, at, first_id, last_id, text) VALUES ('older', ?, 900, 901, ?)",
                   (at(-3), "Обсуждали отчёт и новые кроссовки. Осталось: дописать выводы."))
        db.execute("INSERT INTO guesses (at, text, offer, sources) VALUES (?, ?, ?, ?)",
                   (at(-2), "Он готовится к марафону.", "Составить план пробежек?", '["facts:1", "diary:1"]'))
        for table, column in (("facts", "text"), ("messages", "content"), ("diary", "text")):
            for row in db.execute(f"SELECT id, {column} AS text FROM {table}").fetchall():
                vector = array("f", embedding(row["text"])).tobytes()
                db.execute(f"UPDATE {table} SET embedding = ? WHERE id = ?", (vector, row["id"]))


def character_id(character: str) -> str:
    import yaml

    return yaml.safe_load(Path("../packs/characters", character, "character.yaml").read_text("utf8"))["id"]


def main(character: str, result: str) -> None:
    with socket.socket() as s:  # any free port, so that several checks may run at once
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    model = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    ours = {"base_url": f"http://127.0.0.1:{model.server_port}/v1", "unload_at_exit": False}
    Path("conf.yaml").write_text(json.dumps({
        "system_config": {"host": "127.0.0.1", "port": port},
        "llm_config": ours,
    }))
    fill_memory(character_id(character))
    # Nothing of the real server's addresses and no video card
    env = {k: v for k, v in os.environ.items() if not k.startswith("LEDGEWICK_")}
    env |= {"CUDA_VISIBLE_DEVICES": "", "LEDGEWICK_TZ": "Europe/Berlin"}
    profile = Path("private/profile.yaml")
    if not profile.exists():
        profile.parent.mkdir(exist_ok=True)
        profile.write_text("time_zone: Europe/Berlin\n")
    # At the same time: it has a memory of its own and touches nothing of the talk
    functions = subprocess.Popen([sys.executable, str(Path(__file__).with_name("same_functions.py")), character,
                                  "../../before/server/tests/test_companion.py"],
                                 env=env, text=True, stdout=open("functions.out", "w"), stderr=open("functions.err", "w"))
    with open("server.log", "w") as log:
        server = subprocess.Popen([sys.executable, __file__, "--serve", character], env=env, stdout=log, stderr=log)
        try:
            asyncio.run(talk(port))
        finally:
            server.send_signal(signal.SIGTERM)
            server.wait(20)
    sent = sum(r.startswith("/") for r in requests)
    if sent < len(TALK) // 2:
        raise SystemExit(f"Only {sent} requests came to the model: this is not the talk")
    if functions.wait(60):
        raise SystemExit(Path("functions.err").read_text("utf8")[-3000:])
    answers = Path("functions.out").read_text("utf8")
    Path(result).write_text("\n\n".join(requests) + "\n" + answers, "utf8")
    print(f"{result}: {sent} requests to the model, {sum(r.startswith('-->') for r in requests)} lines for the person, "
          f"{len(answers.splitlines())} answers of functions")


if __name__ == "__main__":
    if sys.argv[1] == "--serve":
        serve(sys.argv[2])
    else:
        main(sys.argv[1], sys.argv[2])
