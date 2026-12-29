const MINUTE = 60_000;
/** Nobody is at the computer: there is no one to talk to, and the server may fall asleep */
export const AWAY_SECONDS = 120;

interface Moment {
  enabled: boolean;
  state: string;
  silentMs: number;
  userIdleSeconds: number;
  /** A call or a full-screen program */
  busy: boolean;
}

const quietMoment = (s: Moment) => s.enabled && s.state === 'idle' && !s.busy && s.userIdleSeconds < AWAY_SECONDS;

/** Whether it is time to speak first. */
export function shouldSpeakUp(s: Moment & { pauseMinutes: number }): boolean {
  return quietMoment(s) && s.silentMs >= s.pauseMinutes * MINUTE;
}

/**
 * Whether a tease is possible now. The silence is shared with speaking first: a tease delays that line, and the other
 * way round.
 */
export function shouldTease(s: Moment & { waiting: boolean; sinceTeaseMs: number }): boolean {
  return quietMoment(s) && !s.waiting && s.silentMs >= 3 * MINUTE && s.sinceTeaseMs >= 20 * MINUTE;
}

/** The occasion: opened a program, has sat in one for long, jumps between several */
export interface Cue { kind: 'switch' | 'long' | 'hop'; apps: string[] }

const SETTLED_MS = MINUTE;
const SWITCH_FRESH_MS = 5 * MINUTE;
const LONG_MS = 45 * MINUTE;
const HOP_WINDOW_MS = 3 * MINUTE;
const HOPS = 8;
/** About one program, and about jumping, not more often than this */
const SAME_AGAIN_MS = 120 * MINUTE;

/** Follows which program is in use and finds an occasion for a tease. */
export class Teaser {
  lastAt = -Infinity;
  private app?: string;
  private since = 0;
  /** Nobody switched to the first program after the start or after coming back */
  private switched = false;
  private hops: { app: string; at: number }[] = [];
  private told = new Map<string, number>();

  /** Left the computer: "has sat for long" is counted anew */
  left() {
    this.app = undefined;
  }

  see(app: string, now: number) {
    if (app === this.app) return;
    this.switched = this.app !== undefined;
    this.app = app;
    this.since = now;
    if (this.switched) this.hops.push({ app, at: now });
  }

  cue(now: number): Cue | undefined {
    if (!this.app) return undefined;
    this.hops = this.hops.filter((h) => now - h.at < HOP_WINDOW_MS);
    const fresh = (key: string) => now - (this.told.get(key) ?? -Infinity) >= SAME_AGAIN_MS;
    if (this.hops.length >= HOPS && fresh('')) {
      return { kind: 'hop', apps: [...new Set(this.hops.map((h) => h.app))].slice(-3) };
    }
    const stayed = now - this.since;
    if (!fresh(this.app)) return undefined;
    if (stayed >= LONG_MS) return { kind: 'long', apps: [this.app] };
    if (this.switched && stayed >= SETTLED_MS && stayed < SWITCH_FRESH_MS) return { kind: 'switch', apps: [this.app] };
    return undefined;
  }

  teased(cue: Cue, now: number) {
    this.lastAt = now;
    this.told.set(cue.kind === 'hop' ? '' : cue.apps[0], now);
  }
}
