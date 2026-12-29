/** Speech recognition on the Mac: the model comes from the server, and whatever fails, the server hears. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ears, type EarsAnswer, type EarsRequest } from '../src/main/ears.ts';

const sound = new Float32Array(1600);
type Reply = (request: EarsRequest) => Partial<EarsAnswer> | undefined | 'dies';

function make(reply: Reply = (q) => (q.op === 'hear' ? { text: 'hello' } : {})) {
  const folder = mkdtempSync(join(tmpdir(), 'ears-'));
  const t = {
    folder, asked: [] as string[], got: [] as EarsRequest[], started: 0, killed: 0, progress: [] as (number | undefined)[],
    server: { id: 'model-1', kind: 'nemo-ctc', files: { 'model.onnx': 6, 'tokens.txt': 3 } } as unknown,
    files: { 'model.onnx': 'abcdef', 'tokens.txt': 'xyz' } as Record<string, string>,
    reply,
    wait: Promise.resolve(),
    ears: undefined as unknown as Ears,
  };
  t.ears = new Ears({
    folder,
    limitMs: 60,
    onChange: () => { t.progress.push(t.ears.progress); },
    get: async (path, signal) => {
      t.asked.push(path);
      await t.wait;
      signal.throwIfAborted();
      if (path === '/hearing') return t.server ? Response.json(t.server) : new Response('', { status: 404 });
      return new Response(t.files[path.split('/').at(-1)!]);
    },
    start: () => {
      t.started++;
      const on: Record<string, (answer?: unknown) => void> = {};
      return {
        on: (event: string, listener: (answer: never) => void) => { on[event] = listener as (answer?: unknown) => void; },
        kill: () => { t.killed++; },
        postMessage: (request: EarsRequest) => {
          t.got.push(request);
          const answer = t.reply(request);
          setImmediate(() => (answer === 'dies' ? on.exit?.() : answer && on.message?.({ id: request.id, ...answer })));
        },
      };
    },
  });
  return t;
}

test('the model comes from the server once, then this Mac hears', async () => {
  const t = make();
  assert.equal(await t.ears.hear(sound), null, 'before the model is here the server hears');
  assert.equal(await t.ears.use(), true);
  assert.deepEqual(t.asked, ['/hearing', '/hearing/model.onnx', '/hearing/tokens.txt']);
  assert.equal(readFileSync(join(t.folder, 'model-1', 'model.onnx'), 'utf8'), 'abcdef');
  assert.ok(t.progress.includes(100) && t.progress.at(-1) === undefined);
  assert.equal(await t.ears.hear(sound), 'hello');
  assert.deepEqual(t.got.map((q) => q.op), ['load', 'hear']);
  assert.equal(await t.ears.use(), true); // after a new connection
  assert.equal(t.asked.length, 4, 'nothing is downloaded again');
  assert.equal(t.started, 1);
  // The server speaks another language now
  t.server = { id: 'model-2', kind: 'nemo-transducer', files: { 'encoder.onnx': 2 } };
  t.files['encoder.onnx'] = 'ab';
  assert.equal(await t.ears.use(), true);
  await t.ears.hear(sound);
  assert.deepEqual(t.got.filter((q) => q.op === 'load').map((q) => [q.kind, q.folder.split('/').at(-1)]), [['nemo-ctc', 'model-1'], ['nemo-transducer', 'model-2']]);
  t.ears.stop();
  assert.equal(await t.ears.hear(sound), null);
  assert.equal(t.killed, 2);
});

test('an old server, a file that is not whole and a name that leads out of the folder', async () => {
  const t = make();
  for (const server of [null, { id: '../..', kind: 'nemo-ctc', files: {} }, { id: 'a', kind: 'nemo-ctc', files: { '../x.onnx': 1 } }, { id: 'a', kind: 'other', files: {} }]) {
    t.server = server;
    assert.equal(await t.ears.use(), false);
  }
  t.server = { id: 'model-1', kind: 'nemo-ctc', files: { 'model.onnx': 7 } };
  assert.equal(await t.ears.use(), false);
  assert.ok(!existsSync(join(t.folder, 'model-1', 'model.onnx')));
  assert.equal(await t.ears.hear(sound), null);
  // A file of another size stayed from an earlier time: it is brought again
  writeFileSync(join(t.folder, 'model-1', 'model.onnx'), 'old');
  t.server = { id: 'model-1', kind: 'nemo-ctc', files: { 'model.onnx': 6 } };
  assert.equal(await t.ears.use(), true);
  assert.equal(await t.ears.hear(sound), 'hello');
});

test('it hangs, dies or says an error: the server hears this phrase, after two failures every one', async () => {
  for (const reply of [() => undefined, () => 'dies', (q) => (q.op === 'hear' ? { error: 'broken' } : {})] as Reply[]) {
    const t = make(reply);
    await t.ears.use();
    assert.equal(await t.ears.hear(sound), null);
    t.reply = (q) => (q.op === 'hear' ? { text: '' } : {});
    assert.equal(await t.ears.hear(sound), '', 'a new process hears; nothing in a noise is an answer too');
    t.reply = reply;
    assert.deepEqual([await t.ears.hear(sound), await t.ears.hear(sound)], [null, null]);
    const { started } = t;
    assert.equal(await t.ears.hear(sound), null);
    assert.equal(t.started, started);
    t.reply = () => ({ text: 'again' });
    await t.ears.use(); // the next connection tries again
    assert.equal(await t.ears.hear(sound), 'again');
  }
});

test('asked again during the download: the first answer is that of the second one', async () => {
  const t = make();
  let go = () => {};
  t.wait = new Promise((r) => { go = r; });
  const first = t.ears.use();
  const second = t.ears.use();
  go();
  assert.deepEqual([await first, await second], [true, true]);
  const third = t.ears.use();
  t.ears.stop();
  assert.equal(await third, false);
});
