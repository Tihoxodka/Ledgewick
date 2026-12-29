/**
 * Where the character is on the screen: walks at the bottom, jumps onto a window, sits on its edge, falls. Only
 * numbers, others move the screen and windows.
 */
import type { Place, ScreenWindow } from '../settings.ts';

type Phase = 'stand' | 'walk' | 'jump' | 'air' | 'land' | 'perch' | 'held';

interface Now {
  /** Time, ms */
  now: number;
  /** Since the last frame, s */
  dt: number;
  /** How many points the feet moved in the last frame */
  step: number;
  /** Nobody speaks to it or touches it, and it is not busy itself */
  calm: boolean;
  /** Whether the clip playing now has ended */
  done: boolean;
}

const MINUTE = 60_000;
/** The character is calm: a walk once in a few minutes, and it sits on a window longer */
const PAUSE_MS = [2 * MINUTE, 6 * MINUTE] as const;
const PERCH_MS = [6 * MINUTE, 14 * MINUTE] as const;
/** Does not leave right after a talk */
const AFTER_TALK_MS = 30_000;
const PERCH_CHANCE = 0.4;

// Shares of the height of its window
const HALF = 0.14; // half of the width when sitting
const HEAD = 0.2; // the space above the head, it may go beyond the top of the screen
const SNAP = 0.3; // let go a little below the window's edge: still sits down
const LOW = 0.15; // no point in sitting lower
const GRAVITY = 4; // per second per second

const CLIPS: Record<Phase, string | undefined> = {
  stand: undefined, walk: 'walk', jump: 'jump', air: 'fall', land: 'land', perch: undefined, held: 'held',
};

export class Roam {
  enabled = true;
  /** The height of its window and the distance from its top to the place it sits on */
  height = 640;
  seatLine = 360;
  phase: Phase = 'stand';
  x = 0;
  y = 0;
  /** Which way it is turned: -1 left, 1 right, 0 towards the user */
  facing = 0;

  private random: () => number;
  private area = { x: 0, y: 0, w: 0, h: 0 };
  private list: ScreenWindow[] = [];
  /** The window it sits on or is going to, and the place on it */
  private seat?: { id: number; dx: number };
  private goal = 0;
  private speed = 0;
  private nextAt = Infinity;

  constructor(random = () => Math.random()) {
    this.random = random;
  }

  private get width() {
    return Math.round(this.height * 0.7);
  }

  private get floor() {
    return this.area.y + this.area.h - this.height;
  }

  /** Whether other programs' windows must be followed */
  get watching() {
    return this.seat !== undefined;
  }

  get moving() {
    return this.phase !== 'stand' && this.phase !== 'perch';
  }

  /** Sits or is about to: the legs go up already during the descent */
  get sitting() {
    return this.phase === 'perch' || (this.phase === 'air' && this.watching && this.target() - this.y < this.speed * 0.25);
  }

  /** The space above the head is beyond the top of the screen: subtitles are not visible there */
  get underTop() {
    return this.y < this.area.y;
  }

  /** Whether it is time for a walk. Then go() is needed with a fresh list of windows. */
  due(now: number, calm: boolean) {
    if (!calm) this.nextAt = Math.max(this.nextAt, now + AFTER_TALK_MS);
    return this.enabled && calm && this.phase === 'stand' && now > this.nextAt;
  }

  go(place: Place, now: number) {
    if (this.phase !== 'stand') return;
    this.see(place);
    this.rest(now);
    if (Math.abs(this.y - this.floor) > 2) return this.drop(0, now); // the screen or the Dock has changed
    const spots = this.random() < PERCH_CHANCE ? this.spots() : [];
    if (spots.length) {
      const { win, at } = spots[Math.floor(this.random() * spots.length)];
      this.seat = { id: win.id, dx: at - win.x };
      this.goal = at - this.width / 2;
      this.facing = Math.sign(this.goal - this.x);
      this.phase = 'walk';
    } else {
      this.pickFloorGoal();
      this.facing = Math.sign(this.goal - this.x);
      this.phase = 'walk';
    }
  }

  private pickFloorGoal() {
    const left = this.area.x;
    const right = left + this.area.w - this.width;
    const far = (0.5 + this.random() * 1.5) * this.height;
    const right_ = this.random() < (right - this.x) / Math.max(1, right - left); // to the side with more space
    this.goal = Math.max(left, Math.min(right, this.x + (right_ ? far : -far)));
  }

  grab() {
    this.phase = 'held';
    this.seat = undefined;
    this.facing = 0;
  }

  /** The window was put in a new place: let go, resized, returned to the corner */
  settle(place: Place, now: number, released = false) {
    if (this.phase === 'held' && !released) return;
    if (!this.enabled && !released && this.phase !== 'stand') return; // update() itself brings it to the floor
    this.see(place);
    this.drop(released ? SNAP * this.height : 1, now);
  }

  /** Other windows changed while it sits on one of them or walks to it */
  windows(list: ScreenWindow[], now: number) {
    const was = this.list.find((w) => w.id === this.seat?.id);
    // Going into the Dock: it gets lower, and the bottom edge moves down. The character does not go with it.
    this.list = list = list.filter((w) => !(was && w.id === was.id && w.h < was.h && w.y + w.h > was.y + was.h));
    if (!this.seat) return;
    const i = list.findIndex((w) => w.id === this.seat!.id);
    const at = i < 0 ? 0 : list[i].x + this.seat.dx;
    if (i < 0 || !this.free(i, at)) {
      if (this.phase === 'perch' || this.phase === 'air') this.drop(0, now);
      else this.seat = undefined;
      return;
    }
    this.goal = at - this.width / 2;
    if (this.phase === 'perch') [this.x, this.y] = [this.goal, list[i].y - this.seatLine];
    if (this.phase === 'walk') this.facing = Math.sign(this.goal - this.x);
  }

  /** The name of a clip; undefined if it stands or sits and gestures choose the movements */
  update({ now, dt, step, calm, done }: Now): string | undefined {
    switch (this.phase) {
      case 'walk': {
        if (!calm || !this.enabled) return this.stand(now);
        this.x += this.facing * step;
        if ((this.goal - this.x) * this.facing > 0) break;
        this.x = this.goal;
        if (!this.seat) return this.stand(now);
        this.facing = 0;
        this.phase = 'jump';
        break;
      }
      case 'jump':
        if (!done) break;
        if (!this.seat) return this.stand(now); // the window was closed
        // A little above the edge, to come down onto it
        this.speed = -Math.sqrt(2 * GRAVITY * this.height * Math.max(0, this.y - this.target() + 0.06 * this.height));
        this.phase = 'air';
        break;
      case 'air': {
        this.speed += GRAVITY * this.height * dt;
        this.y += this.speed * dt;
        this.x += (this.goal - this.x) * Math.min(1, dt * 8);
        if (this.speed > 0 && this.y >= this.target()) this.arrive(now);
        break;
      }
      case 'land':
        if (done) return this.stand(now);
        break;
      case 'perch':
        if (!this.enabled || (calm && now > this.nextAt)) this.fall();
        break;
    }
    return CLIPS[this.phase];
  }

  private see({ area, x, y, windows }: Place) {
    [this.area, this.x, this.y, this.list] = [area, x, y, windows];
  }

  private rest(now: number, [from, to]: readonly [number, number] = PAUSE_MS) {
    this.nextAt = now + from + this.random() * (to - from);
  }

  private stand(now: number): undefined {
    this.phase = 'stand';
    this.seat = undefined;
    this.facing = 0;
    this.rest(now);
  }

  /** The height of its window at the place it flies to */
  private target() {
    const win = this.seat && this.list.find((w) => w.id === this.seat!.id);
    return win ? win.y - this.seatLine : this.floor;
  }

  /**
   * Falls onto the edge of the window below or, if there is none, to the bottom of the screen. up: how much higher than
   * it the edge may be.
   */
  private drop(up: number, now: number) {
    if (!this.enabled) return this.stand(now);
    const at = this.x + this.width / 2;
    const under = this.list
      .filter((w, i) => w.y >= this.y + this.seatLine - up && this.free(i, at))
      .sort((a, b) => a.y - b.y)[0];
    this.fall(under && { id: under.id, dx: at - under.x });
    if (Math.abs(this.y - this.target()) > 2) return;
    if (under) this.arrive(now);
    else this.stand(now);
  }

  private fall(seat?: { id: number; dx: number }) {
    this.seat = seat;
    this.goal = this.x;
    this.facing = 0;
    if (this.phase !== 'air') this.speed = 0;
    this.phase = 'air';
  }

  private arrive(now: number) {
    this.y = this.target();
    this.x = this.goal;
    this.phase = this.seat ? 'perch' : 'land';
    if (this.seat) this.rest(now, PERCH_MS);
  }

  /** Whether it can sit on the top edge of window i with its middle at the point at */
  private free(i: number, at: number) {
    const { x, y, w } = this.list[i];
    const half = HALF * this.height;
    const { area } = this;
    const top = y - this.seatLine;
    return at - half >= Math.max(x, area.x) && at + half <= Math.min(x + w, area.x + area.w)
      && top + HEAD * this.height >= area.y && top < this.floor - LOW * this.height
      // It is drawn above all windows: there must be a visible edge under it
      && !this.list.slice(0, i).some((o) => o.x < at + half && o.x + o.w > at - half && o.y < y + 20 && o.y + o.h > y);
  }

  private spots() {
    const found: { win: ScreenWindow; at: number }[] = [];
    this.list.forEach((win, i) => {
      for (let at = win.x; at <= win.x + win.w; at += 20) if (this.free(i, at)) found.push({ win, at });
    });
    return found;
  }
}
