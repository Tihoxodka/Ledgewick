"""Everything one connected app talks with: settings, ears, voice, the agent and its state."""

from typing import Awaitable, Callable

from loguru import logger

from . import characters, kitchen, language
from .agent.agent import Agent
from .agent.llm import OllamaLLM
from .asr import SpeechRecognizer
from .characters import Character
from .config import Config, Person, TTSConfig
from .emotions import KEYWORDS
from .long_term_memory import load_memory
from .news import Desk
from .pictures.looks import Album, for_character
from .pictures.studio import studio
from .tts.base import LazyVoice, Voice
from .watch_together import WatchSession

INCOGNITO_TEMPERATURE = 1.05

def _load_voice(config: TTSConfig, speaker: str) -> Voice:
    if config.engine == "kokoro":
        from .tts.kokoro import KokoroVoice as TheVoice
    else:
        from .tts.silero import SileroVoice as TheVoice  # PyTorch takes seconds to load
    try:
        return TheVoice(config.model_path, speaker or config.speaker)
    except ValueError as e:  # the character has a voice of another language
        if not speaker:
            raise
        logger.warning(e)
        return TheVoice(config.model_path, config.speaker)


class ServiceContext:
    def __init__(self):
        self.config: Config | None = None
        self.character: Character | None = None
        self.asr_engine: SpeechRecognizer | None = None
        self.tts_engine: Voice | None = None
        self.agent_engine: Agent | None = None

        self.send_text: Callable[[str], Awaitable[None]] | None = None
        self.client_uid = ""
        self.history_uid = ""

        self.unrestricted = False  # incognito
        self.talked_about_screen = False  # in the previous phrase
        self.claude = "off"  # whether the app may ask: off, on or saving
        self.claude_provider = "claude"
        self.instead: ServiceContext | None = None  # a lesson instead of the usual talk
        self.teacher = None  # set in the context of a lesson
        self.local_tts = False  # the app speaks by itself
        self.mac_tools_status: dict = {}
        self.mac_recent_summary = ""
        self.mac_recent_facts = ""
        self.mac_recent_at = 0.0
        self.mac_asked_at: float | None = None
        self.mac_search_context = ""
        self.news = Desk()  # new messages and letters
        self.watch_session = WatchSession()
        self.last_picture: tuple[str, str, float] | None = None  # what was drawn, and when
        self.album: Album | None = None  # what the companion wears in this incognito talk

    def load(self, config: Config, character: Character) -> None:
        """Start the models. Done once, when the server starts."""
        self.config = config
        self.asr_engine = SpeechRecognizer(**config.asr_config.model_dump())
        self.agent_engine = Agent(
            llm=OllamaLLM(**config.llm_config.model_dump()),
            faster_first_response=config.faster_first_response,
        )
        studio.open(self.agent_engine._llm)
        self.use(character, config.person)

    def use(self, character: Character, person: Person) -> None:
        """Who talks and with whom. The next app to connect gets it."""
        characters.use_character(character)
        self.character = character
        self.config = self.config.model_copy(update={"person": person})
        voice = self.config.tts_config
        if character.gender == language.MALE and voice.speaker_male:
            voice = voice.model_copy(update={"speaker": voice.speaker_male})
        self.tts_engine = LazyVoice(lambda: _load_voice(voice, character.speaker))
        self._set_persona()

    def for_client(
        self, send_text: Callable[[str], Awaitable[None]], client_uid: str
    ) -> "ServiceContext":
        """The same models and settings with a state of its own."""
        client = ServiceContext()
        client.config = self.config
        client.character = self.character
        client.asr_engine = self.asr_engine
        client.tts_engine = self.tts_engine
        client.agent_engine = self.agent_engine
        client.send_text = send_text
        client.client_uid = client_uid
        return client

    def take_over(self) -> None:
        """The person talks here again after another app: the one model gets the mode and the kept talk of this one."""
        self._apply_profile_temperature(self.unrestricted)
        self._set_persona()
        self.agent_engine.set_memory_from_history(self.character.id, self.history_uid)

    async def reload_memory(self) -> None:
        """Bring facts and the current talk into the prompt as they are in the database."""
        self._set_persona()
        if not self.unrestricted:
            self.agent_engine.set_memory_from_history(
                self.character.id, self.history_uid
            )

    def _set_persona(self) -> None:
        persona = self.character.text(self.unrestricted)
        self.agent_engine.set_system(
            self.construct_system_prompt(persona + load_memory(self.character.id) + for_character(self))
        )

    def persona_changed(self) -> None:
        """The companion has other clothes on in pictures."""
        self._set_persona()

    def _apply_profile_temperature(self, unrestricted: bool) -> None:
        """The model stays the same, so nothing is loaded or unloaded."""
        own = unrestricted and self.character.incognito.strip()
        self.agent_engine._llm.temperature = (
            INCOGNITO_TEMPERATURE if own else self.config.llm_config.temperature
        )

    def _clear_incognito_ephemeral(self) -> None:
        """Nothing of an incognito talk may be left for the usual one."""
        self.mac_recent_summary = ""
        self.mac_recent_facts = ""
        self.mac_recent_at = 0.0
        self.mac_asked_at: float | None = None
        self.mac_search_context = ""
        self.talked_about_screen = False
        self.last_search_answered_at = 0.0
        self.read_aloud = None
        self.watch_session.recent_reactions.clear()
        self.watch_session.recent_hooks.clear()
        self.watch_session.recent_tones.clear()
        self.watch_session.entries.clear()
        self.watch_session.heard.clear()
        self.last_picture = self.album = None

    async def apply_session_profile(self, unrestricted: bool) -> bool:
        """Turn incognito on or off. True: it was the other way before."""
        flag, was_unrestricted = bool(unrestricted), self.unrestricted
        if flag != was_unrestricted:  # neither goes into incognito nor comes out of it
            self.news.stop()
            self.news = Desk()
            kitchen.clear()
        self.unrestricted = flag
        if was_unrestricted and not flag:
            studio.cancel(self.client_uid)
            self.last_picture = self.album = None
        if self.character and self.agent_engine:
            self._apply_profile_temperature(flag)
            self._set_persona()
        if was_unrestricted and not flag:
            if self.agent_engine:
                self.agent_engine.set_memory_from_history(
                    self.character.id, self.history_uid
                )
            self._clear_incognito_ephemeral()
        return flag != was_unrestricted

    @staticmethod
    def construct_system_prompt(persona: str) -> str:
        """The character with what every character has to know."""
        prompt = f"{persona}{language.prompt('expressions', keywords=KEYWORDS)}\n"
        logger.debug(f"System prompt:\n{prompt}")
        return prompt
