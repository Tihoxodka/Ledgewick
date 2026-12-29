"""The English voice Kokoro, on the processor through sherpa-onnx."""

import threading

import sherpa_onnx
import soundfile as sf
from loguru import logger

from .. import language
from .base import Voice

# The voices of kokoro-multi-lang-v1_0 that speak English: a is American, b is British, the second letter is the gender
SPEAKERS = {
    name: id
    for id, name in enumerate(
        "af_alloy af_aoede af_bella af_heart af_jessica af_kore af_nicole af_nova af_river af_sarah af_sky "
        "am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa "
        "bf_alice bf_emma bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis".split()
    )
}


class KokoroVoice(Voice):
    def __init__(self, model_path: str, speaker: str):
        logger.info(f"Loading Kokoro: {model_path}")
        if speaker not in SPEAKERS:
            raise ValueError(f"Unknown Kokoro speaker '{speaker}', use one of {[*SPEAKERS]}")
        self.speaker = SPEAKERS[speaker]
        model = sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=f"{model_path}/model.onnx",
            voices=f"{model_path}/voices.bin",
            tokens=f"{model_path}/tokens.txt",
            data_dir=f"{model_path}/espeak-ng-data",
            dict_dir=f"{model_path}/dict",
            lexicon=f"{model_path}/lexicon-{'gb' if speaker[0] == 'b' else 'us'}-en.txt,{model_path}/lexicon-zh.txt",
        )
        self.model = sherpa_onnx.OfflineTts(
            sherpa_onnx.OfflineTtsConfig(
                model=sherpa_onnx.OfflineTtsModelConfig(kokoro=model, num_threads=8, provider="cpu"), max_num_sentences=1
            )
        )
        # Sentences are synthesized from several threads, the model is shared
        self._lock = threading.Lock()
        self._synthesize(f"{language.note('hello')}!")  # the first call is slow, do it at startup

    def _synthesize(self, text: str):
        with self._lock:
            return self.model.generate(language.rules().say_numbers(text), sid=self.speaker, speed=1.0)

    def generate_audio(self, text: str, name: str = "temp") -> str | None:
        if not any(c.isalnum() for c in text):  # nothing to pronounce ("...")
            return None
        said = self._synthesize(text)
        if not len(said.samples):
            logger.error("Kokoro was unable to generate audio")
            return None
        file_name = self.file_for(name)
        sf.write(file_name, said.samples, said.sample_rate)
        return file_name
