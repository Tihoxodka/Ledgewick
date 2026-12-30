import { MicVAD } from '@ricky0123/vad-web';

interface Hooks {
  onStart(): void;
  /** The first sound of what may be speech, a third of a second before onStart */
  onSound(): void;
  /** It was too short for speech */
  onNoise(): void;
  onEnd(audio: Float32Array): void;
}

/** Switches the microphone on and off; the switches run strictly one after another. */
export class Mic {
  private vad?: MicVAD;
  private last: Promise<void> = Promise.resolve();
  private hooks: Hooks;

  constructor(hooks: Hooks) {
    this.hooks = hooks;
  }

  /** Starts the microphone again if it was on: the sound settings may have changed */
  set(on: boolean, headphones: boolean, pauseMs: number): Promise<void> {
    const next = this.last.then(() => this.apply(on, headphones, pauseMs));
    this.last = next.catch(() => {});
    return next;
  }

  private async apply(on: boolean, headphones: boolean, pauseMs: number) {
    await this.vad?.destroy();
    this.vad = undefined;
    if (!on) return;
    // Echo cancellation keeps the character from hearing itself through the speakers, but while it speaks it also
    // swallows the beginning of the user's phrase. With headphones it is not needed.
    const getStream = () => navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: !headphones, noiseSuppression: true, autoGainControl: true },
    });
    const base = new URL('./vad/', document.baseURI).href;
    this.vad = await MicVAD.new({
      getStream,
      model: 'v5',
      baseAssetPath: base,
      onnxWASMBasePath: base,
      // Without headphones the threshold and the shortest speech are raised, so that the character's voice from the
      // speakers does not interrupt itself
      positiveSpeechThreshold: headphones ? 0.58 : 0.68,
      negativeSpeechThreshold: headphones ? 0.40 : 0.48,
      minSpeechMs: headphones ? 350 : 420,
      redemptionMs: pauseMs, // after a pause this long the sound is given away
      preSpeechPadMs: 600,
      onSpeechStart: () => this.hooks.onSound(),
      onVADMisfire: () => this.hooks.onNoise(),
      onSpeechRealStart: () => this.hooks.onStart(),
      onSpeechEnd: (audio) => this.hooks.onEnd(audio),
    });
  }
}
