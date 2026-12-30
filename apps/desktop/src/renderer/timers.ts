/** Kitchen timers. They live here and not on the server: a lost connection must not burn the dinner. */

/** If she cannot say it at once, the sound comes again */
const RING_EVERY_MS = 10_000;
const MOST_RINGS = 3;
/** Later than this it is not worth saying: the person has heard the sound */
const TELL_WITHIN_MS = 120_000;

export interface KitchenTimer {
  id: string;
  seconds: number;
  /** The step of the recipe it belongs to, 0 without a recipe */
  step: number;
}

interface Running extends KitchenTimer { endsAt: number; rings: number }

export class Timers {
  private running = new Map<string, Running>();

  set(timer: KitchenTimer, now: number) {
    if (!timer.id || !(timer.seconds > 0)) return;
    this.running.set(timer.id, { ...timer, endsAt: now + timer.seconds * 1000, rings: 0 });
  }

  cancel(ids: string[]) {
    for (const id of ids) this.running.delete(id);
  }

  /** The recipe does not go into incognito and does not come out of it. The timers themselves go on */
  forgetSteps() {
    for (const timer of this.running.values()) timer.step = 0;
  }

  get active() {
    return this.running.size > 0;
  }

  /** What has to sound at this moment. first: nothing was heard of it yet */
  ringing(now: number): { timer: KitchenTimer; first: boolean }[] {
    const due: { timer: KitchenTimer; first: boolean }[] = [];
    for (const one of this.running.values()) {
      const late = now - one.endsAt;
      if (late < 0) continue;
      // After the sleep of the computer it still rings once
      if (one.rings && late > TELL_WITHIN_MS) this.running.delete(one.id);
      else if (one.rings < MOST_RINGS && late >= one.rings * RING_EVERY_MS) {
        due.push({ timer: one, first: !one.rings });
        one.rings++;
      }
    }
    return due;
  }

  /** The one to speak about now. She has said it, so it is over */
  tell(now: number): KitchenTimer | undefined {
    for (const { endsAt, rings, ...timer } of this.running.values()) {
      if (endsAt > now || !rings) continue;
      this.running.delete(timer.id);
      return timer;
    }
    return undefined;
  }
}
