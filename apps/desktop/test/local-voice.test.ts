/** A sentence spoken on the Mac: prepared in advance, sounds in its turn and in pieces. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LocalVoice } from '../src/renderer/local-voice.ts';
import type { PcmChunk } from '../src/renderer/voice.ts';
import type { SpeechPart, SpeechRequest } from '../src/settings.ts';

/** asked: what the main process was asked for, sounded: what was heard, stop(): interrupted */
function setup() {
  const asked: SpeechRequest[] = [];
  const sounded: string[] = [];
  let hear = (_part: SpeechPart) => {};
  let generation = 0;
  const voice = {
    beginStream() {
      const mine = generation;
      const stopped = () => mine !== generation;
      return { push: (chunk: PcmChunk) => { if (!stopped()) sounded.push(chunk.pcm16); }, finish: async () => {}, stopped };
    },
    play: async (audio: string) => { sounded.push(audio); },
  };
  const local = new LocalVoice({ speak: (request) => { asked.push(request); }, onSpeech: (cb) => { hear = cb; } }, voice);
  return {
    local, asked, sounded,
    piece: (id: number, pcm16: string) => hear({ id, pcm16, sampleRate: 24_000 }),
    done: (id: number, rest: { audio?: string; runaway?: boolean } = {}) => hear({ id, done: true, audio: null, runaway: false, ...rest }),
    stop: () => { generation++; },
    tick: () => new Promise((r) => setImmediate(r)),
  };
}

test('prepared at once, sounds in its turn: first what is ready, then the rest as it comes', async () => {
  const s = setup();
  const second = s.local.prepare('Вторая.', '', 'joy');
  assert.deepEqual(s.asked, [{ id: 1, text: 'Вторая.', mode: '', emotion: 'joy' }]);
  s.piece(1, 'а');
  s.piece(1, 'б');
  assert.deepEqual(s.sounded, [], 'the first one still sounds');

  let shown = 0;
  let over = false;
  void second.play(() => { shown++; }).then(() => { over = true; });
  assert.deepEqual(s.sounded, ['а', 'б'], 'without waiting for the end of the sentence');
  s.piece(1, 'в');
  await s.tick();
  assert.equal(over, false);
  s.done(1);
  await s.tick();
  assert.deepEqual([s.sounded.join(''), shown, over], ['абв', 1, true]);
});

test('two sentences are prepared side by side and do not mix', async () => {
  const s = setup();
  const [first, second] = [s.local.prepare('Раз.', ''), s.local.prepare('Два.', '')];
  void first.play(() => {});
  s.piece(1, '1');
  s.piece(2, '2');
  s.done(1);
  s.done(2);
  await s.tick();
  assert.deepEqual(s.sounded, ['1']);
  await second.play(() => {});
  assert.deepEqual(s.sounded, ['1', '2']);
});

test('rambled on: tried again before its turn, never repeated once it has begun', async () => {
  const s = setup();
  const waiting = s.local.prepare('Ага.', '');
  s.piece(1, 'бормотание');
  s.done(1, { runaway: true });
  await s.tick();
  assert.deepEqual(s.asked[1], { id: 2, text: 'Ага.', mode: '', emotion: undefined, whole: true });
  s.done(2, { audio: 'чисто' });
  await waiting.play(() => {});
  assert.deepEqual(s.sounded, ['чисто']);

  const started = s.local.prepare('Угу.', '');
  const playing = started.play(() => {});
  s.piece(3, 'уже звучит');
  s.done(3, { runaway: true });
  await playing;
  assert.equal(s.asked.length, 3);
  assert.deepEqual(s.sounded, ['чисто', 'уже звучит']);
});

test('interrupted: late sound is not played, neither a piece nor the whole', async () => {
  const s = setup();
  const pieces = s.local.prepare('Раз.', '').play(() => {});
  const whole = s.local.prepare('Два.', 'teacher').play(() => {});
  s.stop();
  s.piece(1, 'поздно');
  s.done(1);
  s.done(2, { audio: 'поздно' });
  await Promise.all([pieces, whole]);
  assert.deepEqual(s.sounded, []);
});

test('a lesson gives the sound whole, and without sound a sentence ends silently', async () => {
  const s = setup();
  let shown = 0;
  const lesson = s.local.prepare('Hej!', 'teacher').play(() => { shown++; });
  s.done(1, { audio: 'hej' });
  await lesson;
  assert.deepEqual([s.sounded, shown], [['hej'], 1]);
  const silent = s.local.prepare('Тихо.', '').play(() => { shown++; });
  s.done(2);
  await silent;
  assert.deepEqual([s.sounded.length, shown], [1, 1]);
});
