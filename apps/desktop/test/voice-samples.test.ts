/** The voice from a recording: which piece of it is taken, and that no voice is ever lost. */
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bestPiece, readWav, sampleName, VoiceSamples, writeWav } from '../src/main/voice-samples.ts';

const RATE = 24_000;
/** Pieces of sound and silence: [seconds, loudness] */
const sound = (...parts: [number, number][]) => Int16Array.from(parts.flatMap(([seconds, loud]) =>
  Array.from({ length: seconds * RATE }, (_, i) => Math.round(loud * 32_767 * Math.sin(i / 20)))));
const seconds = (piece: ReturnType<typeof bestPiece>) => (typeof piece === 'string' ? piece : piece.length / RATE);
const near = (a: number | string, b: number) => assert.ok(Math.abs(Number(a) - b) < 0.35, `${a} is not about ${b}`);

function samples(words = 'one two') {
  const folder = mkdtempSync(join(tmpdir(), 'voices-'));
  const heard: number[] = [];
  const voices = new VoiceSamples({
    folder,
    hear: async (said) => { heard.push(said.length); return words; },
    convert: async (from, to) => copyFileSync(from, to),
  });
  const file = (name: string, content: Int16Array | string) => {
    writeFileSync(join(folder, name), typeof content === 'string' ? content : writeWav(content));
    return join(folder, name);
  };
  const read = (name: string) => readFileSync(join(folder, name), 'utf8').trim();
  return { voices, folder, file, read, heard };
}

test('the piece begins with speech and ends in a pause', () => {
  near(seconds(bestPiece(sound([2, 0], [6, 0.5], [3, 0]), RATE)), 6.2);
  near(seconds(bestPiece(sound([12, 0.5], [0.5, 0], [20, 0.5]), RATE)), 12.3);
  near(seconds(bestPiece(sound([40, 0.5]), RATE)), 15);
  near(seconds(bestPiece(sound([12, 0.5], [0.5, 0], [5, 0.5]), RATE, 12)), 5.1);
  assert.equal(bestPiece(sound([2, 0.5], [9, 0]), RATE), 'short');
  assert.equal(bestPiece(sound([9, 0]), RATE), 'quiet');
  assert.equal(bestPiece(new Int16Array(0), RATE), 'quiet');
  const louder = bestPiece(sound([5, 0.1]), RATE) as Int16Array;
  assert.ok(Math.max(...louder.subarray(0, RATE)) > 20_000, 'a quiet recording is made louder');
});

test('a WAV with other parts in it, as afconvert writes them', () => {
  const plain = writeWav(Int16Array.of(1, -2, 3), 16_000);
  const filler = Buffer.concat([Buffer.from('FLLR'), Buffer.from([3, 0, 0, 0]), Buffer.alloc(4)]); // an odd size has one byte more
  const read = readWav(Buffer.concat([plain.subarray(0, 36), filler, plain.subarray(36)]));
  assert.deepEqual([read.rate, [...read.samples]], [16_000, [1, -2, 3]]);
  assert.throws(() => readWav(Buffer.from('ID3 not a wav at all')));
});

test('the names the worker looks for', () => {
  assert.deepEqual([sampleName('usual', 'ru', 'female'), sampleName('incognito', 'en', 'male'), sampleName('lesson', 'ru', 'male')],
    ['ref_ru', 'ref_en_male_dark', 'ref_sv_male']);
});

test('nothing changes before "Save", and the earlier voice can be taken back', async () => {
  const { voices, folder, file, read, heard } = samples();
  file('ref_ru.wav', sound([4, 0.3]));
  file('ref_ru.txt', 'old words');
  const mine = readFileSync(join(folder, 'ref_ru.wav'));
  const picked = file('mine.wav', sound([6, 0.5]));
  const draft = await voices.take('usual', picked);
  assert.deepEqual(draft, { seconds: 6, total: 6, words: 'one two' });
  assert.equal(heard.length, 1);
  assert.deepEqual(readFileSync(join(folder, 'ref_ru.wav')), mine);
  assert.equal(voices.find('usual', 'recording', 'ru', 'female'), 'draft/usual');
  assert.deepEqual(voices.now('usual', 'ru', 'female'), { seconds: 4, before: false });

  assert.equal(voices.keep({}, 'ru', 'female'), false);
  assert.equal(voices.keep({ usual: { from: 'recording', words: 'one, two!' } }, 'ru', 'female'), true);
  assert.deepEqual([read('ref_ru.txt'), voices.now('usual', 'ru', 'female')], ['one, two!', { seconds: 6, before: true }]);
  assert.ok(existsSync(picked), 'the file of the person stays');

  assert.equal(voices.keep({ usual: { from: 'before' } }, 'ru', 'female'), true);
  assert.deepEqual(readFileSync(join(folder, 'ref_ru.wav')), mine);
  assert.equal(read('ref_ru.txt'), 'old words');
  for (let i = 0; i < 3; i++) voices.keep({ usual: { from: 'before' } }, 'ru', 'female');
  assert.equal(readdirSync(join(folder, 'before')).length, 2, 'two voices take turns, none is lost');
  voices.drop();
  assert.equal(existsSync(join(folder, 'draft')), false);
});

test('incognito goes back to the usual voice, its own is kept', async () => {
  const { voices, file } = samples();
  file('ref_ru_dark.wav', sound([4, 0.3]));
  voices.keep({ incognito: { from: 'usual' } }, 'ru', 'female');
  assert.deepEqual(voices.now('incognito', 'ru', 'female'), { seconds: 0, before: true });
  assert.equal(voices.find('incognito', 'now', 'ru', 'female'), undefined);
  assert.equal(voices.keep({ usual: { from: 'recording', words: 'x' } }, 'ru', 'female'), false, 'nothing was picked');
});

test('a bad file says what is wrong and leaves the one picked before; the lesson is not heard', async () => {
  const { voices, file, heard } = samples();
  assert.deepEqual(await voices.take('lesson', file('a.wav', sound([5, 0.5]))), { seconds: 5, total: 5, words: '' });
  assert.equal(heard.length, 0);
  assert.deepEqual(await voices.take('lesson', file('b.wav', 'text')), { problem: 'unreadable' });
  assert.deepEqual(await voices.take('lesson', file('c.wav', sound([1, 0.5]))), { problem: 'short' });
  assert.equal(voices.find('lesson', 'recording', 'ru', 'female'), 'draft/lesson');
  const long = await voices.take('usual', file('d.wav', sound([12, 0.5], [1, 0], [12, 0.5])));
  assert.deepEqual([long, await voices.cut('usual', 13)].map((x) => 'seconds' in x && [x.seconds, x.total]), [[12, 25], [12, 25]]);
});
