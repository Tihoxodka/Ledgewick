import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { isFinished, LONG_PAUSE_MS, PhraseEnd, SHORT_PAUSE_MS, USUAL_PAUSE_MS } from '../src/renderer/phrase-end.ts';

const piece = (n: number) => new Float32Array(100).fill(n);
const settle = () => new Promise((r) => setImmediate(r));

function setup(t: TestContext, words: (audio: Float32Array) => Promise<string | null>) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const sent: { audio: Float32Array; words: string | null }[] = [];
  const phrase = new PhraseEnd({
    words,
    send: async (audio, heard, still) => {
      await settle(); // the picture of the screen
      if (!still()) return false;
      sent.push({ audio, words: heard });
      return true;
    },
  });
  /** Time goes on, and what waited for it is done */
  const pass = async (ms: number) => { t.mock.timers.tick(ms); await settle(); await settle(); await settle(); };
  return { phrase, sent, pass };
}

test('a finished phrase has a mark at its end, a broken off one has none', () => {
  for (const words of ['Поставь таймер на 10 минут.', 'Который час?', 'Стоп!', 'He said "yes."', 'Да. ']) assert.ok(isFinished(words), words);
  for (const words of ['Поставь таймер на', 'молоко, хлеб и', 'Может быть...', 'Может быть…', 'Если,', '', '.']) assert.ok(!isFinished(words), words);
});

test('a finished phrase is sent at once with its words', async (t) => {
  const { phrase, sent, pass } = setup(t, async () => 'Который час?');
  void phrase.silence(piece(1));
  await pass(0);
  assert.deepEqual(sent, [{ audio: piece(1), words: 'Который час?' }]);
  await pass(LONG_PAUSE_MS);
  assert.equal(sent.length, 1);
});

test('a broken off phrase waits longer and goes on as one', async (t) => {
  const { phrase, sent, pass } = setup(t, async (audio) => (audio.length > 100 ? 'Поставь таймер на 10 минут.' : 'Поставь таймер на'));
  void phrase.silence(piece(1));
  await pass(0);
  await pass(LONG_PAUSE_MS - SHORT_PAUSE_MS - 1);
  assert.equal(sent.length, 0);
  phrase.sound();
  await pass(5000); // a long second piece: nothing is sent while it is spoken
  assert.equal(sent.length, 0);
  void phrase.silence(piece(2));
  await pass(0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].words, 'Поставь таймер на 10 минут.');
  assert.equal(sent[0].audio[0], 1);
  assert.equal(sent[0].audio.at(-1), 2);
});

test('a broken off phrase nobody goes on with is sent after the long pause', async (t) => {
  const { phrase, sent, pass } = setup(t, async () => 'Поставь таймер на');
  void phrase.silence(piece(1));
  await pass(0);
  await pass(LONG_PAUSE_MS - SHORT_PAUSE_MS);
  assert.deepEqual(sent.map((s) => s.words), ['Поставь таймер на']);
});

test('without words, or with late ones, the usual pause decides', async (t) => {
  for (const words of [async () => null, async () => '', () => Promise.reject(new Error('no server')), () => new Promise<null>(() => {})]) {
    const { phrase, sent, pass } = setup(t, words);
    void phrase.silence(piece(1));
    await pass(USUAL_PAUSE_MS - SHORT_PAUSE_MS - 1);
    assert.equal(sent.length, 0);
    await pass(1);
    assert.deepEqual(sent, [{ audio: piece(1), words: null }]);
    t.mock.timers.reset();
  }
});

test('speech while the screen is being taken: nothing is sent, nothing is lost', async (t) => {
  const { phrase, sent, pass } = setup(t, async () => 'Напомни мне завтра.');
  void phrase.silence(piece(1));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  phrase.sound();
  await pass(3000);
  assert.equal(sent.length, 0);
  void phrase.silence(piece(2));
  await pass(0);
  assert.equal(sent[0].audio[0], 1);
  assert.equal(sent[0].audio.at(-1), 2);
});

test('a cough does not lose the phrase, a switched off microphone does', async (t) => {
  const { phrase, sent, pass } = setup(t, async () => 'Если завтра');
  void phrase.silence(piece(1));
  await pass(500);
  phrase.sound();
  phrase.noise();
  await pass(USUAL_PAUSE_MS);
  assert.equal(sent.length, 1);
  phrase.noise(); // nothing is held any more
  await pass(USUAL_PAUSE_MS);
  assert.equal(sent.length, 1);
  void phrase.silence(piece(2));
  await pass(100);
  phrase.reset();
  await pass(LONG_PAUSE_MS);
  assert.equal(sent.length, 1);
});
