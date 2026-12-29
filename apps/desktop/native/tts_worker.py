#!/usr/bin/env python3
"""Local MLX TTS worker for Ledgewick (Apple Silicon).

Protocol: newline-delimited JSON on stdin/stdout. All logs and third-party
prints are redirected to stderr so stdout carries only clean JSON responses.
The logs never contain the text of a phrase, only its length.

Models:
  - the usual talk:    mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit (cloned from ref_ru.wav or another sample the app names)
  - Swedish (teacher): mlx-community/fish-audio-s2-pro-8bit (cloned from ref_sv.wav)
Only one model is kept in memory at a time.
"""

import base64
import contextlib
import gc
import io
import json
import os
import queue
import re
import sys
import threading
import time
from pathlib import Path

os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import mlx.core as mx
import numpy as np
import soundfile as sf

MLX_CACHE_LIMIT_BYTES = int(os.environ.get("LEDGEWICK_MLX_CACHE_MB", "1024")) * 1024 * 1024


def _configure_mlx_cache() -> None:
    setter = getattr(mx, "set_cache_limit", None) or getattr(
        getattr(mx, "metal", None), "set_cache_limit", None
    )
    if setter is not None:
        try:
            setter(MLX_CACHE_LIMIT_BYTES)
        except Exception:
            pass


def _clear_mlx_cache() -> None:
    cleaner = getattr(mx, "clear_cache", None) or getattr(
        getattr(mx, "metal", None), "clear_cache", None
    )
    if cleaner is not None:
        try:
            cleaner()
        except Exception:
            pass

QWEN3_MODEL = os.environ.get(
    "LEDGEWICK_QWEN3_MODEL",
    "mlx-community/Qwen3-TTS-12Hz-1.7B-Base-8bit",
)
FISH_MODEL = os.environ.get(
    "LEDGEWICK_FISH_MODEL",
    "mlx-community/fish-audio-s2-pro-8bit",
)

BASE_WARM_VOICE = (
    "Young Russian woman in her early 20s with a warm, soft, gentle, tender voice, "
    "velvety mid-low female timbre, cozy and affectionate conversational delivery, "
    "clear soft articulation, relaxed natural rhythm, warm close-mic presence."
)

DARK_VOICE = (
    "Confident, composed Russian woman in her late 20s with a low, calm, velvety contralto voice, "
    "rich chest resonance, poised delivery, "
    "unhurried smooth pacing, clear close-mic presence, self-assured."
)

EMOTION_HINTS = {
    "joy": "Warm smile in her voice, cheerful and lighthearted.",
    "laugh": "Amused and warmly smiling, lighthearted energy.",
    "smirk": "Playfully teasing, wry and slightly mischievous.",
    "shy": "Gentle, slightly shy and soft-spoken.",
    "sadness": "Quiet, tender, slightly wistful and sympathetic.",
    "sorry": "Soft, apologetic and gentle.",
    "anger": "Playfully exasperated, firm yet warm, never harsh.",
    "disgust": "Dry, mildly unimpressed, cool and sarcastic.",
    "fear": "Slightly hushed, cautious and hesitant.",
    "surprise": "Lightly surprised and curious.",
    "notice": "Attentive, gently curious.",
    "bored": "Relaxed, slightly lazy and unhurried.",
}

DARK_EMOTION_HINTS = {
    "joy": "Warm, amused, calm smile in her voice, effortlessly poised.",
    "laugh": "Low, warm, knowing chuckle, relaxed and subtly playful.",
    "smirk": "Wry, knowing, lightly playful with a smooth tone.",
    "shy": "Soft, quiet and understated.",
    "sadness": "Quiet, deep, tender and understated.",
    "sorry": "Low, soft, calm and sincere.",
    "anger": "Cool, sharp, low-voiced and cutting, completely composed.",
    "disgust": "Dry, cool, unimpressed and biting.",
    "fear": "Low, hushed, guarded and tense.",
    "surprise": "Quietly intrigued, raised-eyebrow curiosity.",
    "notice": "Attentive, low-toned and observant.",
    "bored": "Calm, unhurried, smoothly detached.",
}

NORMAL_MODE_HINT = "Natural, lively conversational tone."
DARK_MODE_HINT = "Unhurried, composed, calm conversational tone."

# From the language pack (voice.* in app.json): what the usual voice sample says, a phrase to warm the model up with
# and the language Qwen3-TTS speaks
SAMPLE_TEXT = os.environ.get("LEDGEWICK_VOICE_SAMPLE", "")
WARM_UP_TEXT = os.environ.get("LEDGEWICK_VOICE_WARM_UP", "")
LANGUAGE = os.environ.get("LEDGEWICK_VOICE_LANGUAGE", "russian")
# The sample to speak with: <name>.wav and <name>.txt, for incognito <name>_dark. A man has ref_ru_male
REF = os.environ.get("LEDGEWICK_VOICE_REF", "ref_ru")

DEFAULT_SV_REF_TEXT = (
    "Hej! Äntligen dök du upp, jag trodde du hade glömt bort mig. "
    "Vi pratar, berättar hur din dag har varit idag."
)


_REAL_STDOUT = sys.stdout


def log(msg: str) -> None:
    print(f"[mlx-tts] {msg}", file=sys.stderr, flush=True)


def write_response(payload: dict) -> None:
    _REAL_STDOUT.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _REAL_STDOUT.flush()


def report_busy(req_id: int | None, what: str) -> None:
    """Tells the app that the worker is alive: load, download or work. Silence means that it hangs."""
    write_response({"id": req_id, "busy": what})


def load_voice(repo: str, req_id: int | None):
    """Loads the model from this Mac's disk; asks Hugging Face only if it is not there yet."""
    from huggingface_hub import snapshot_download
    from mlx_audio.tts.utils import load_model
    from mlx_audio.utils import DEFAULT_ALLOW_PATTERNS

    try:
        local = Path(snapshot_download(repo, local_files_only=True, allow_patterns=DEFAULT_ALLOW_PATTERNS))
        report_busy(req_id, "load")
        return load_model(local)
    except Exception as e:
        log(f"No usable copy of {repo} on this Mac ({type(e).__name__}), downloading it")
    report_busy(req_id, "download")
    return load_model(repo)


# Qwen3-TTS stresses some names wrongly: it reads the end of a rare word like the end of a frequent one.
# A capital stressed vowel inside the word helps. The user's own words are in stress.txt next to the
# voice samples, in every form that is needed: "мАша мАши мАше"
_STRESSED: dict[str, str] = {}
QWEN3_TOKENS_PER_SEC = 12.5
_TRAILING_SOFT_PUNCT_RE = re.compile(r"[,;:\-–—\s]+$")
_TERMINAL_PUNCT_RE = re.compile(r"[.!?…][»\"”'’)\]]*$")


def clean_text(text: str) -> str:
    text = re.sub(r"\[[a-z_]+\]", "", text, flags=re.IGNORECASE)
    return re.sub(r"\s+", " ", text).strip()


def load_stressed(file: Path) -> dict[str, str]:
    words = file.read_text("utf8").split() if file.exists() else []
    return {word.lower(): word for word in words}


def fix_ru_pronunciation(text: str) -> str:
    def stressed(match: re.Match) -> str:
        word = match[0]
        known = _STRESSED.get(word.lower())
        return word[0] + known[1:] if known else word

    return re.sub(r"\w+", stressed, text) if _STRESSED else text


def prepare_qwen3_text(text: str) -> str:
    """Fix Russian stress and guarantee terminal punctuation so Qwen3-TTS emits EOS reliably."""
    out = fix_ru_pronunciation(text).strip()
    if not out:
        return out
    if _TRAILING_SOFT_PUNCT_RE.search(out):
        out = _TRAILING_SOFT_PUNCT_RE.sub(".", out)
    elif not _TERMINAL_PUNCT_RE.search(out):
        out = f"{out}."
    return out


def estimate_qwen3_max_tokens(text: str) -> int:
    """Cap Qwen3-TTS codec tokens (12.5 tok/s) proportionally to text length to prevent runaway babble."""
    digits = sum(1 for c in text if c.isdigit())
    non_digits = len(text) - digits
    max_sec = min(45.0, max(4.5, 3.5 + 0.18 * non_digits + 0.70 * digits))
    return int(round(max_sec * QWEN3_TOKENS_PER_SEC))


def ran_away(duration_s: float, max_tokens: int) -> bool:
    """The voice did not stop after the phrase and babbled up to the limit."""
    return duration_s >= 0.92 * max_tokens / QWEN3_TOKENS_PER_SEC


def build_ru_instruct(emotion: str, dark: bool = False) -> str:
    if dark:
        parts = [DARK_VOICE, DARK_MODE_HINT]
        hint = DARK_EMOTION_HINTS.get((emotion or "").lower())
    else:
        parts = [BASE_WARM_VOICE, NORMAL_MODE_HINT]
        hint = EMOTION_HINTS.get((emotion or "").lower())
    if hint:
        parts.append(hint)
    return " ".join(parts)


def apply_warm_eq(audio: np.ndarray, sample_rate: int) -> np.ndarray:
    """Zero-phase gentle studio EQ (+1.6 dB chest warmth ~220 Hz, -1.0 dB silk roll-off >7.5 kHz)."""
    x = np.asarray(audio, dtype=np.float32).reshape(-1)
    if x.size < 256:
        return x
    rms_before = float(np.sqrt(np.mean(x * x))) + 1e-8
    spec = np.fft.rfft(x)
    freqs = np.fft.rfftfreq(x.size, d=1.0 / float(sample_rate))
    # Smooth low-shelf warmth around 110–320 Hz (avoids sub-bass rumble below 65 Hz)
    low_env = (1.0 / (1.0 + np.exp((freqs - 250.0) / 55.0))) * (
        1.0 / (1.0 + np.exp((70.0 - freqs) / 18.0))
    )
    high_env = 1.0 / (1.0 + np.exp((7500.0 - freqs) / 900.0))
    gain = (1.0 + 0.20 * low_env) * (1.0 - 0.11 * high_env)
    y = np.fft.irfft(spec * gain, n=x.size).astype(np.float32)
    rms_after = float(np.sqrt(np.mean(y * y))) + 1e-8
    y *= min(1.15, rms_before / rms_after)
    return y


def _biquad_shelf_sos(sample_rate: int, freq: float, gain_db: float, shelf: str, slope: float = 0.7) -> np.ndarray:
    """RBJ audio EQ cookbook low/high shelf biquad as a single SOS row [b0, b1, b2, 1, a1, a2]."""
    a_amp = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * np.pi * min(freq, sample_rate * 0.45) / float(sample_rate)
    cos_w0 = np.cos(w0)
    sin_w0 = np.sin(w0)
    alpha = sin_w0 / 2.0 * np.sqrt((a_amp + 1.0 / a_amp) * (1.0 / slope - 1.0) + 2.0)
    two_sqrt_a_alpha = 2.0 * np.sqrt(a_amp) * alpha
    if shelf == "low":
        b0 = a_amp * ((a_amp + 1.0) - (a_amp - 1.0) * cos_w0 + two_sqrt_a_alpha)
        b1 = 2.0 * a_amp * ((a_amp - 1.0) - (a_amp + 1.0) * cos_w0)
        b2 = a_amp * ((a_amp + 1.0) - (a_amp - 1.0) * cos_w0 - two_sqrt_a_alpha)
        a0 = (a_amp + 1.0) + (a_amp - 1.0) * cos_w0 + two_sqrt_a_alpha
        a1 = -2.0 * ((a_amp - 1.0) + (a_amp + 1.0) * cos_w0)
        a2 = (a_amp + 1.0) + (a_amp - 1.0) * cos_w0 - two_sqrt_a_alpha
    else:
        b0 = a_amp * ((a_amp + 1.0) + (a_amp - 1.0) * cos_w0 + two_sqrt_a_alpha)
        b1 = -2.0 * a_amp * ((a_amp - 1.0) + (a_amp + 1.0) * cos_w0)
        b2 = a_amp * ((a_amp + 1.0) + (a_amp - 1.0) * cos_w0 - two_sqrt_a_alpha)
        a0 = (a_amp + 1.0) - (a_amp - 1.0) * cos_w0 + two_sqrt_a_alpha
        a1 = 2.0 * ((a_amp - 1.0) - (a_amp + 1.0) * cos_w0)
        a2 = (a_amp + 1.0) - (a_amp - 1.0) * cos_w0 - two_sqrt_a_alpha
    return np.array([b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0], dtype=np.float64)


class StreamingWarmEQ:
    """Stateful click-free IIR shelf EQ matching apply_warm_eq across streaming chunks."""

    def __init__(self, sample_rate: int) -> None:
        self._sos = None
        self._zi = None
        try:
            from scipy.signal import sosfilt_zi

            sos = np.vstack([
                _biquad_shelf_sos(sample_rate, 220.0, 1.6, "low"),
                _biquad_shelf_sos(sample_rate, 7500.0, -1.0, "high"),
            ])
            self._sos = sos
            self._zi = sosfilt_zi(sos) * 0.0
        except Exception:
            self._sos = None

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._sos is None or audio.size == 0:
            return audio
        from scipy.signal import sosfilt

        y, self._zi = sosfilt(self._sos, audio.astype(np.float64), zi=self._zi)
        return (y * 0.94).astype(np.float32)


def encode_pcm16_base64(audio: np.ndarray, sample_rate: int) -> tuple[str, float]:
    """Encodes mono float32 chunk to raw little-endian Int16 PCM base64 without per-chunk gain jumps."""
    x = np.asarray(audio, dtype=np.float32).reshape(-1)
    # Soft-clip peaks above 0.95 smoothly instead of rescaling chunk-by-chunk
    if x.size and float(np.max(np.abs(x))) > 0.95:
        x = np.tanh(x * 0.95)
    pcm16 = np.clip(np.round(x * 32767.0), -32768, 32767).astype("<i2")
    dur = x.size / float(sample_rate)
    return base64.b64encode(pcm16.tobytes()).decode("ascii"), dur


def encode_wav_base64(audio: np.ndarray, sample_rate: int) -> tuple[str, float]:
    audio = np.asarray(audio, dtype=np.float32).reshape(-1)
    peak = float(np.max(np.abs(audio))) if audio.size else 0.0
    if peak > 0.99:
        audio = audio * (0.95 / peak)
    buf = io.BytesIO()
    sf.write(buf, audio, sample_rate, format="WAV", subtype="PCM_16")
    dur = len(audio) / float(sample_rate)
    return base64.b64encode(buf.getvalue()).decode("ascii"), round(dur, 2)


class CancelState:
    """Thread-safe cancellation tracker keyed by request id."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cancelled: set[int] = set()
        self._order: list[int] = []

    def cancel(self, req_id: int | None) -> None:
        if req_id is None:
            return
        with self._lock:
            if req_id not in self._cancelled:
                self._cancelled.add(req_id)
                self._order.append(req_id)
                if len(self._order) > 128:
                    old = self._order.pop(0)
                    self._cancelled.discard(old)

    def is_cancelled(self, req_id: int | None) -> bool:
        if req_id is None:
            return False
        with self._lock:
            return req_id in self._cancelled


class Worker:
    def __init__(self, data_dir: Path, cancels: CancelState | None = None) -> None:
        self.data_dir = data_dir
        self.cancels = cancels or CancelState()
        self.kind: str | None = None  # "qwen3" | "fish"
        self.model = None
        self.ru_ref_audio = None
        self.ru_ref_text: str | None = None
        self.ru_dark_ref_audio = None
        self.ru_dark_ref_text: str | None = None
        self.fish_prompt = None
        self._warmed: str | None = None

    def unload(self) -> None:
        if self.model is not None:
            log(f"Unloading {self.kind}...")
            self.model = None
            self.ru_ref_audio = None
            self.ru_ref_text = None
            self.ru_dark_ref_audio = None
            self.ru_dark_ref_text = None
            self.fish_prompt = None
            self.kind = None
            self._warmed = None
            gc.collect()
            _clear_mlx_cache()

    def ensure(self, kind: str, req_id: int | None = None) -> None:
        if self.kind == kind and self.model is not None:
            return
        self.unload()
        t0 = time.perf_counter()
        with contextlib.redirect_stdout(sys.stderr):
            if kind == "qwen3":
                log(f"Loading {QWEN3_MODEL}...")
                self.model = load_voice(QWEN3_MODEL, req_id)
                self._prepare_ru_ref()
            elif kind == "fish":
                log(f"Loading {FISH_MODEL}...")
                self.model = load_voice(FISH_MODEL, req_id)
                self._prepare_fish_prompt()
            else:
                raise ValueError(f"Unknown model kind: {kind}")
        self.kind = kind
        log(f"Loaded {kind} in {time.perf_counter() - t0:.2f}s")

    def _is_qwen3_base(self) -> bool:
        return getattr(getattr(self.model, "config", None), "tts_model_type", "base") == "base"

    def _prepare_ru_ref(self) -> None:
        if not self._is_qwen3_base():
            self.ru_ref_audio = None
            self.ru_ref_text = None
            self.ru_dark_ref_audio = None
            self.ru_dark_ref_text = None
            return
        from mlx_audio.utils import load_audio

        ref_wav = self.data_dir / f"{REF}.wav"
        ref_txt = self.data_dir / f"{REF}.txt"
        if not ref_wav.exists():
            log(f"Warning: {ref_wav} not found; Qwen3 Base will run without voice clone")
            self.ru_ref_audio = None
            self.ru_ref_text = None
        else:
            self.ru_ref_text = ref_txt.read_text(encoding="utf-8").strip() if ref_txt.exists() else SAMPLE_TEXT
            self.ru_ref_audio = load_audio(str(ref_wav), sample_rate=self.model.sample_rate)
            log(f"Prepared voice reference from {ref_wav.name}")

        dark_wav = self.data_dir / f"{REF}_dark.wav"
        dark_txt = self.data_dir / f"{REF}_dark.txt"
        if dark_wav.exists():
            self.ru_dark_ref_text = dark_txt.read_text(encoding="utf-8").strip() if dark_txt.exists() else SAMPLE_TEXT
            self.ru_dark_ref_audio = load_audio(str(dark_wav), sample_rate=self.model.sample_rate)
        else:
            self.ru_dark_ref_audio = None
            self.ru_dark_ref_text = None

    def _load_sample(self, sample: str):
        """Another recording than the one in use, with its words: a voice is being tried."""
        from mlx_audio.utils import load_audio

        audio = load_audio(str(self.data_dir / f"{sample}.wav"), sample_rate=self.model.sample_rate)
        words = self.data_dir / f"{sample}.txt"
        return audio, words.read_text(encoding="utf-8").strip() if words.exists() else SAMPLE_TEXT

    def _qwen3_voice_kwargs(self, emotion: str, dark: bool = False, sample: str = "") -> dict:
        if sample and self._is_qwen3_base():
            audio, words = self._load_sample(sample)
            return {"ref_audio": audio, **({"ref_text": words} if words else {})}
        if self._is_qwen3_base():
            use_dark = dark and self.ru_dark_ref_audio is not None
            ref_audio = self.ru_dark_ref_audio if use_dark else self.ru_ref_audio
            ref_text = self.ru_dark_ref_text if use_dark else self.ru_ref_text
            kwargs: dict = {}
            if ref_audio is not None:
                kwargs["ref_audio"] = ref_audio
                if ref_text:
                    kwargs["ref_text"] = ref_text
            return kwargs
        return {"instruct": build_ru_instruct(emotion, dark=dark)}

    def _needs_warm_eq(self, dark: bool) -> bool:
        return dark and not self._is_qwen3_base()

    def warmup(self, kind: str) -> None:
        """Compile Metal graphs on a short dummy utterance so the first reply is fast."""
        if self._warmed == kind or self.model is None:
            return
        t0 = time.perf_counter()
        try:
            with contextlib.redirect_stdout(sys.stderr):
                if kind == "qwen3":
                    gen = self.model.generate(
                        text=WARM_UP_TEXT,
                        lang_code=LANGUAGE,
                        stream=True,
                        streaming_interval=0.8,
                        **self._qwen3_voice_kwargs(""),
                    )
                else:
                    kwargs = {"text": "Hej.", "max_tokens": 64}
                    if self.fish_prompt is not None:
                        kwargs["reference_prompt"] = self.fish_prompt
                    gen = self.model.generate(**kwargs)
                for _ in gen:
                    pass
            self._warmed = kind
            log(f"Warmed up {kind} in {time.perf_counter() - t0:.2f}s")
        except Exception as e:
            log(f"Warmup skipped for {kind}: {e!r}")

    def _prepare_fish_prompt(self) -> None:
        from mlx_audio.utils import load_audio

        ref_wav = self.data_dir / "ref_sv.wav"
        if REF.endswith("_male") and (self.data_dir / "ref_sv_male.wav").exists():
            ref_wav = self.data_dir / "ref_sv_male.wav"
        ref_txt = ref_wav.with_suffix(".txt")
        if not ref_wav.exists():
            log(f"Warning: {ref_wav} not found; Fish S2-Pro will run without voice clone")
            self.fish_prompt = None
            return
        text = ref_txt.read_text(encoding="utf-8").strip() if ref_txt.exists() else DEFAULT_SV_REF_TEXT
        arr = load_audio(str(ref_wav), sample_rate=self.model.sample_rate)
        self.fish_prompt = self.model.prepare_reference_prompt(arr, text)
        log(f"Prepared Swedish voice reference from {ref_wav.name}")

    def synth(
        self,
        text: str,
        mode: str,
        emotion: str,
        req_id: int | None = None,
        profile: str = "normal",
        stream: bool = False,
        sample: str = "",
    ) -> dict:
        if self.cancels.is_cancelled(req_id):
            return {"ok": True, "audio": None, "cancelled": True, "duration_s": 0.0, "gen_s": 0.0}

        kind = "fish" if mode == "teacher" else "qwen3"
        dark = profile == "dark" and kind == "qwen3"
        cleaned = clean_text(text)
        if not cleaned or not re.search(r"\w", cleaned):
            return {"ok": True, "audio": None, "duration_s": 0.0, "gen_s": 0.0}

        self.ensure(kind, req_id)
        report_busy(req_id, "work")
        if self.cancels.is_cancelled(req_id):
            return {"ok": True, "audio": None, "cancelled": True, "duration_s": 0.0, "gen_s": 0.0}

        t0 = time.perf_counter()
        chunks: list[np.ndarray] = []
        sr = 44100 if kind == "fish" else 24000
        cancelled = False

        if stream and kind == "qwen3" and req_id is not None:
            prepared = prepare_qwen3_text(cleaned)
            voice_kwargs = self._qwen3_voice_kwargs(emotion, dark=dark, sample=sample)
            max_tokens = estimate_qwen3_max_tokens(prepared)
            emitted_chunks = 0
            total_dur = 0.0
            first_chunk_s = 0.0
            eq: StreamingWarmEQ | None = None
            with contextlib.redirect_stdout(sys.stderr):
                gen_iter = self.model.generate(
                    text=prepared,
                    lang_code=LANGUAGE,
                    max_tokens=max_tokens,
                    stream=True,
                    streaming_interval=0.8,
                    **voice_kwargs,
                )
                try:
                    for res in gen_iter:
                        if self.cancels.is_cancelled(req_id):
                            cancelled = True
                            break
                        arr = np.array(res.audio, dtype=np.float32).reshape(-1)
                        if getattr(res, "sample_rate", None):
                            sr = int(res.sample_rate)
                        if not arr.size:
                            continue
                        if self._needs_warm_eq(dark):
                            if eq is None:
                                eq = StreamingWarmEQ(sr)
                            arr = eq.process(arr)
                        pcm_b64, chunk_dur = encode_pcm16_base64(arr, sr)
                        if emitted_chunks == 0:
                            first_chunk_s = time.perf_counter() - t0
                        write_response({
                            "id": req_id,
                            "chunk": pcm_b64,
                            "sr": sr,
                            "seq": emitted_chunks,
                        })
                        emitted_chunks += 1
                        total_dur += chunk_dur
                finally:
                    close = getattr(gen_iter, "close", None)
                    if callable(close):
                        try:
                            close()
                        except Exception:
                            pass
                if cancelled:
                    st = getattr(self.model, "speech_tokenizer", None)
                    dec = getattr(st, "decoder", None)
                    reset = getattr(dec, "reset_streaming_state", None)
                    if callable(reset):
                        try:
                            reset()
                        except Exception:
                            pass
                    _clear_mlx_cache()

            self._warmed = kind
            elapsed = round(time.perf_counter() - t0, 2)
            if cancelled or self.cancels.is_cancelled(req_id):
                log(f"Cancelled stream {kind} after {elapsed}s ({emitted_chunks} chunks, {len(cleaned)} chars)")
                return {"ok": True, "audio": None, "streamed": emitted_chunks > 0, "cancelled": True, "duration_s": round(total_dur, 2), "gen_s": elapsed}
            if not dark:
                log(
                    f"Streamed {kind} ({round(total_dur, 2)}s audio in {elapsed}s, first={round(first_chunk_s, 2)}s, "
                    f"{emitted_chunks} chunks, {len(cleaned)} chars)"
                )
            return {
                "ok": True,
                "audio": None,
                "streamed": emitted_chunks > 0,
                "chunks": emitted_chunks,
                "duration_s": round(total_dur, 2),
                "gen_s": elapsed,
                "first_chunk_s": round(first_chunk_s, 2),
                "runaway": ran_away(total_dur, max_tokens),
            }

        def _collect(gen_iter, default_sr: int) -> tuple[list[np.ndarray], int, bool]:
            out_chunks: list[np.ndarray] = []
            out_sr = default_sr
            was_cancelled = False
            try:
                for res in gen_iter:
                    if self.cancels.is_cancelled(req_id):
                        was_cancelled = True
                        break
                    report_busy(req_id, "work")
                    arr = np.array(res.audio, dtype=np.float32).reshape(-1)
                    if arr.size:
                        out_chunks.append(arr)
                    if getattr(res, "sample_rate", None):
                        out_sr = int(res.sample_rate)
            finally:
                close = getattr(gen_iter, "close", None)
                if callable(close):
                    try:
                        close()
                    except Exception:
                        pass
            return out_chunks, out_sr, was_cancelled

        with contextlib.redirect_stdout(sys.stderr):
            if kind == "qwen3":
                prepared = prepare_qwen3_text(cleaned)
                voice_kwargs = self._qwen3_voice_kwargs(emotion, dark=dark, sample=sample)
                max_tokens = estimate_qwen3_max_tokens(prepared)
                chunks, sr, cancelled = _collect(
                    self.model.generate(
                        text=prepared,
                        lang_code=LANGUAGE,
                        max_tokens=max_tokens,
                        stream=True,
                        streaming_interval=0.8,
                        **voice_kwargs,
                    ),
                    sr,
                )
                if not cancelled and chunks:
                    dur_s = sum(c.size for c in chunks) / float(sr)
                    if ran_away(dur_s, max_tokens):
                        log(
                            f"Runaway qwen3 ({dur_s:.2f}s/{max_tokens / QWEN3_TOKENS_PER_SEC:.1f}s cap for {len(prepared)} chars), "
                            f"retrying conservatively"
                        )
                        retry_chunks, retry_sr, retry_cancelled = _collect(
                            self.model.generate(
                                text=prepared,
                                lang_code=LANGUAGE,
                                max_tokens=max_tokens,
                                temperature=0.55,
                                top_p=0.85,
                                repetition_penalty=1.65 if self._is_qwen3_base() else 1.15,
                                stream=True,
                                streaming_interval=0.8,
                                **voice_kwargs,
                            ),
                            sr,
                        )
                        if retry_cancelled:
                            cancelled = True
                        elif retry_chunks:
                            retry_dur = sum(c.size for c in retry_chunks) / float(retry_sr)
                            if retry_dur < dur_s:
                                chunks, sr = retry_chunks, retry_sr
                if cancelled:
                    st = getattr(self.model, "speech_tokenizer", None)
                    dec = getattr(st, "decoder", None)
                    reset = getattr(dec, "reset_streaming_state", None)
                    if callable(reset):
                        try:
                            reset()
                        except Exception:
                            pass
                    _clear_mlx_cache()
            else:
                kwargs = {"text": cleaned, "max_tokens": 1024}
                if sample:
                    kwargs["reference_prompt"] = self.model.prepare_reference_prompt(*self._load_sample(sample))
                elif self.fish_prompt is not None:
                    kwargs["reference_prompt"] = self.fish_prompt
                chunks, sr, cancelled = _collect(self.model.generate(**kwargs), sr)

        self._warmed = kind
        elapsed = round(time.perf_counter() - t0, 2)
        if cancelled or self.cancels.is_cancelled(req_id):
            log(f"Cancelled {kind} after {elapsed}s ({len(cleaned)} chars)")
            return {"ok": True, "audio": None, "cancelled": True, "duration_s": 0.0, "gen_s": elapsed}
        if not chunks:
            return {"ok": True, "audio": None, "duration_s": 0.0, "gen_s": elapsed}

        merged = np.concatenate(chunks)
        if self._needs_warm_eq(dark):
            merged = apply_warm_eq(merged, sr)
        audio_b64, dur = encode_wav_base64(merged, sr)
        if not dark:
            log(f"Synthesized {kind} ({dur}s audio in {elapsed}s, {len(cleaned)} chars)")
        return {"ok": True, "audio": audio_b64, "duration_s": dur, "gen_s": elapsed}


def main() -> None:
    _configure_mlx_cache()
    data_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else Path.home() / "Library/Application Support/Ledgewick/tts"
    _STRESSED.update(load_stressed(data_dir / "stress.txt"))
    cancels = CancelState()
    worker = Worker(data_dir, cancels=cancels)
    inbox: queue.Queue[dict | None] = queue.Queue()

    def _reader() -> None:
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if not line:
                    continue
                try:
                    req = json.loads(line)
                except Exception as e:
                    log(f"Invalid JSON request: {e!r}")
                    continue
                if req.get("op") == "cancel":
                    cancels.cancel(req.get("id"))
                    continue
                inbox.put(req)
        finally:
            inbox.put(None)

    threading.Thread(target=_reader, name="stdin-reader", daemon=True).start()
    write_response({"ready": True})

    while True:
        req = inbox.get()
        if req is None:
            worker.unload()
            break
        req_id = req.get("id")
        try:
            op = req.get("op")
            if op == "prepare":
                mode = req.get("mode", "")
                kind = "fish" if mode == "teacher" else "qwen3"
                worker.ensure(kind, req_id)
                if inbox.empty():
                    worker.warmup(kind)
                write_response({"id": req_id, "ok": True, "model": kind})
            elif op == "synth":
                result = worker.synth(
                    text=req.get("text", ""),
                    mode=req.get("mode", ""),
                    emotion=req.get("emotion", ""),
                    req_id=req_id,
                    profile=req.get("profile", "normal"),
                    stream=bool(req.get("stream", False)),
                    sample=req.get("sample") or "",
                )
                write_response({"id": req_id, **result})
            elif op == "unload":
                worker.unload()
                write_response({"id": req_id, "ok": True})
            elif op == "quit":
                worker.unload()
                write_response({"id": req_id, "ok": True})
                break
            else:
                write_response({"id": req_id, "ok": False, "error": f"Unknown op: {op}"})
        except Exception as e:
            log(f"Error handling request {req_id}: {e!r}")
            write_response({"id": req_id, "ok": False, "error": str(e)})


if __name__ == "__main__":
    main()
