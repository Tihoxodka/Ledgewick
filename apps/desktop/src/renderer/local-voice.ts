/** The voice on the Mac: a sentence is prepared in advance and sounds in pieces as soon as its turn comes. */
import type { Api, Mode, SpeechPart, SpeechRequest } from '../settings.ts';
import type { PcmChunk, Voice } from './voice.ts';

export interface PreparedVoice {
  /** Plays to the end. onFirstAudio: the sound has begun. If the voice failed, ends silently */
  play(onFirstAudio: () => void): Promise<void>;
}

type Result = Extract<SpeechPart, { done: true }>;

export class LocalVoice {
  private api: Pick<Api, 'speak' | 'onSpeech'>;
  private voice: Pick<Voice, 'play' | 'beginStream'>;
  private nextId = 1;
  private listeners = new Map<number, (part: SpeechPart) => void>();

  constructor(api: Pick<Api, 'speak' | 'onSpeech'>, voice: Pick<Voice, 'play' | 'beginStream'>) {
    this.api = api;
    this.voice = voice;
    api.onSpeech((part) => this.listeners.get(part.id)?.(part));
  }

  prepare(text: string, mode: Mode, emotion?: string): PreparedVoice {
    const early: PcmChunk[] = [];
    let take = (chunk: PcmChunk) => { early.push(chunk); };
    let playing = false;
    const result = this.request({ text, mode, emotion }, (chunk) => take(chunk)).then((made) => {
      if (!made.runaway || playing) return made;
      early.length = 0; // rambled on, but nothing has sounded yet: let it try again
      return this.request({ text, mode, emotion, whole: true });
    });
    return {
      play: async (onFirstAudio) => {
        playing = true;
        const stream = this.voice.beginStream(); // before the first piece: after stop() a late one must not sound
        let heard = false;
        take = (chunk) => {
          if (!heard) onFirstAudio();
          heard = true;
          stream.push(chunk);
        };
        for (const chunk of early.splice(0)) take(chunk);
        const { audio } = await result;
        await stream.finish();
        if (heard || !audio || stream.stopped()) return;
        onFirstAudio();
        await this.voice.play(audio);
      },
    };
  }

  private request(phrase: Omit<SpeechRequest, 'id'>, onChunk: (chunk: PcmChunk) => void = () => {}): Promise<Result> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.listeners.set(id, (part) => {
        if (!('done' in part)) return onChunk(part);
        this.listeners.delete(id);
        resolve(part);
      });
      this.api.speak({ id, ...phrase });
    });
  }
}
