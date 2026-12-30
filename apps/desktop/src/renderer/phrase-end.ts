/**
 * When a spoken phrase is over. After a short silence its words are looked at: the recognizer puts a full stop or a
 * question mark after a finished thought and nothing after "set a timer for". A finished phrase is sent at once, a
 * broken off one waits longer. Without words, or when they are late, the usual silence decides.
 */
import { mergeVoiceAudio } from './conversation.ts';

/** Silence after which the microphone gives the sound away and the words are looked at */
export const SHORT_PAUSE_MS = 800;
/** Silence that ends a phrase nothing is known about */
export const USUAL_PAUSE_MS = 1500;
/** Silence that ends a phrase broken off in the middle: the person thinks about how to go on */
export const LONG_PAUSE_MS = 2500;

export function isFinished(words: string): boolean {
  return /[^.…][.?!]["'»”)]*$/.test(words.trim()); // three dots are a thought that hangs
}

interface Hooks {
  /** The words of the phrase so far. null: not known */
  words(audio: Float32Array): Promise<string | null>;
  /** The phrase is over. false: the person has gone on speaking meanwhile and nothing was sent, see `still` */
  send(audio: Float32Array, words: string | null, still: () => boolean): Promise<boolean>;
}

export class PhraseEnd {
  private hooks: Hooks;
  /** What has been said and not sent yet */
  private held?: Float32Array;
  private timer?: ReturnType<typeof setTimeout>;
  /** Another number: what was begun for the earlier silence does not count any more */
  private turn = 0;

  constructor(hooks: Hooks) {
    this.hooks = hooks;
  }

  /** A sound like speech: the silence is over, or it was only a noise and `noise` follows */
  sound() {
    this.turn++;
    clearTimeout(this.timer);
  }

  /** The sound was too short for speech: the silence is counted anew */
  noise() {
    if (this.held) this.wait(++this.turn, null, USUAL_PAUSE_MS);
  }

  /** SHORT_PAUSE_MS of silence after a piece of speech */
  async silence(audio: Float32Array) {
    const turn = ++this.turn;
    this.held = this.held ? mergeVoiceAudio(this.held, audio) : audio;
    const began = Date.now();
    this.wait(turn, null, USUAL_PAUSE_MS - SHORT_PAUSE_MS);
    const words = await this.hooks.words(this.held).catch(() => null);
    if (turn !== this.turn || !words) return;
    if (isFinished(words)) this.finish(words);
    else this.wait(turn, words, LONG_PAUSE_MS - SHORT_PAUSE_MS - (Date.now() - began));
  }

  /** The microphone was switched off, or the mode is another one */
  reset() {
    this.sound();
    this.held = undefined;
  }

  private wait(turn: number, words: string | null, ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (turn === this.turn) this.finish(words); }, ms);
  }

  private finish(words: string | null) {
    clearTimeout(this.timer);
    const turn = ++this.turn; // words that come later are not needed
    void this.hooks.send(this.held!, words, () => turn === this.turn).then((sent) => {
      if (sent) this.held = undefined;
    });
  }
}
