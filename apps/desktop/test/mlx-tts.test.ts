/** The voice on the Mac: cancelling, a hanging or crashing worker, moving to the server's voice. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MlxTts } from '../src/main/mlx-tts.ts';

/** A fake worker: body gets the parsed request q and answers through say(...) */
function voice(body: string, silenceMs = { load: 400, download: 5000, work: 400 }) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-tts-'));
  const script = join(dir, 'worker.mjs');
  writeFileSync(script, `
import { createInterface } from 'node:readline';
import { existsSync, writeFileSync } from 'node:fs';
const dir = ${JSON.stringify(dir)};
const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const second = existsSync(dir + '/started');
writeFileSync(dir + '/started', '');
say({ ready: true });
createInterface({ input: process.stdin }).on('line', (line) => { const q = JSON.parse(line); if (q.op === 'quit') process.exit(0); ${body} });
`);
  writeFileSync(join(dir, 'ref_ru.wav'), '');
  let broken = 0;
  let sample = 'ref_ru';
  const tts = new MlxTts({ python: process.execPath, script, dataDir: dir, silenceMs, sample: () => sample, onBroken: () => { broken++; } });
  return { tts, say: (text: string, onChunk?: () => void) => tts.synthesize({ text, mode: '' }, onChunk), broken: () => broken, dir, use: (name: string) => { sample = name; } };
}

test('phrases are spoken one after another, the sound comes in pieces', async () => {
  const v = voice(`if (q.op !== 'synth') return say({ id: q.id, ok: true });
    if (q.stream) { say({ id: q.id, chunk: 'AA', sr: 1 }); say({ id: q.id, ok: true, streamed: true, first_chunk_s: 0.5, runaway: true }); }
    else say({ id: q.id, ok: true, audio: q.text });`);
  v.tts.prepare('');
  let chunks = 0;
  const [first, second] = await Promise.all([v.say('раз', () => { chunks++; }), v.say('два')]);
  assert.equal(chunks, 1);
  assert.deepEqual([first.streamed, first.firstChunkMs, second.audio], [true, 500, 'два']);
  assert.deepEqual([first.runaway, second.runaway], [true, false]);
  assert.deepEqual(await v.say('…'), { audio: null }, 'without letters no worker is needed');
  v.tts.stop();
  assert.equal(v.broken(), 0);
});

test('interrupted: nothing to wait for, the next phrase sounds', async () => {
  const v = voice(`if (q.op === 'cancel') return say({ id: q.id, ok: true, cancelled: true });
    if (q.text === 'длинная') return say({ id: q.id, busy: 'work' });
    say({ id: q.id, ok: true, audio: q.text });`, { load: 5000, download: 5000, work: 5000 });
  const long = v.say('длинная');
  const queued = v.say('в очереди');
  setTimeout(() => v.tts.cancel(), 150);
  assert.equal((await queued).cancelled, true);
  assert.equal((await long).cancelled, true);
  assert.equal((await v.say('новая')).audio, 'новая');
  v.tts.stop();
});

test('hung: the reply goes on without sound, a new worker speaks the next phrase', async () => {
  const v = voice(`if (second) say({ id: q.id, ok: true, audio: 'звук' }); else say({ id: q.id, busy: 'work' });`);
  const started = Date.now();
  const [stuck, queued] = await Promise.all([v.say('раз'), v.say('два')]);
  assert.deepEqual([stuck.audio, queued.audio], [null, null]);
  assert.ok(Date.now() - started < 3000);
  assert.equal((await v.say('три')).audio, 'звук');
  assert.equal(v.tts.available, true);
  v.tts.stop();
});

test('works long but shows signs of life: leave it alone', async () => {
  const v = voice(`let n = 0; const t = setInterval(() => {
      if (++n < 5) return say({ id: q.id, busy: 'work' });
      clearInterval(t); say({ id: q.id, ok: true, audio: 'звук' });
    }, 200);`);
  assert.equal((await v.say('раз')).audio, 'звук');
  v.tts.stop();
});

test('fails time after time: the server speaks until the voice is chosen again', async () => {
  const v = voice(`if (existsSync(dir + '/fixed')) say({ id: q.id, ok: true, audio: 'звук' }); else process.exit(1);`);
  assert.equal((await v.say('раз')).audio, null);
  assert.equal(v.tts.available, true, 'one failure is no reason yet');
  assert.equal((await v.say('два')).audio, null);
  assert.deepEqual([v.tts.available, v.tts.installed, v.broken()], [false, true, 1]);
  assert.equal((await v.say('три')).audio, null);

  writeFileSync(join(v.dir, 'fixed'), '');
  v.tts.retry();
  assert.equal((await v.say('четыре')).audio, 'звук');
  assert.ok(existsSync(join(v.dir, 'started')));
  v.tts.stop();
});

test('a man does not speak in the voice of a woman: without a sample of his own the server speaks', async () => {
  const v = voice(`say({ id: q.id, ok: true, audio: process.env.LEDGEWICK_VOICE_REF });`);
  assert.equal((await v.say('раз')).audio, 'ref_ru');
  v.use('ref_ru_male');
  v.tts.changeSample();
  assert.equal(v.tts.available, false);
  assert.equal((await v.say('два')).audio, null);
  assert.deepEqual([v.tts.has('ref_ru'), v.tts.has('ref_ru_male')], [true, false]);
  renameSync(join(v.dir, 'ref_ru.wav'), join(v.dir, 'ref_ru_male.wav'));
  v.tts.changeSample();
  assert.equal((await v.say('три')).audio, 'ref_ru_male');
  v.tts.stop();
});

test('a voice is tried before it is chosen, and a bad recording does not switch the voice off', async () => {
  const v = voice(`if (q.sample === 'draft/bad') process.exit(1);
    say({ id: q.id, busy: 'download' }); say({ id: q.id, ok: true, audio: q.sample ?? process.env.LEDGEWICK_VOICE_REF });`);
  mkdirSync(join(v.dir, 'draft'));
  for (const name of ['good', 'bad']) writeFileSync(join(v.dir, 'draft', `${name}.wav`), '');
  const seen: string[] = [];
  const attempt = (sample: string) => v.tts.synthesize({ text: 'раз', mode: '', sample, onBusy: (what) => seen.push(what) });
  const first = attempt('draft/good');
  assert.equal(v.tts.trying, true);
  assert.equal((await first).audio, 'draft/good');
  assert.deepEqual([v.tts.trying, seen], [false, ['download']]);
  for (let i = 0; i < 3; i++) assert.equal((await attempt('draft/bad')).audio, null);
  assert.deepEqual([v.tts.available, v.broken()], [true, 0]);
  assert.equal((await v.say('два')).audio, 'ref_ru');
  v.use('ref_en');
  v.tts.changeSample();
  assert.equal(v.tts.available, false);
  assert.equal((await attempt('draft/good')).audio, 'draft/good', 'the first voice of a new person: there is no other one yet');
  v.tts.stop();
});
