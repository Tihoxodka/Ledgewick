"""The "Swedish teacher" mode: its own ears, voice and talk instead of the usual ones.

Nothing said in a lesson goes to memory/<conf_uid>.db: practice phrases ("I am
a doctor, I have three children") must not become facts about him.
"""

import asyncio
import copy
import json
import os
import re
import sys
import threading
import time
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf
from loguru import logger
from scipy.signal import resample_poly

from .. import characters, language, user
from ..agent.agent import Agent
from ..language import fill
from ..long_term_memory import memory
from ..pictures.studio import studio
from ..tts.base import Voice
from . import swedish

MODELS = Path("models")
RUSSIAN = re.compile(r"[а-яё]", re.IGNORECASE)

GRAMMAR_PROMPT = """Du är lärare i svenska för en elev på nivå {level}. Eleven talar, så du ser bara det som taligenkänningen skrev. Kontrollera om meningen har ett tydligt grammatikfel: ordföljd, en eller ett, verbets form och tid, adjektivets form, plural, bestämd form, preposition, pronomen, att, eller ett ord som betyder fel sak.
Många meningar är helt rätt. Ändra inte stil, ordval, skiljetecken eller stor bokstav, och föreslå inte något som bara låter bättre. Korta svar och avbrutna meningar i tal är rätt. Är du osäker är meningen rätt.
rattad: meningen med så få ändringar som möjligt, eller samma mening om den är rätt."""
GRAMMAR_SCHEMA = {
    "type": "object",
    "properties": {"rattad": {"type": "string"}},
    "required": ["rattad"],
}

HELP_SCHEMA = {
    "type": "object",
    "properties": {
        "slag": {"type": "string", "enum": ["ord", "mening", "annat"]},
        "svenska": {"type": "string"},
    },
    "required": ["slag", "svenska"],
}


# "Why ett äpple and not en äpple?" has a mistake on purpose
ABOUT_LANGUAGE = re.compile(
    r"\b(säger (man|vi|ni)|heter|betyder|rätt att säga)\b", re.I
)


def switch(text: str, on: bool) -> bool | None:
    """Did he ask to start or to end the lesson? None: neither."""
    if not language.rules().LESSON:
        return None
    command = language.pattern("lesson.stop" if on else "lesson.start", her=characters.current().called())
    return not on if command.fullmatch(text) else None


def _her_character() -> str:
    """The usual character with a text of her own for the lesson."""
    her = characters.current()
    return language.prompt(
        "lesson",
        name=her.latin_name or her.name,
        native=language.note("name-in-swedish"),
        level=user.profile.swedish_level,
    ) + "\n"


def russian_share(text: str) -> float:
    """Swedish heard by the Russian recognizer is mostly not words at all."""
    words = re.findall(r"\w+", text)
    return sum(map(language.rules().is_word, words)) / len(words) if words else 0


def russian_piece(text: str) -> str:
    """Russian words inside a Swedish phrase: "Jag behöver en, как это, холодильник"."""
    pieces, run = [], []
    for word in [*re.findall(r"[\w-]+", text), ""]:
        if len(word) > 2 and language.rules().is_word(word):
            run.append(word)
            continue
        longest = max(map(len, run), default=0)
        if longest > 7 or (len(run) > 1 and longest > 4):
            pieces += run
        run = []
    return " ".join(pieces)


def with_russian(spelled: str, sounds: str, piece: str) -> str:
    """The Swedish around the Russian words: Whisper makes up Swedish for them."""
    a, b = swedish.words(spelled), swedish.words(sounds)
    head = len(os.path.commonprefix([a, b]))
    if head < 3:
        return f"{spelled} (på ryska: «{piece}»)"
    tail = len(os.path.commonprefix([a[head:][::-1], b[head:][::-1]]))
    return " ".join([*a[:head], f"(på ryska: «{piece}»)", *a[len(a) - tail :]])


def hint(kind: str, swedish_text: str) -> str:
    """A word is told, of a whole sentence only the beginning."""
    text = swedish_text.strip(" .!?")
    parts = text.split()
    if kind == "ord" and parts:
        # Compounds are often missing in the list too, so it is only a doubt
        sure = all(w in swedish.WORDS for w in swedish.words(text))
        start = "Det heter" if sure else "Jag tror att det heter"
        text = swedish.with_article(text[0].lower() + text[1:])
        return f"{start} {text}. Kan du säga hela meningen?"
    if kind == "mening" and len(parts) > 2:
        begin = f"Börja med: {' '.join(parts[:2])}."
        if len(parts) < 5:
            return f"{begin} Vilket ord saknar du?"
        key = max(parts[2:], key=len)
        return f"{begin} Du behöver också ordet {key}. Försök själv!"
    return ""


class Ears:
    """KB-Whisper for spelling and VoxRex for what was really said, both local."""

    def __init__(self):
        from transformers import Wav2Vec2ForCTC, Wav2Vec2Processor

        if sys.platform == "win32":  # where ctranslate2 looks for CUDA
            for name in ("cublas", "cudnn"):
                path = Path(sys.prefix, "Lib/site-packages/nvidia", name, "bin")
                if path.exists():
                    os.add_dll_directory(str(path))
                    os.environ["PATH"] = f"{path}{os.pathsep}{os.environ['PATH']}"
        self._processor = Wav2Vec2Processor.from_pretrained(MODELS / "voxrex")
        self._sounds = Wav2Vec2ForCTC.from_pretrained(MODELS / "voxrex").eval()
        self._whisper = None
        self.load()

    def load(self) -> None:
        from faster_whisper import WhisperModel

        if self._whisper:
            return self._whisper.model.load_model()
        try:
            self._whisper = WhisperModel(
                str(MODELS / "kb-whisper-medium"),
                device="cuda",
                compute_type="int8_float16",
            )
            self.spell(np.zeros(16000, dtype=np.float32))  # fails here without memory
        except (RuntimeError, ValueError) as e:
            self._use_processor(e)

    def _use_processor(self, reason: Exception) -> None:
        from faster_whisper import WhisperModel

        logger.warning(f"Swedish recognition goes to the processor: {reason}")
        self._whisper = WhisperModel(
            str(MODELS / "kb-whisper-small"), device="cpu", compute_type="int8"
        )

    def unload(self) -> None:
        """About 1 GB of the video card"""
        self._whisper.model.unload_model()

    def spell(self, audio: np.ndarray) -> str:
        segments, _ = self._whisper.transcribe(
            audio,
            language="sv",
            beam_size=1,
            temperature=0,
            condition_on_previous_text=False,
        )
        text = " ".join(s.text.strip() for s in segments)
        return re.sub(r'["”“:]', "", text)  # its guesses, they confuse the checks

    def sounds(self, audio: np.ndarray) -> str:
        import torch

        inputs = self._processor(audio, sampling_rate=16000, return_tensors="pt")
        usual = torch.get_num_threads()
        torch.set_num_threads(os.cpu_count() // 2)  # the Silero voice leaves one
        try:
            with torch.inference_mode():
                logits = self._sounds(inputs.input_values).logits
        finally:
            torch.set_num_threads(usual)
        return self._processor.batch_decode(logits.argmax(-1))[0]

    async def hear(self, audio: np.ndarray) -> tuple[str, str]:
        async def spelled():
            try:
                return await asyncio.to_thread(self.spell, audio)
            except RuntimeError as e:  # the video card has run out of memory
                await asyncio.to_thread(self._use_processor, e)
                return await asyncio.to_thread(self.spell, audio)

        return await asyncio.gather(spelled(), asyncio.to_thread(self.sounds, audio))


class TwoVoices(Voice):
    """Swedish with Piper, a translation in Cyrillic with her usual voice.

    Piper is loaded lazily on the first server-side synthesis so entering a
    lesson does not waste time/RAM when the Mac client uses local MLX TTS.
    """

    def __init__(self, russian: Voice):
        self._swedish = None
        self._russian = russian
        self._lock = threading.Lock()

    def _ensure_swedish(self):
        if self._swedish is None:
            import sherpa_onnx

            folder = MODELS / "vits-piper-sv_SE-alma-medium"
            vits = sherpa_onnx.OfflineTtsVitsModelConfig(
                model=str(folder / "sv_SE-alma-medium.onnx"),
                lexicon="",
                tokens=str(folder / "tokens.txt"),
                data_dir=str(folder / "espeak-ng-data"),
            )
            model = sherpa_onnx.OfflineTtsModelConfig(vits=vits, num_threads=4)
            self._swedish = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(model))
            logger.info("Loaded Swedish Piper TTS on demand.")
        return self._swedish

    def generate_audio(self, text: str, name: str = "temp") -> str | None:
        with self._lock:
            swedish_tts = self._ensure_swedish()
        rate, parts = swedish_tts.sample_rate, []
        # Runs of one alphabet, the punctuation stays with the run before it
        for piece in re.findall(
            r"[^а-яё]+|[а-яё](?:[^a-zåäö]*[а-яё])?[^\w]*", text, re.IGNORECASE
        ):
            if not re.search(r"\w", piece):
                continue
            if RUSSIAN.search(piece):
                path = self._russian.generate_audio(piece, f"{name}_ru")
                if path:
                    audio, russian_rate = sf.read(path, dtype="float32")
                    os.remove(path)
                    parts.append(resample_poly(audio, rate, russian_rate))
            else:
                with self._lock:
                    parts.append(np.array(swedish_tts.generate(piece).samples))
        if not parts:
            return None
        path = self.file_for(name)
        sf.write(path, np.concatenate(parts), rate)
        return path


class Teacher:
    """One user, so one lesson at a time. It survives a lost connection."""

    def __init__(self):
        self._ears: Ears | None = None
        self._voice: TwoVoices | None = None
        self._agent: Agent | None = None
        self._russian_ears = None
        self._starting = False

    @property
    def goes_on(self) -> bool:
        """Its ears are on the video card: nothing can be drawn now."""
        return self._starting or self._agent is not None

    async def start(self, context):
        """The context to use instead of the usual one while the lesson goes on."""
        await studio.over()
        self._starting = True
        try:
            return await self._start(context)
        finally:
            self._starting = False

    async def _start(self, context):
        if self._ears is None:
            self._voice = TwoVoices(context.tts_engine)
            self._ears = await asyncio.to_thread(Ears)
        elif self._agent is None:
            await asyncio.to_thread(self._ears.load)
        self._russian_ears = context.asr_engine
        if self._agent is None:
            usual = context.agent_engine
            llm = copy.copy(usual._llm)
            llm.temperature = 0.7  # at 1 it misspells a Swedish word now and then
            self._agent = Agent(
                llm=llm,
                system=context.construct_system_prompt(_her_character()),
                faster_first_response=False,  # a whole sentence is easier to read
            )
        lesson = copy.copy(context)
        lesson.teacher = self
        lesson.instead = None
        lesson.history_uid = ""  # nothing is stored, recalled or asked of Claude
        lesson.agent_engine = self._agent
        lesson.tts_engine = self._voice
        return lesson

    async def stop(self) -> None:
        if self._agent is None:
            return
        self._agent = None
        memory.cold = True  # read the usual talk again before he speaks
        await asyncio.to_thread(self._ears.unload)

    async def listen(self, audio: np.ndarray) -> tuple[str, dict]:
        """What he said and what she does about it, as metadata of the turn."""
        audio = audio.astype(np.float32)
        started = time.perf_counter()
        (spelled, sounds), russian = await asyncio.gather(
            self._ears.hear(audio), self._russian_ears.async_transcribe_np(audio)
        )
        logger.info(f"Heard in {time.perf_counter() - started:.2f} s")
        logger.bind(private=True).info(f"Heard: {spelled} | {sounds} | {russian}")
        alike = swedish.similarity(spelled, sounds)
        piece = russian_piece(russian)
        if alike < 0.8 and russian_share(russian) >= 0.6:
            a, b = swedish.words(spelled), swedish.words(sounds)
            if len(os.path.commonprefix([a, b])) < 3:
                # "Что значит trasig?": the Russian recognizer garbles that word
                word = " ".join(w for w in a if w in b and len(w) > 3)
                text = russian.strip() + (f" («{word}»)" if word else "")
                if language.pattern("lesson.how-to-say").search(text):
                    return text, await self._help(text)
                return text, {}
            piece = russian.strip()
        if not swedish.words(sounds):  # a cough; Whisper makes up words for it
            return "", {
                "reply": "Förlåt, jag hörde inte. Kan du säga det igen?",
                "waiting": True,
            }
        if piece:
            text = with_russian(spelled, sounds, piece)
            return text, await self._help(text)
        # Two different texts: what he said is not certain enough to correct
        if ABOUT_LANGUAGE.search(spelled):
            return sounds, {}
        spoken = right = ""
        if alike >= 0.7:
            spoken, right = await self._correct(spelled, sounds)
        logger.info(f"Heard and checked in {time.perf_counter() - started:.2f} s")
        if not spoken:
            return spelled, {}
        # The right phrase: with the wrong one she mixes up who called whom
        return right, {
            "opening": spoken,
            "memory_note": f"Programmet har redan sagt rättelsen högt: «{spoken}» "
            "Upprepa den inte och tacka inte. Svara nu på det eleven berättade.",
        }

    async def _correct(self, spelled: str, sounds: str) -> tuple[str, str]:
        """What to say about the mistake, if anything, and the right phrase"""
        right = (await self._ask(fill(GRAMMAR_PROMPT, level=user.profile.swedish_level), GRAMMAR_SCHEMA, spelled)).get(
            "rattad", ""
        )
        return swedish.correction(spelled, sounds, right), right

    async def _help(self, text: str) -> dict:
        answer = await self._ask(language.prompt("lesson-help"), HELP_SCHEMA, text)
        reply = hint(answer.get("slag", ""), answer.get("svenska", ""))
        return {"reply": reply} if reply else {}

    async def _ask(self, prompt: str, schema: dict, text: str) -> dict:
        """An empty answer when it failed: the talk goes on without help."""
        try:
            answer = await memory._post_chat(
                messages=[
                    {"role": "system", "content": prompt},
                    {"role": "user", "content": text},
                ],
                num_predict=300,
                temperature=0,
                format=schema,
            )
            return json.loads(answer)
        except (httpx.HTTPError, ValueError) as e:
            logger.warning(f"The phrase was not checked: {e!r}")
            return {}


teacher = Teacher()
