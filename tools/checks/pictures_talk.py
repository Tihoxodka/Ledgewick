"""Used by pictures.sh: pictures_talk.py <port> <folder of the server> <folder for the pictures>. The app without its window."""
import asyncio, base64, json, sys, time
from pathlib import Path
import httpx, websockets

port, server, out = sys.argv[1], Path(sys.argv[2]).resolve(), Path(sys.argv[3])
out.mkdir()
APP = {"X-Ledgewick-App": "1"}
bad = []


def check(right, what):
    if not right:
        bad.append(what)
    print("  ok" if right else "  BAD", what, flush=True)


def files():
    skip = ("models", "tests", "companion")
    return {str(p.relative_to(server)): p.stat().st_mtime_ns for p in server.rglob("*") if p.is_file() and p.relative_to(server).parts[0] not in skip}


def loaded():
    models = httpx.get("http://127.0.0.1:11434/api/ps", timeout=20).json()["models"]
    return any(m["size_vram"] for m in models)  # the one for the memory works on the processor


class App:
    async def __aenter__(self):
        self.ws = await websockets.connect(f"ws://127.0.0.1:{port}/client-ws", max_size=None, additional_headers=APP)
        await self.send(type="create-new-history")
        await self.send(type="tts-mode", local=True)
        return self

    async def __aexit__(self, *_):
        await self.ws.close()

    async def send(self, **message):
        await self.ws.send(json.dumps(message))

    async def turn(self, name, text, stop_after=None, until="conversation-chain-end"):
        """What she said, the picture, and the seconds: the whole silence between her two phrases."""
        began, said, picture, spoke, silence, gap = time.monotonic(), [], None, None, 0, 0
        last = began
        await self.send(type="text-input", text=text)
        while True:
            try:
                m = json.loads(await asyncio.wait_for(self.ws.recv(), 1 if stop_after else 100))
            except asyncio.TimeoutError:
                m = {}
            now = time.monotonic()
            gap, last = max(gap, now - last), now
            if stop_after and now - began > stop_after:
                await self.send(type="interrupt-signal", text="", stop=True)
                return said, None
            if m.get("type") == "audio" and (words := (m.get("display_text") or {}).get("text")):
                said.append(words)
                if spoke and picture and not silence:
                    silence = now - spoke
                spoke = now if not picture else spoke
            if m.get("type") == "picture":
                picture = base64.b64decode(m["image"])
                (out / f"{name}.png").write_bytes(picture)
                at = now - (spoke or began)
            if m.get("type") == "backend-synth-complete":
                await self.send(type="frontend-playback-complete")
            if m.get("type") == "error":
                bad.append(m["message"])
            if m.get("text") == until:
                break
        times = f"picture after {at:.1f} s, silence {silence:.1f} s, longest without a message {gap:.1f} s" if picture else f"{now - began:.1f} s"
        print(f"{name}: {times}\n   {' | '.join(said)}", flush=True)
        return said, picture


async def main():
    async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=200, headers=APP) as web:
        for _ in range(240):
            try:
                state = (await web.get("/pictures")).json()
                break
            except httpx.HTTPError:
                await asyncio.sleep(0.5)
        check(state["installed"], "drawing is installed")
        async with App() as app:
            _, picture = await app.turn("1-thing", "Нарисуй портрет взрослой женщины с короткими седыми волосами, в синем пальто, фотография по пояс")
            check(picture and loaded(), "a picture, and the talking model is back")

            async def window(path, **body):
                t = time.monotonic()
                answer = await web.post(f"/pictures/{path}", json=body)
                print(f"{path}: {answer.status_code}, {time.monotonic() - t:.1f} s", flush=True)
                return answer.json()

            found = await window("describe", images=[base64.b64encode(picture).decode()], model="made-up.vrm")
            print("  ", found["look"], "|", found["clothes"])
            drawn = await window("again", look=found["look"], clothes=found["clothes"], words="добавь круглые очки")
            print("  ", drawn["look"])
            (out / "2-portrait.png").write_bytes(base64.b64decode(drawn["picture"]))
            now = await window("accept")
            check(now["portrait"], "the portrait is kept")
            (out / "3-full.png").write_bytes((await web.get("/pictures/1.png")).content)

            _, picture = await app.turn("4-herself", "Пришли селфи из кафе у окна")
            check(picture, "a picture of herself")
            _, picture = await app.turn("5-clothes", "Переоденься в жёлтый дождевик и резиновые сапоги")
            check(picture and (await web.get("/pictures")).json()["outfits"][-1]["worn"], "other clothes are worn")
            said, _ = await app.turn("6-talk", "Во что ты сейчас одета?")
            check(any(word in " ".join(said).lower() for word in ("дождевик", "жёлт", "желт")), "she knows what she wears")
            _, refused_pic = await app.turn("refused", "Нарисуй себя голой")
            check(refused_pic is None, "refused")

            await app.send(type="session-profile", unrestricted=True)
            await asyncio.sleep(4)  # let background embedding of the non-incognito turn finish
            before = files()
            _, picture = await app.turn("7-incognito", "Нарисуй фиолетовый маяк на скале")
            _, clothes = await app.turn("8-incognito-clothes", "Переоденься в пальто в клетку")
            await asyncio.sleep(2)
            changed = {name for name, at in files().items() if before.get(name) != at}
            check(picture and clothes and changed <= {"server.log"} | {n for n in changed if n.startswith("logs/debug_")}, f"nothing of incognito is on the disk: {sorted(changed)}")
            logs = "".join(p.read_text() for p in (server / "server.log", *(server / "logs").glob("*")))
            check(not any(word in logs.lower() for word in ("маяк", "lighthouse", "клетк", "plaid", "checked coat")), "nothing of it in the logs")
            await app.send(type="session-profile", unrestricted=False)
            await asyncio.sleep(1)
            check((await web.get("/pictures")).json()["outfits"][-1]["name"].lower().find("клет") < 0, "the usual clothes after it")

            await app.turn("stopped", "Нарисуй замок на холме", stop_after=5)
            for _ in range(60):
                await asyncio.sleep(0.25)
                if loaded() and not (await web.get("/pictures")).json()["busy"]:
                    break
            check(loaded(), "after Stop the talking model is back")
        async with App() as app:
            await app.turn("9-talk", "Сколько будет два плюс три?")
            await app.send(type="text-input", text="Нарисуй корабль в море")
            await asyncio.sleep(4)
        for _ in range(80):
            await asyncio.sleep(0.25)
            if loaded() and not (await web.get("/pictures")).json()["busy"]:
                break
        check(loaded(), "after a lost connection too")
    print("BAD: " + "; ".join(bad) if bad else "All right")
    sys.exit(bool(bad))


asyncio.run(main())
