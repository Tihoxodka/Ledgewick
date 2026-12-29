/**
 * When to make which movement: by the state of the talk, the mode, emotions and words of a line. The clips are
 * in motions.json.
 */
import { type Key, t } from '../i18n/index.ts';
import type { Mode, State } from '../settings.ts';
import type { Line } from './conversation.ts';

export interface Act {
  clip: string;
  /** The face during the movement, over the emotion of the line */
  face?: string;
}

interface Now {
  /** Time, ms */
  now: number;
  state: State;
  /** Waits for a search answer (Gemini / Claude) */
  waiting: boolean;
  /** Runs a local macOS tool now (holds the notepad or the document) */
  working?: boolean;
  /** How many ms nobody has spoken or touched the computer */
  quietMs: number;
  /** Whether the clip playing now has ended */
  done: boolean;
  /** Sits on the edge of a window: the legs hang, the upper body gestures */
  perched: boolean;
  /** The current mode of the app */
  mode?: Mode;
}

interface Choice extends Act {
  /** Duration in ms for looped clips (one-off ones play until done) */
  ms?: number;
}

const MINUTE = 60_000;
const YAWN_MS = 5 * MINUTE;
const SIT_MS = 10 * MINUTE;
const DOZE_MS = 20 * MINUTE;
/** The server is gone: wait first, the connection may come back */
const OFFLINE_MS = 5000;
/** A quick reply comes before the hand would reach the chin */
const THINK_MS = 800;
/** The shortest pause between emotional gestures during speech */
const GAP_MS = 10_000;
const ACTIVE_GAP_MS = 8_000;

/** How often a movement out of boredom is one of the person's own new ones */
const EXTRA_SHARE = 1 / 3;

const STAND: Act = { clip: 'stand' };
const DARK_STAND: Act = { clip: 'darkStand' };
const TEACHER_STAND: Act = { clip: 'teacherStand' };
const PERCH: Act = { clip: 'sit' };
const THINK: Act = { clip: 'think', face: 'think' };
const SIT: Act = { clip: 'sit', face: 'bored' };
const DOZE: Act = { clip: 'doze' };
const SIT_DOWN: Act = { clip: 'sitDown' };
const STAND_UP: Act = { clip: 'standUp' };

/** Clips with active legs or a turn of 360 degrees: not for sitting on the edge of a window */
const STANDING_ONLY = new Set([
  'showOff', 'modelPose', 'sway',
  'darkStand', 'rumba', 'salsa',
  'teaseSway', 'catwalkIdle', 'catwalkTwist',
]);

/** In a lesson she speaks Swedish too; the words of the person's language are in the pack, words.* in app.json */
const SWEDISH = {
  greeting: 'hej|hejsan|tjena|hallå|god morgon|god dag|god kväll|välkommen|hej då|vi ses',
  unsure: 'vet inte|minns inte|osäker',
  found: 'kom på|hittade',
  refusal: 'nej|inte',
  thanks: 'tack|tusen tack',
  apology: 'förlåt|ursäkta',
  praise: 'bra|jättebra|rätt|perfekt|precis|snyggt|utmärkt|duktig',
  done: 'förstått|klart',
} as const;

type Words = Extract<Key, `words.${string}`> extends `words.${infer Name}` ? Name : never;
const patterns = new Map<string, RegExp>();

/** Whether the text has one of these words: anywhere, or with a pattern before them only at that place */
function has(text: string, name: Words, before = '(?<!\\p{L})'): boolean {
  const words = [t(`words.${name}`), SWEDISH[name as keyof typeof SWEDISH]].filter(Boolean).join('|');
  const source = `${before}(?:${words})(?!\\p{L})`; // \b does not know Cyrillic, so word borders are written out
  let pattern = patterns.get(source);
  if (!pattern) patterns.set(source, pattern = new RegExp(source, 'iu'));
  return pattern.test(text);
}

/** At the start of a line, for a greeting after a short word too: "Oh, hello" */
const greets = (text: string) => has(text, 'greeting', '^(?:\\p{L}{1,2},? )?');
const refuses = (text: string) => has(text, 'refusal', '^');

/** Recognizes a direct request, spoken or typed, to show a movement (turn around, fix the hair, dance and so on) */
export function requestedGesture(text: string): { clip: string; face?: string; ms?: number } | null {
  if (!text) return null;
  if (has(text, 'ask-salsa')) return { clip: 'salsa', face: 'warm', ms: 6500 };
  if (has(text, 'ask-dance')) return { clip: 'rumba', face: 'warm', ms: 6000 };
  if (has(text, 'ask-catwalk')) return { clip: 'catwalkTwist', face: 'warm' };
  if (has(text, 'ask-show-off')) return { clip: 'catwalkTwist', face: 'warm' };
  if (has(text, 'ask-pose')) return { clip: 'modelPose', face: 'warm' };
  if (has(text, 'ask-hair')) return { clip: 'hairFlip', face: 'warm' };
  if (has(text, 'ask-stretch')) return { clip: 'slowStretch', face: 'relaxed' };
  if (has(text, 'ask-kiss')) return { clip: 'blowKiss', face: 'warm' };
  return null;
}

export class Gestures {
  /** Movements that borrow another one: by chance they are taken only if there is nothing else */
  missing = new Set<string>();
  /** New movements of the person: she makes them from time to time by herself */
  extra: string[] = [];
  private random: () => number;
  private shown?: Act = STAND;
  /** asked: the person or the app wants exactly this one now, it is shown without a server too */
  private gesture?: Act & { until: number; asked?: boolean };
  private lastClip = '';
  private lastAt = -Infinity;
  private seated = false;
  private perched = false;
  private mode: Mode = '';
  private unrestricted = false;
  private state: State = 'idle';
  private stateAt = 0;
  private fidgetAt = 0;

  constructor(random = Math.random) {
    this.random = random;
  }

  /** Switches the stance between the usual and incognito mode */
  setUnrestricted(on: boolean, now?: number) {
    if (on === this.unrestricted) return;
    this.unrestricted = on;
    if (now === undefined || this.mode === 'teacher') return;
    if (on) {
      this.trigger({ clip: 'hairFlip', face: 'warm' }, now);
    } else {
      this.trigger({ clip: 'sigh', face: 'warm' }, now);
    }
  }

  /** The mode has changed: adjust the stance at once and make a restrained gesture */
  setMode(mode: Mode, now?: number) {
    if (mode === this.mode) return;
    this.mode = mode;
    if (now === undefined) return;
    if (mode === 'teacher') {
      this.pickStart([
        { clip: 'nodYes', face: 'warm' },
        { clip: 'wave', face: 'warm' },
      ], now);
    } else {
      this.pickStart([
        { clip: 'hairFlip', face: 'warm' },
        { clip: 'sigh', face: 'relaxed' },
      ], now);
    }
  }

  /** A line has begun: is there a gesture that fits it */
  line({ text, emotion, found }: Line, now: number) {
    const { mode } = this;
    // Gestures by the meaning of the phrase (at once, without the GAP_MS pause)
    if (greets(text)) {
      if (mode === 'teacher') {
        this.start({ clip: 'wave' }, now);
      } else {
        this.pickStart([
          { clip: 'wave', face: 'warm' },
          { clip: 'nodYes', face: 'warm' },
          { clip: 'hairFlip', face: 'warm' },
        ], now);
      }
      return;
    }
    if (has(text, 'unsure')) {
      this.start({ clip: 'shrug', face: 'sorry' }, now);
      return;
    }
    if (found || has(text, 'found')) {
      this.start({ clip: 'pointUp', face: 'notice' }, now);
      return;
    }
    if (has(text, 'dance')) {
      this.pickStart([
        { clip: 'salsa', face: 'warm', ms: 5000 },
        { clip: 'rumba', face: 'warm', ms: 5000 },
        { clip: 'catwalkTwist', face: 'warm' },
      ], now);
      return;
    }
    if (has(text, 'show-off')) {
      this.pickStart([
        { clip: 'catwalkTwist', face: 'warm' },
        { clip: 'modelPose', face: 'warm' },
        { clip: 'hairFlip', face: 'warm' },
      ], now);
      return;
    }
    if (has(text, 'thanks')) {
      this.pickStart([{ clip: 'gratitude', face: 'warm' }, { clip: 'nodYes', face: 'warm' }], now);
      return;
    }
    if (has(text, 'apology')) {
      this.pickStart([{ clip: 'sad', face: 'sorry' }, { clip: 'sigh', face: 'sorry' }], now);
      return;
    }
    if (has(text, 'praise')) {
      this.pickStart(mode === 'teacher'
        ? [{ clip: 'approve', face: 'warm' }, { clip: 'nodYes', face: 'warm' }, { clip: 'yes' }]
        : [{ clip: 'approve', face: 'warm' }, { clip: 'nodYes', face: 'warm' }, { clip: 'coolPride', face: 'warm' }], now);
      return;
    }
    if (has(text, 'affection')) {
      this.pickStart([
        { clip: 'blowKiss', face: 'warm' },
        { clip: 'hairFlip', face: 'warm' },
        { clip: 'gratitude', face: 'warm' },
      ], now);
      return;
    }
    if (has(text, 'caring')) {
      this.pickStart([{ clip: 'gratitude', face: 'warm' }, { clip: 'nodYes', face: 'warm' }], now);
      return;
    }
    if (has(text, 'laugh')) {
      this.pickStart([
        { clip: 'giggle', face: 'laugh' },
        { clip: 'hairFlip', face: 'warm' },
        { clip: 'coolPride', face: 'smirk' },
      ], now);
      return;
    }
    if (has(text, 'done')) {
      this.pickStart([{ clip: 'nodYes', face: 'proud' }, { clip: 'approve', face: 'proud' }], now);
      return;
    }

    // Emotional gestures: restrained, nothing childish
    const gap = mode === 'teacher' ? ACTIVE_GAP_MS : GAP_MS;
    if (now - this.lastAt < gap) return;

    if (emotion === 'anger' || emotion === 'disgust') {
      if (refuses(text)) {
        this.start({ clip: 'no' }, now, 4500);
      } else if (emotion === 'disgust') {
        this.pickStart([{ clip: 'coolDismiss' }, { clip: 'dismiss' }, { clip: 'sigh' }], now);
      } else {
        this.pickStart([
          { clip: 'hipsPose', face: 'proud', ms: 4500 },
          { clip: 'coolDismiss' },
          { clip: 'no', ms: 4000 },
        ], now);
      }
      return;
    }

    if (emotion === 'joy') {
      const chance = mode === 'teacher' ? 0.55 : 0.45;
      if (this.random() >= chance) return;
      if (mode === 'teacher') {
        this.pickStart([
          { clip: 'approve', face: 'warm' },
          { clip: 'nodYes', face: 'warm' },
          { clip: 'yes' },
        ], now);
      } else {
        this.pickStart([
          { clip: 'approve', face: 'warm' },
          { clip: 'nodYes', face: 'warm' },
          { clip: 'giggle', face: 'laugh' },
          { clip: 'hairFlip', face: 'warm' },
          { clip: 'yes', face: 'warm' },
        ], now);
      }
      return;
    }

    if (emotion === 'smirk') {
      if (this.random() >= 0.42) return;
      this.pickStart([
        { clip: 'coolPride', face: 'smirk' },
        { clip: 'hipsPose', face: 'proud', ms: 4500 },
        { clip: 'hairFlip', face: 'smirk' },
        { clip: 'giggle', face: 'smirk' },
        { clip: 'modelPose', face: 'smirk' },
        { clip: 'hairPlay', face: 'smirk' },
      ], now);
      return;
    }

    if (emotion === 'sadness') {
      if (this.random() < 0.5) {
        this.pickStart([
          { clip: 'sad', face: 'sorry' },
          { clip: 'sigh', face: 'sorry' },
        ], now);
      }
      return;
    }

    if (emotion === 'fear') {
      if (this.random() < 0.55) {
        this.pickStart([{ clip: 'nervous', face: 'fear' }], now);
      }
      return;
    }

    if (emotion === 'surprise') {
      if (this.random() < 0.55) {
        this.pickStart([{ clip: 'surprise', face: 'surprise' }, { clip: 'curious', face: 'notice' }], now);
      }
      return;
    }

    if (emotion === 'neutral') {
      const talkClip = this.perched ? 'sitTalk' : 'talk';
      if (mode === 'teacher' && text.length > 20) {
        if (text.includes('?') && this.random() < 0.55) {
          this.pickStart([{ clip: 'curious', face: 'warm' }, { clip: 'explain' }], now);
        } else if (this.random() < 0.5) {
          this.pickStart([
            { clip: 'explain' },
            { clip: talkClip, ms: 3400 },
            { clip: 'pointUp', face: 'warm' },
          ], now);
        }
      } else if (text.length > 35 && this.random() < 0.42) {
        this.pickStart([
          { clip: talkClip, ms: 3200 },
          { clip: 'explain' },
          { clip: 'nodYes' },
          { clip: 'hairPlay' },
        ], now);
      }
    }
  }

  /** Clothes or colours were changed in the menu: calmly show the new look */
  dressed(now: number) {
    if (this.state !== 'idle' || this.seated || this.perched) return;
    this.pickStart([
      { clip: 'catwalkTwist', face: 'warm' },
      { clip: 'modelPose', face: 'warm' },
      { clip: 'hairFlip', face: 'warm' },
    ], now);
  }

  /** A gesture started from the menu (without the pause between repeats) */
  trigger(act: Act, now: number, ms = Infinity) {
    if (this.perched && STANDING_ONLY.has(act.clip)) return;
    this.gesture = { ...act, until: now + ms, asked: true };
    this.lastClip = act.clip;
    this.lastAt = now;
  }

  private pickStart(choices: Choice[], now: number, defaultMs = Infinity) {
    const allowed = choices.filter((c) => !(this.perched && STANDING_ONLY.has(c.clip)));
    if (!allowed.length) return;
    const real = allowed.filter((c) => !this.missing.has(c.clip));
    const known = real.length ? real : allowed;
    const fresh = known.filter((c) => c.clip !== this.lastClip);
    const pool = fresh.length ? fresh : known;
    const picked = pool[Math.floor(this.random() * pool.length)];
    this.start({ clip: picked.clip, face: picked.face }, now, picked.ms ?? defaultMs);
  }

  /** looped clips need ms, the others play to the end */
  private start(act: Act, now: number, ms = Infinity) {
    if (this.perched && STANDING_ONLY.has(act.clip)) return;
    if (act.clip === this.lastClip && now - this.lastAt < MINUTE) return;
    this.gesture = { ...act, until: now + ms };
    this.lastClip = act.clip;
    this.lastAt = now;
  }

  /** May go for a walk: neither resting nor dozing. Small movements out of boredom do not prevent it. */
  get free() {
    return !this.seated;
  }

  /** The body was busy walking or falling: the next update() brings the movement back */
  resume(now: number) {
    this.shown = undefined;
    this.seated = false;
    this.restless(now);
  }

  /** What to do next; undefined if the same */
  update(s: Now): Act | undefined {
    this.perched = s.perched;
    if (s.mode !== undefined) this.mode = s.mode;
    if (s.state !== this.state) {
      this.state = s.state;
      this.stateAt = s.now;
      this.restless(s.now);
    }
    const next = this.choose(s);
    if (next === this.shown) return undefined;
    return (this.shown = next);
  }

  private baseStand(perched: boolean): Act {
    if (perched) return PERCH;
    if (this.mode === 'teacher') return TEACHER_STAND;
    if (this.unrestricted) return DARK_STAND;
    return STAND;
  }

  private idlePool(s: Now): Choice[] {
    const sleepy = s.quietMs > YAWN_MS;
    if (this.mode === 'teacher') {
      return [
        { clip: 'curious', face: 'warm' },
        { clip: 'lookAround' },
        { clip: 'slowStretch', face: 'relaxed' },
        { clip: 'think', face: 'think', ms: 5000 },
        ...(sleepy ? [{ clip: 'yawn', face: 'sleepy' }] : []),
      ];
    }
    return [
      { clip: 'lookAround' },
      { clip: 'hairFlip' },
      { clip: 'hairPlay' },
      { clip: 'slowStretch', face: 'relaxed' },
      { clip: 'catwalkIdle', face: 'relaxed', ms: 7200 },
      { clip: 'hipsPose', face: 'proud', ms: 4800 },
      { clip: 'coolPride', face: 'relaxed' },
      { clip: 'modelPose', face: 'warm' },
      { clip: 'sigh', face: 'relaxed' },
      ...(sleepy ? [{ clip: 'yawn', face: 'sleepy' }] : []),
    ];
  }

  private choose(s: Now): Act {
    const { shown } = this;
    const lasted = s.now - this.stateAt;
    if ((shown === SIT_DOWN || shown === STAND_UP) && !s.done) return shown;

    let rest: Act | undefined;
    const asked = Boolean(this.gesture?.asked && s.now <= this.gesture.until && !(shown === this.gesture && s.done));
    if (s.state === 'offline') rest = asked ? undefined : lasted > OFFLINE_MS ? DOZE : undefined;
    else if (s.state === 'idle' && !s.waiting && !this.gesture) rest = s.quietMs > DOZE_MS ? DOZE : s.quietMs > SIT_MS ? SIT : undefined;
    if (rest) {
      this.gesture = undefined;
      if (this.seated || s.perched) {
        this.seated = true;
        return rest;
      }
      this.seated = true;
      return SIT_DOWN;
    }
    if (this.seated) {
      this.seated = false;
      this.restless(s.now);
      if (!s.perched) return STAND_UP;
    }

    const g = this.gesture;
    if (g && (s.state === 'listening' || (s.state === 'offline' && !g.asked) || s.now > g.until || (shown === g && s.done))) this.gesture = undefined;
    if (s.working) {
      this.gesture = undefined;
      return this.baseStand(s.perched);
    }
    if (this.gesture) return this.gesture;
    if ((s.state === 'thinking' && lasted > THINK_MS) || (s.state === 'idle' && s.waiting)) return THINK;
    if (s.state === 'idle' && s.now > this.fidgetAt) {
      this.restless(s.now);
      const extra = this.extra.length > 0 && !s.perched && this.mode !== 'teacher' && this.random() < EXTRA_SHARE;
      if (extra) this.pickStart(this.extra.map((clip) => ({ clip, face: 'warm' })), s.now);
      else this.pickStart(this.idlePool(s), s.now, 8000);
      if (this.gesture) return this.gesture;
    }
    return this.baseStand(s.perched);
  }

  private restless(now: number) {
    this.fidgetAt = now + (20 + this.random() * 25) * 1000;
  }
}
