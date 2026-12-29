/** When she may tell about new messages and letters, and how far she has got with them. */
import { AWAY_SECONDS } from './proactive.ts';

/** Nobody has spoken for this long: the talk is over, or its question is answered */
const SILENCE_MS = 15_000;
/** In a lively chat not every message */
const BETWEEN_MS = 60_000;
/** The server thinks about a batch. Longer means it is an old one or something broke */
const JUDGING_MS = 180_000;
/** What was judged and could not be told for so long is fetched again: the person may have read it */
const STALE_MS = 120_000;
const LATER_MS = 60_000;

export function mayTellNews(now: {
  enabled: boolean; state: string; waiting: boolean; silentMs: number; userIdleSeconds: number; busy: boolean;
}): boolean {
  return now.enabled && now.state === 'idle' && !now.waiting && !now.busy
    && now.silentMs >= SILENCE_MS && now.userIdleSeconds < AWAY_SECONDS;
}

type Stage = 'none' | 'judging' | 'ready' | 'telling';

export class NewsDesk {
  private stage: Stage = 'none';
  private batch = 0;
  private since = 0;
  /** Not before this */
  private notBefore = -Infinity;

  /** What to do at a good moment */
  next(now: number): 'fetch' | 'tell' | undefined {
    if (this.stage === 'judging' && now - this.since > JUDGING_MS) this.later(now);
    if (this.stage === 'ready' && now - this.since > STALE_MS) this.stage = 'none';
    if (this.stage === 'ready') return 'tell';
    return this.stage === 'none' && now >= this.notBefore ? 'fetch' : undefined;
  }

  sent(batch: number, now: number) {
    Object.assign(this, { stage: 'judging', batch, since: now });
  }

  /** The server's answer. Returns true if nothing is worth telling and the batch is done with */
  judged(batch: number, worth: number, later: boolean, now: number): boolean {
    if (this.stage !== 'judging' || batch !== this.batch) return false;
    if (later) this.later(now);
    else this.stage = worth ? 'ready' : 'none';
    this.since = now;
    return !later && !worth;
  }

  telling() {
    this.stage = 'telling';
  }

  /** Follows the talk. Returns the batch when its first word sounds: only then it is told */
  state(state: string, now: number): number | undefined {
    if (state === 'offline') this.reset(); // the server has forgotten what it was given
    if (this.stage !== 'telling' || state === 'thinking') return undefined;
    this.later(now);
    if (state !== 'speaking') return undefined; // interrupted before the first word: it comes again
    this.notBefore = now + BETWEEN_MS;
    return this.batch;
  }

  reset() {
    this.stage = 'none';
  }

  private later(now: number) {
    this.stage = 'none';
    this.notBefore = now + LATER_MS;
  }
}
