/** Kitchen timers: when they sound, when she speaks of them, and what becomes of them in incognito. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Timers } from '../src/renderer/timers.ts';

const soup = { id: 'a', seconds: 60, step: 2 };

test('timers: it sounds until she has said it, three times at most', () => {
  const timers = new Timers();
  timers.set(soup, 0);
  assert.deepEqual([timers.ringing(59_999), timers.tell(59_999), timers.active], [[], undefined, true]);
  assert.deepEqual(timers.ringing(60_000).map((r) => r.first), [true]);
  assert.deepEqual(timers.ringing(61_000), []);
  assert.deepEqual(timers.ringing(70_000).map((r) => r.first), [false]);
  assert.equal(timers.ringing(80_000).length, 1);
  assert.equal(timers.ringing(90_000).length, 0);
  assert.deepEqual(timers.tell(91_000), soup);
  assert.deepEqual([timers.tell(91_000), timers.active], [undefined, false]);
});

test('timers: nobody could be told, so it ends by itself; after a sleep it still rings', () => {
  const timers = new Timers();
  timers.set(soup, 0);
  assert.equal(timers.ringing(3_600_000).length, 1);
  timers.ringing(3_601_000);
  assert.equal(timers.active, false);
});

test('timers: cancelled ones are silent, a recipe does not go into incognito', () => {
  const timers = new Timers();
  timers.set(soup, 0);
  timers.set({ ...soup, id: 'b' }, 0);
  timers.set({ ...soup, id: 'c', seconds: 0 }, 0);
  timers.cancel(['a', 'c']);
  timers.forgetSteps();
  assert.equal(timers.ringing(60_000).length, 1);
  assert.deepEqual(timers.tell(60_000), { ...soup, id: 'b', step: 0 });
});
