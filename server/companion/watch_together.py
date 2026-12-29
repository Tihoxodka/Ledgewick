"""Watch Together mode: system audio ASR + rolling video timeline + selective couch-companion reactions."""

from __future__ import annotations

import asyncio
import base64
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from datetime import date
from difflib import SequenceMatcher
import json
import os
from pathlib import Path
import re
import threading
import time
from typing import Any, Awaitable, Callable

from loguru import logger
import numpy as np

from . import language
from .long_term_memory import memory


REACTION_COOLDOWN_S = 75.0
USER_SILENCE_BEFORE_REACT_S = 14.0
EVAL_INTERVAL_S = 24.0
WINDOW_SECONDS = 80.0
FRESH_WINDOW_SECONDS = 22.0
MIN_NEW_TRANSCRIPT_CHARS = 55
PAUSE_CLEAR_CHUNKS = 2
VISUAL_ONLY_COOLDOWN_S = 95.0
# For her answers. A person often stops the video to ask about it, so a pause does not take this away
HEARD_SECONDS = 900.0
HEARD_CHARS = 2400
HEARD_CHARS_FOR_SEARCH = 1500


_TITLE_PREFIX_RE = re.compile(r"^(?:\(\d+\)|\[\d+\])\s*")

REACT_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "react": {"type": "boolean"},
        "hook": {"type": "string"},
        "tone": {
            "type": "string",
            "enum": ["laugh", "sarcasm", "surprise", "warm", "none"],
        },
    },
    "required": ["react", "hook", "tone"],
}


def watch_switch(text: str, on: bool) -> bool | None:
    """Detects explicit voice commands to toggle Watch Together mode."""
    s = (text or "").strip()
    if not s or len(s) > 140:
        return None
    if on and language.pattern("video.stop").search(s):
        return False
    if not on and language.pattern("video.start").search(s):
        return True
    return None


def decode_pcm16_b64(b64: str) -> np.ndarray:
    """Decodes base64 little-endian Int16 PCM to Float32 [-1..1]."""
    raw = base64.b64decode(b64)
    if len(raw) < 2:
        return np.array([], dtype=np.float32)
    usable = len(raw) - (len(raw) % 2)
    return np.frombuffer(raw[:usable], dtype="<i2").astype(np.float32) / 32768.0


def _strip_data_url(data_url: str | None) -> str | None:
    if not data_url:
        return None
    if "," in data_url:
        return data_url.split(",", 1)[1]
    return data_url


def _normalize_title(title: str) -> str:
    s = " ".join((title or "").split()).strip()
    s = _TITLE_PREFIX_RE.sub("", s).strip()
    return s[:160]


def _titles_differ(prev: str, curr: str) -> bool:
    a = _normalize_title(prev).casefold()
    b = _normalize_title(curr).casefold()
    if not a or not b:
        return False
    return a != b


_MIXED_SCRIPT_WORD_RE = re.compile(r"[а-яА-ЯёЁ][A-Za-zÅÄÖåäö]|[A-Za-zÅÄÖåäö][а-яА-ЯёЁ]")
def _clean_transcript(text: str, *, from_whisper: bool = False) -> str:
    s = " ".join((text or "").split()).strip()
    if len(s) < 6:
        return ""
    words = s.lower().split()
    if len(words) >= 3 and len(set(words)) == 1:
        return ""
    if not from_whisper:
        # Drop short mixed-script ASR glitches like "ЧаH" and Russian-model Latin gibberish
        if len(words) <= 2 and _MIXED_SCRIPT_WORD_RE.search(s):
            return ""
        if language.rules().is_garbled(s):
            return ""
    return s


def _content_stems(text: str) -> set[str]:
    stems: set[str] = set()
    for w in re.findall(r"[а-яёa-z]{4,}", language.rules().plain(text or "")):
        if w in language.words("video.say-nothing"):
            continue
        stems.add(w[:5])
    return stems


def _is_repeat_hook(hook: str, recent_items: deque[str]) -> bool:
    """Programmatic repeat guard so the judge cannot loop on the same video-title event."""
    if not hook or not recent_items:
        return False
    hook_norm = " ".join(language.rules().plain(hook).split())
    hook_stems = _content_stems(hook)
    for prev in recent_items:
        prev_norm = " ".join(language.rules().plain(prev).split())
        if SequenceMatcher(None, hook_norm, prev_norm).ratio() >= 0.58:
            return True
        prev_stems = _content_stems(prev)
        if hook_stems and prev_stems:
            overlap = hook_stems & prev_stems
            smaller = min(len(hook_stems), len(prev_stems))
            if len(overlap) >= 2 and (len(overlap) / smaller) >= 0.45:
                return True
    return False


_SWEDISH_TITLE_RE = re.compile(
    r"(?:[åäöÅÄÖ]|\b(?:viaplay|svt\s*play|svt|tv4\s*play|tv4|allsvenskan|superettan|shl|"
    r"hockeyallsvenskan|sverige|fotboll|ishockey|höjdpunkter|direktsändning|sändning)\b)",
    re.IGNORECASE,
)


def _prefers_swedish_asr(title: str) -> bool:
    """True when the video title/service strongly indicates Swedish commentary (Viaplay/SVT/TV4/åäö)."""
    raw = _normalize_title(title)
    if not raw:
        return False
    cyr = len(re.findall(r"[а-яА-ЯёЁ]", raw))
    if cyr >= 3:
        return False
    return bool(_SWEDISH_TITLE_RE.search(raw))


def _prefers_multilingual_asr(title: str) -> bool:
    """True when the title says that the video is in another language than the talk."""
    if _prefers_swedish_asr(title):
        return True
    return language.rules().is_foreign_title(language.pattern("video.site").sub("", _normalize_title(title)))


_WATCH_MEDIA_APPS = frozenset({
    "safari", "safari technology preview", "google chrome", "google chrome canary",
    "chromium", "arc", "brave browser", "firefox", "firefox developer edition",
    "zen", "zen browser", "opera", "vivaldi", "microsoft edge", "orion", "dia", "comet",
    "vlc", "iina", "quicktime player", "tv", "apple tv", "mpv", "elmedia player",
    "infuse", "plex", "stremio", "kodi", "movist", "movist pro", "youtube", "twitch", "netflix",
    # Linux
    "brave", "librewolf", "floorp", "cachy browser", "waterfox", "falkon", "konqueror", "web",
    "haruna", "dragon player", "smplayer", "celluloid", "totem", "videos",
})


def _is_media_app(app: str) -> bool:
    norm = (app or "").strip().lower()
    if not norm:
        return False
    return norm in _WATCH_MEDIA_APPS or norm.startswith(("google chrome", "firefox", "safari"))


def is_live_sports_title(title: str) -> bool:
    """True when a sports match title looks like a live broadcast rather than highlights/replay/talk show."""
    clean = language.pattern("video.site").sub("", _normalize_title(title)).strip()
    if not clean or not language.pattern("video.sports").search(clean):
        return False
    if language.pattern("video.recorded").search(clean) or language.pattern("video.talk-about-sports").search(clean):
        return False
    return True


def extract_spoken_match(text: str) -> tuple[str, bool] | None:
    """Extracts (match_label, is_live) from a phrase like "we are watching City against Arsenal live"."""
    s = " ".join((text or "").split()).strip()
    if len(s) < 8 or len(s) > 180:
        return None
    m = language.pattern("video.named-match").search(s)
    if not m:
        return None
    pair = re.sub(r"\s+", " ", m.group(1)).strip(" .,-–—")
    # Require two meaningful team sides (not generic chatter like "watched it with you")
    parts = language.pattern("video.between-teams").split(pair, maxsplit=1)
    if len(parts) != 2:
        return None
    left, right = parts[0].strip(), parts[1].strip()
    if len(left) < 3 or len(right) < 3:
        return None
    generic = language.words("video.not-a-team")
    if left.casefold() in generic or right.casefold() in generic:
        return None
    if not (language.pattern("video.sports").search(s) or language.pattern("video.against").search(pair)):
        return None
    is_live = not bool(language.pattern("video.recorded").search(s))
    return pair[:80], is_live


def build_brief_query(
    title: str,
    *,
    live: bool | None = None,
    today: date | None = None,
) -> str:
    """Returns a concise search prompt for a sports match (live pre-match vs recorded highlights), or ''."""
    clean = language.pattern("video.site").sub("", _normalize_title(title)).strip()
    if len(clean) < 6:
        return ""
    if live is None:
        if not language.pattern("video.sports").search(clean):
            return ""
        if language.pattern("video.talk-about-sports").search(clean) and not language.pattern("video.recorded").search(clean):
            return ""
        # Require either recorded indicators, live indicators, vs/score, or >=2 words with a known team/league
        if not (
            language.pattern("video.recorded").search(clean)
            or language.pattern("video.live").search(clean)
            or language.pattern("video.against-in-title").search(clean)
        ):
            return ""
        live = not bool(language.pattern("video.recorded").search(clean))
    short_title = clean[:100]
    if live:
        day = (today or date.today()).isoformat()
        return language.note("video.ask-before-match", day=day, title=short_title)[:298]
    return language.note("video.ask-about-match", title=short_title)[:298]


def _is_not_speech(text: str) -> bool:
    """What Whisper writes for music and silence. Apart, because `language` below is the language of the video."""
    return bool(language.pattern("video.not-speech").match(text))


class WatchWhisperASR:
    """Lazy CPU int8 Whisper engine for non-Russian Watch Together audio.

    Keeps only one model in RAM at a time:
    - profile="multi": multilingual faster-whisper small (EN/auto-detect)
    - profile="sv":    local KBLab kb-whisper-small (Swedish TV/radio commentary) when present
    """

    def __init__(
        self,
        model_name: str | None = None,
        sv_model_dir: str | None = None,
        download_root: str | None = None,
        cpu_threads: int = 8,
    ) -> None:
        self.model_name = model_name or os.environ.get("LEDGEWICK_WATCH_WHISPER_MODEL", "small")
        self.download_root = download_root or os.environ.get(
            "LEDGEWICK_WATCH_WHISPER_DIR", "models"
        )
        self.sv_model_dir = Path(
            sv_model_dir
            or os.environ.get(
                "LEDGEWICK_WATCH_SV_WHISPER_DIR",
                str(Path(self.download_root) / "kb-whisper-small"),
            )
        )
        self.cpu_threads = cpu_threads
        self._model: Any = None
        self._active_profile: str = ""
        self._lock = threading.Lock()

    def _unload_unlocked(self) -> None:
        if self._model is not None:
            try:
                inner = getattr(self._model, "model", None)
                if inner is not None and hasattr(inner, "unload_model"):
                    inner.unload_model()
            except Exception:
                pass
            self._model = None
            prev = self._active_profile
            self._active_profile = ""
            logger.info(f"WatchWhisperASR unloaded ({prev or 'model'})")

    def _ensure(self, profile: str = "multi") -> tuple[Any, str]:
        target_profile = "sv" if (profile == "sv" and self.sv_model_dir.exists()) else "multi"
        if self._model is not None and self._active_profile == target_profile:
            return self._model, target_profile
        self._unload_unlocked()
        from faster_whisper import WhisperModel

        t0 = time.perf_counter()
        if target_profile == "sv":
            self._model = WhisperModel(
                str(self.sv_model_dir),
                device="cpu",
                compute_type="int8",
                cpu_threads=self.cpu_threads,
            )
            label = f"kb-whisper-sv ({self.sv_model_dir.name})"
        else:
            self._model = WhisperModel(
                self.model_name,
                device="cpu",
                compute_type="int8",
                cpu_threads=self.cpu_threads,
                download_root=self.download_root,
            )
            label = self.model_name
        self._active_profile = target_profile
        logger.info(
            f"WatchWhisperASR loaded {label} (cpu/int8) in {time.perf_counter() - t0:.2f}s"
        )
        return self._model, target_profile

    def unload(self) -> None:
        with self._lock:
            self._unload_unlocked()

    def transcribe_sync(
        self,
        audio: np.ndarray,
        initial_prompt: str = "",
        language: str | None = None,
        profile: str = "multi",
    ) -> tuple[str, str]:
        with self._lock:
            model, used_profile = self._ensure(profile)
            kwargs: dict[str, Any] = {
                "beam_size": 1,
                "temperature": 0.0,
                "vad_filter": True,
                "condition_on_previous_text": False,
                "no_speech_threshold": 0.6,
            }
            eff_lang = "sv" if used_profile == "sv" else language
            if eff_lang:
                kwargs["language"] = eff_lang
            if initial_prompt:
                kwargs["initial_prompt"] = initial_prompt[:220]
            segments, info = model.transcribe(audio, **kwargs)
            parts: list[str] = []
            for seg in segments:
                txt = (seg.text or "").strip()
                if not txt or _is_not_speech(txt):
                    continue
                if getattr(seg, "no_speech_prob", 0.0) > 0.85:
                    continue
                parts.append(txt)
            text = " ".join(parts).strip()
            lang = eff_lang or str(getattr(info, "language", "") or "")
            return text, lang

    async def transcribe(
        self,
        audio: np.ndarray,
        initial_prompt: str = "",
        language: str | None = None,
        profile: str = "multi",
    ) -> tuple[str, str]:
        return await asyncio.to_thread(self.transcribe_sync, audio, initial_prompt, language, profile)


watch_whisper = WatchWhisperASR()


async def transcribe_watch_audio(
    audio_np: np.ndarray,
    primary_asr: Any,
    session: WatchSession,
    title: str = "",
    whisper_engine: WatchWhisperASR | None = None,
) -> tuple[str, str, str]:
    """Hybrid ASR for Watch Together:
    - Russian videos -> fast primary GigaAM v3 Russian
    - Swedish videos (Viaplay/SVT/TV4/åäö or detected lang='sv') -> KBLab kb-whisper-small (CPU int8)
    - English & other foreign videos -> multilingual faster-whisper small (CPU int8)

    Returns (transcript, engine_name, language).
    """
    if audio_np.size <= 800:
        return "", "none", ""
    whisper = whisper_engine or watch_whisper
    own = language.current().id
    eff_title = title or session.latest_title
    want_sv = session.detected_lang == "sv" or _prefers_swedish_asr(eff_title)
    use_whisper_direct = want_sv or _prefers_multilingual_asr(eff_title) or (
        bool(session.detected_lang) and session.detected_lang != own
    )
    if use_whisper_direct:
        try:
            profile = "sv" if want_sv else "multi"
            lang_hint = "sv" if want_sv else (
                session.detected_lang if session.detected_lang and session.detected_lang != own else None
            )
            text, lang = await whisper.transcribe(
                audio_np,
                initial_prompt=session.asr_prompt(title),
                language=lang_hint,
                profile=profile,
            )
            if lang and len(text) >= 12:
                session.detected_lang = lang
            eng_name = "kb-whisper-sv" if profile == "sv" else "whisper"
            return text, eng_name, lang
        except Exception as e:
            logger.warning(f"WatchWhisperASR error, falling back to primary ASR: {e}")

    primary_text = ""
    if primary_asr is not None:
        primary_text = await primary_asr.async_transcribe_np(audio_np)

    # Auto-fallback to multilingual Whisper if Russian GigaAM returned garbled Latin or empty on loud speech
    rms = float(np.sqrt(np.mean(np.square(audio_np)))) if audio_np.size else 0.0
    needs_fallback = language.rules().is_garbled(primary_text) or (
        len(primary_text.strip()) < 6 and rms >= 0.015
    )
    if needs_fallback:
        try:
            w_text, lang = await whisper.transcribe(
                audio_np,
                initial_prompt=session.asr_prompt(title),
                profile="multi",
            )
            if w_text:
                if lang and lang != own and len(w_text) >= 12:
                    session.detected_lang = lang
                return w_text, "whisper", lang
        except Exception as e:
            logger.warning(f"WatchWhisperASR fallback error: {e}")
    return primary_text, "primary", own


@dataclass
class WatchEntry:
    ts: float
    app: str
    transcript: str


@dataclass
class WatchFrame:
    ts: float
    image: str  # data URL or raw base64


@dataclass
class WatchSession:
    enabled: bool = False
    entries: deque[WatchEntry] = field(default_factory=lambda: deque(maxlen=12))
    heard: deque[WatchEntry] = field(default_factory=lambda: deque(maxlen=200))
    recent_frames: deque[WatchFrame] = field(default_factory=lambda: deque(maxlen=4))
    latest_image: str | None = None
    latest_app: str = ""
    latest_title: str = ""
    spoken_match: str = ""
    is_live: bool = False
    detected_lang: str = ""
    brief: str = ""
    brief_title: str = ""
    brief_requested_title: str = ""
    brief_cache: OrderedDict[str, str] = field(default_factory=OrderedDict)
    brief_requested_titles: OrderedDict[str, None] = field(default_factory=OrderedDict)
    paused: bool = False
    silent_streak: int = 0
    active_chunks: int = 0
    last_reaction_at: float = 0.0
    last_user_turn_at: float = 0.0
    last_eval_at: float = 0.0
    unseen_chars: int = 0
    recent_reactions: deque[str] = field(default_factory=lambda: deque(maxlen=6))
    recent_hooks: deque[str] = field(default_factory=lambda: deque(maxlen=6))
    recent_tones: deque[str] = field(default_factory=lambda: deque(maxlen=4))
    evaluating: bool = False

    def reset(self) -> None:
        self.entries.clear()
        self.heard.clear()
        self.recent_frames.clear()
        self.latest_image = None
        self.latest_title = ""
        self.spoken_match = ""
        self.is_live = False
        self.detected_lang = ""
        self.brief = ""
        self.brief_title = ""
        self.brief_requested_title = ""
        self.brief_cache.clear()
        self.brief_requested_titles.clear()
        self.paused = False
        self.silent_streak = 0
        self.active_chunks = 0
        self.unseen_chars = 0
        self.recent_hooks.clear()
        self.evaluating = False

    def _cache_brief(self, norm_title: str, clean_text: str) -> None:
        key = norm_title.casefold()
        if not key or not clean_text:
            return
        self.brief_cache[key] = clean_text
        self.brief_cache.move_to_end(key)
        while len(self.brief_cache) > 16:
            self.brief_cache.popitem(last=False)

    def _mark_brief_requested(self, norm_title: str) -> None:
        key = norm_title.casefold()
        if not key:
            return
        self.brief_requested_titles[key] = None
        self.brief_requested_titles.move_to_end(key)
        while len(self.brief_requested_titles) > 32:
            self.brief_requested_titles.popitem(last=False)

    def set_brief(self, title: str, text: str) -> bool:
        """Stores a background match/video brief (always caching by title) if it matches the active video."""
        clean_text = " ".join((text or "").split()).strip()[:900]
        if not clean_text:
            return False
        norm = _normalize_title(title)
        if norm:
            self._cache_brief(norm, clean_text)
        matches_spoken = bool(self.spoken_match and norm and not _titles_differ(self.spoken_match, norm))
        if not matches_spoken and self.latest_title and norm and _titles_differ(self.latest_title, norm):
            return False
        self.brief = clean_text
        self.brief_title = norm or self.spoken_match or self.latest_title
        return True

    def should_request_brief(self, title: str = "", today: date | None = None) -> tuple[str, str] | None:
        """Returns (norm_title, query) once per sports/event video per session (with LRU cache)."""
        norm = _normalize_title(title or self.latest_title)
        if not norm:
            return None
        key = norm.casefold()
        if key in self.brief_cache:
            if not self.brief and (not self.latest_title or not _titles_differ(self.latest_title, norm)):
                self.brief = self.brief_cache[key]
                self.brief_title = norm
            return None
        if (
            norm == self.brief_requested_title
            or norm == self.brief_title
            or key in self.brief_requested_titles
        ):
            return None
        query = build_brief_query(norm, today=today)
        if not query:
            return None
        self.is_live = is_live_sports_title(norm)
        self.brief_requested_title = norm
        self._mark_brief_requested(norm)
        return norm, query

    def apply_spoken_match(self, text: str, today: date | None = None) -> tuple[str, str] | None:
        """Captures match teams from user speech (for generic stream titles like 'Viaplay'/'VLC')."""
        if not self.enabled:
            return None
        extracted = extract_spoken_match(text)
        if not extracted:
            return None
        match_label, live = extracted
        if self.brief_requested_title and not _titles_differ(self.brief_requested_title, match_label):
            return None
        if self.brief_title and not _titles_differ(self.brief_title, match_label):
            return None
        query = build_brief_query(match_label, live=live, today=today)
        if not query:
            return None
        self.spoken_match = match_label
        self.is_live = live
        self.brief_requested_title = match_label
        return match_label, query

    def asr_prompt(self, title: str = "") -> str:
        """Builds a short Whisper initial_prompt with video title and player/team names from brief."""
        parts: list[str] = []
        t = language.pattern("video.site").sub("", _normalize_title(title or self.latest_title)).strip()
        if t:
            parts.append(t[:100])
        if self.spoken_match and self.spoken_match.casefold() not in t.casefold():
            parts.append(self.spoken_match[:80])
        if self.brief:
            # Extract proper names (Latin or capitalized words) from the brief to bias Whisper
            names = list(dict.fromkeys(re.findall(r"\b[A-ZА-ЯЁ][a-zа-яёA-Za-z'-]{2,}\b", self.brief)))
            if names:
                parts.append(", ".join(names[:18]))
        return ". ".join(parts)[:220]

    def search_context(self, now: float | None = None) -> str:
        """Short video context passed to ask_claude.look_up() when user asks about the video."""
        if not self.enabled:
            return ""
        clean_title = language.pattern("video.site").sub("", self.latest_title).strip()
        heard = " ".join(e.transcript for e in self.lately_heard(HEARD_CHARS_FOR_SEARCH, now))
        if not clean_title and not self.spoken_match and not heard:
            return ""
        parts: list[str] = []
        if clean_title:
            parts.append(language.note("video.title", title=clean_title))
        if self.spoken_match and self.spoken_match.casefold() not in clean_title.casefold():
            parts.append(language.note("video.match", match=self.spoken_match))
        if self.is_live:
            parts.append(language.note("video.on-air"))
        if self.brief:
            parts.append(language.note("video.brief", brief=self.brief[:350]))
        if heard:
            parts.append(language.note("video.heard-for-search", text=heard))
        return " ".join(parts)

    def add_frames(self, frames: list[dict[str, Any]] | None, now: float) -> None:
        """Stores recent timestamped frames (newest last) for multi-frame episode understanding."""
        if not frames:
            return
        for item in frames:
            if not isinstance(item, dict):
                continue
            img = item.get("image")
            if not isinstance(img, str) or not img:
                continue
            if not img.startswith("data:"):
                img = f"data:image/jpeg;base64,{img}"
            dt = float(item.get("dtSec") or 0.0)
            frame_ts = now - max(0.0, dt)
            self.recent_frames.append(WatchFrame(ts=frame_ts, image=img))

    def episode_images(self, max_frames: int = 3, max_age_s: float = 12.0, now: float | None = None) -> list[dict[str, Any]]:
        """Returns up to `max_frames` chronological JPEG dicts (oldest -> newest) for multi-frame VLM input."""
        t = now if now is not None else time.monotonic()
        fresh = [f for f in self.recent_frames if (t - f.ts) <= max_age_s]
        if not fresh and self.latest_image:
            return [{"source": "screen", "data": self.latest_image, "mime_type": "image/jpeg"}]
        selected = fresh[-max_frames:]
        return [{"source": "screen", "data": f.image, "mime_type": "image/jpeg"} for f in selected]

    def set_enabled(self, on: bool) -> None:
        if on == self.enabled:
            return
        self.enabled = on
        self.reset()
        if on:
            now = time.monotonic()
            # Short warm-up (~14s) so she settles into the video before first check
            self.last_reaction_at = now - (REACTION_COOLDOWN_S - 14.0)
            self.last_eval_at = now - (EVAL_INTERVAL_S - 8.0)

    def mark_user_turn(self, now: float | None = None) -> None:
        self.last_user_turn_at = now if now is not None else time.monotonic()

    def mark_silent(self) -> None:
        """Called when a silent audio chunk arrives; clears stale pre-pause buffer after prolonged silence."""
        self.paused = True
        self.silent_streak += 1
        if self.silent_streak >= PAUSE_CLEAR_CHUNKS:
            self.entries.clear()
            self.recent_frames.clear()
            self.latest_image = None
            self.unseen_chars = 0
            self.active_chunks = 0

    def mark_reaction_started(self, now: float | None = None) -> None:
        """Reserves cooldown when triggering a reaction without polluting recent_reactions with raw hooks."""
        t = now if now is not None else time.monotonic()
        self.last_reaction_at = t
        self.unseen_chars = 0

    def record_reaction(self, reply_text: str, tone: str = "", now: float | None = None) -> None:
        t = now if now is not None else time.monotonic()
        self.last_reaction_at = t
        self.unseen_chars = 0
        clean = " ".join((reply_text or "").split()).strip()
        if clean:
            self.recent_reactions.append(clean[:180])
        if tone and tone != "none":
            self.recent_tones.append(tone)

    def sarcasm_streak(self) -> bool:
        return (
            len(self.recent_tones) >= 2
            and self.recent_tones[-1] == "sarcasm"
            and self.recent_tones[-2] == "sarcasm"
        )

    def add_chunk(
        self,
        transcript: str,
        image: str | None = None,
        app: str = "",
        title: str = "",
        now: float | None = None,
        frames: list[dict[str, Any]] | None = None,
        from_whisper: bool = False,
    ) -> bool:
        """Adds a transcribed audio chunk. Returns True if a video/title switch cleared previous context."""
        t = now if now is not None else time.monotonic()
        self.paused = False
        self.silent_streak = 0
        video_switched = False

        # Ignore focus switches to non-media apps (e.g. Mail, Finder) while a media app video is active
        ignore_non_media_focus = bool(
            app and not _is_media_app(app) and self.latest_app and _is_media_app(self.latest_app)
        )
        norm_title = "" if ignore_non_media_focus else _normalize_title(title)
        if norm_title:
            if self.latest_title and _titles_differ(self.latest_title, norm_title):
                self.entries.clear()
                self.heard.clear()
                self.recent_frames.clear()
                self.unseen_chars = 0
                self.active_chunks = 0
                self.recent_hooks.clear()
                self.spoken_match = ""
                self.is_live = False
                self.detected_lang = ""
                cached_brief = self.brief_cache.get(norm_title.casefold(), "")
                self.brief = cached_brief
                self.brief_title = norm_title if cached_brief else ""
                self.brief_requested_title = norm_title if (cached_brief or norm_title.casefold() in self.brief_requested_titles) else ""
                video_switched = True
            self.latest_title = norm_title

        self.active_chunks += 1
        if frames:
            self.add_frames(frames, t)
        if image:
            self.latest_image = image
            if not frames:
                self.recent_frames.append(WatchFrame(ts=t, image=image))
        elif self.recent_frames:
            self.latest_image = self.recent_frames[-1].image
        if app and not ignore_non_media_focus:
            self.latest_app = app
        cleaned = _clean_transcript(transcript, from_whisper=from_whisper)
        if cleaned:
            entry = WatchEntry(ts=t, app=app or self.latest_app, transcript=cleaned)
            self.entries.append(entry)
            self.heard.append(entry)
            self.unseen_chars += len(cleaned)
        self._prune(t)
        return video_switched

    def _prune(self, now: float) -> None:
        while self.entries and (now - self.entries[0].ts) > WINDOW_SECONDS:
            self.entries.popleft()

    def split_timeline(self, now: float | None = None) -> tuple[str, str]:
        """Returns (background_text, fresh_text) split at FRESH_WINDOW_SECONDS."""
        t = now if now is not None else time.monotonic()
        self._prune(t)
        if not self.entries:
            return "", ""
        bg_lines: list[str] = []
        fresh_lines: list[str] = []
        for e in self.entries:
            ago = max(0, int(round(t - e.ts)))
            line = language.note("video.heard", seconds=ago, text=e.transcript)
            if (t - e.ts) <= FRESH_WINDOW_SECONDS:
                fresh_lines.append(line)
            else:
                bg_lines.append(line)
        return "\n".join(bg_lines), "\n".join(fresh_lines)

    def has_fresh_speech(self, now: float | None = None) -> bool:
        t = now if now is not None else time.monotonic()
        self._prune(t)
        return any((t - e.ts) <= FRESH_WINDOW_SECONDS for e in self.entries)

    def timeline_text(self, now: float | None = None) -> str:
        t = now if now is not None else time.monotonic()
        self._prune(t)
        if not self.entries:
            return ""
        lines = []
        for e in self.entries:
            ago = max(0, int(round(t - e.ts)))
            lines.append(language.note("video.heard", seconds=ago, text=e.transcript))
        return "\n".join(lines)

    def lately_heard(self, chars: int, now: float | None = None) -> list[WatchEntry]:
        """The last words of this video, old to new, also from before a pause."""
        t = now if now is not None else time.monotonic()
        chosen: list[WatchEntry] = []
        for entry in reversed(self.heard):
            chars -= len(entry.transcript)
            if chars < 0 or (t - entry.ts) > HEARD_SECONDS:
                break
            chosen.append(entry)
        return chosen[::-1]

    def _source_label(self) -> str:
        if self.latest_app and self.latest_title:
            return f" ({self.latest_app}: {self.latest_title})"
        if self.latest_title:
            return f" ({self.latest_title})"
        if self.latest_app:
            return f" ({self.latest_app})"
        return ""

    def context_note(self, now: float | None = None) -> str:
        """Context injected into her regular turn when the user speaks while watching."""
        if not self.enabled:
            return ""
        t = now if now is not None else time.monotonic()
        heard = self.lately_heard(HEARD_CHARS, t)
        timeline = "\n".join(
            language.note("video.heard", seconds=max(0, int(round(t - e.ts))), text=e.transcript) for e in heard
        )
        src = self._source_label()
        brief_block = (
            "\n" + language.note("video.brief-for-answer", brief=self.brief) + "\n"
            if self.brief
            else ""
        )
        factual_rule = language.note("video.only-facts")
        if not timeline:
            return language.note("video.silent", source=src, brief=brief_block, rule=factual_rule)
        return language.note("video.spoken", source=src, timeline=timeline, brief=brief_block, rule=factual_rule)

    def ready_to_evaluate(self, now: float | None = None) -> bool:
        t = now if now is not None else time.monotonic()
        if not self.enabled or self.paused or self.evaluating:
            return False
        if (t - self.last_reaction_at) < REACTION_COOLDOWN_S:
            return False
        if (t - self.last_user_turn_at) < USER_SILENCE_BEFORE_REACT_S:
            return False
        if (t - self.last_eval_at) < EVAL_INTERVAL_S:
            return False
        has_enough_speech = (
            self.unseen_chars >= MIN_NEW_TRANSCRIPT_CHARS and self.has_fresh_speech(t)
        )
        has_visual_due = (
            bool(self.latest_image)
            and self.active_chunks >= 2
            and (t - self.last_reaction_at) >= VISUAL_ONLY_COOLDOWN_S
        )
        return has_enough_speech or has_visual_due


async def judge_reaction(
    session: WatchSession,
    post_chat: Callable[..., Awaitable[str]] | None = None,
    now: float | None = None,
) -> tuple[bool, str, str]:
    """Asks local gemma4:12b whether the current video moment deserves a live reaction."""
    bg, fresh = session.split_timeline(now)
    ep_imgs = session.episode_images(max_frames=3, now=now)
    raw_imgs = [r for r in (_strip_data_url(item.get("data")) for item in ep_imgs) if r]
    if not fresh and not (raw_imgs and session.active_chunks >= 2):
        return False, "", "none"

    parts = []
    if session.latest_app:
        parts.append(language.note("video.judge.program", program=session.latest_app))
    if session.latest_title:
        parts.append(language.note("video.judge.title", title=session.latest_title))
    if session.brief:
        parts.append(language.note("video.judge.brief", brief=session.brief[:500]))
    if len(raw_imgs) > 1:
        parts.append(language.note("video.judge.frames", count=len(raw_imgs)))
    if bg:
        parts.append(language.note("video.judge.before", text=bg))
    if fresh:
        parts.append(language.note("video.judge.now", text=fresh))
    else:
        parts.append(language.note("video.judge.silence"))
    if session.recent_reactions:
        parts.append(
            language.note("video.judge.said") + "\n- "
            + "\n- ".join(session.recent_reactions)
        )
    if session.sarcasm_streak():
        parts.append(language.note("video.judge.other-tone"))

    user_msg: dict[str, Any] = {"role": "user", "content": "\n\n".join(parts)}
    if raw_imgs:
        user_msg["images"] = raw_imgs

    caller = post_chat or memory._post_chat
    try:
        raw = await asyncio.wait_for(
            caller(
                messages=[
                    {"role": "system", "content": language.prompt("video-judge")},
                    user_msg,
                ],
                num_predict=160,
                temperature=0.3,
                format=REACT_SCHEMA,
            ),
            18.0,
        )
        parsed = json.loads(raw)
        react = bool(parsed.get("react"))
        hook = str(parsed.get("hook") or "").strip()
        tone = str(parsed.get("tone") or "none").strip()
        if not react or not hook:
            return False, "", "none"
        if _is_repeat_hook(hook, session.recent_reactions) or _is_repeat_hook(hook, session.recent_hooks):
            logger.bind(private=True).info(f"Watch Together suppressed repeat hook: {hook[:80]!r}")
            return False, "", "none"
        session.recent_hooks.append(hook[:180])
        return True, hook, tone
    except Exception as e:
        logger.warning(f"Watch Together judge error: {e}")
        return False, "", "none"


def build_reaction_prompt(
    session: WatchSession,
    hook: str,
    tone: str,
    now: float | None = None,
) -> str:
    tones = language.note("video.tones")

    bg, fresh = session.split_timeline(now)
    title_part = f" («{session.latest_title}»)" if session.latest_title else ""
    context_parts: list[str] = []
    if bg:
        context_parts.append(language.note("video.remark.before", text=bg))
    if fresh:
        context_parts.append(language.note("video.remark.now", text=fresh))
    context_block = ("\n" + "\n\n".join(context_parts) + "\n") if context_parts else ""

    return language.note(
        "video.remark.ask",
        title=title_part,
        moment=hook,
        context=context_block,
        how=tones.get(tone, tones["other"]),
    )
