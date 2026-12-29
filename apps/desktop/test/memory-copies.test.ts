/** Copies of the memory on the Mac: made-up files, no server */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isThisMac, MemoryCopies } from '../src/main/memory-copies.ts';

test('the newest copy comes once and whole, the last seven days stay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'copies-'));
  const folder = join(root, 'copies');
  const asked: string[] = [];
  const server = { day: '2026-12-01', text: 'memory', sha256: '', status: 200 };
  const copies = new MemoryCopies({
    folder,
    onChange: () => {},
    get: async (path) => {
      asked.push(path);
      if (path !== '/copies') return new Response(server.text);
      const sha256 = server.sha256 || createHash('sha256').update(server.text).digest('hex');
      return server.status === 200 ? Response.json(server.day ? { name: `ledgewick-${server.day}.tar.gz`, sha256 } : {}) : new Response('', { status: server.status });
    },
  });
  try {
    await Promise.all([copies.take(), copies.take()]);
    await copies.take();
    assert.deepEqual(asked, ['/copies', '/copies/ledgewick-2026-12-01.tar.gz', '/copies'], 'the second time it is here already');
    const path = join(folder, 'ledgewick-2026-12-01.tar.gz');
    assert.equal(readFileSync(path, 'utf8'), 'memory');
    assert.deepEqual([statSync(path).mode & 0o777, statSync(folder).mode & 0o777], [0o600, 0o700]);

    Object.assign(server, { day: '2026-12-02', sha256: 'another' });
    await copies.take();
    for (const day of ['', '../../settings']) {
      Object.assign(server, { day, sha256: '' });
      await copies.take();
    }
    for (const status of [404, 500]) {
      server.status = status;
      await copies.take();
    }
    assert.deepEqual(readdirSync(folder), ['ledgewick-2026-12-01.tar.gz'], 'broken, none, a wrong name, an older server');

    server.status = 200;
    for (let day = 2; day <= 9; day++) {
      server.day = `2026-12-0${day}`;
      await copies.take();
    }
    assert.deepEqual([copies.days().length, copies.days()[0], copies.days().at(-1)], [7, '2026-12-03', '2026-12-09']);
    server.day = '2026-12-15';
    await copies.take();
    assert.deepEqual(copies.days(), ['2026-12-09', '2026-12-15'], 'after a break what was forgotten does not stay either');
  } finally {
    rmSync(root, { recursive: true });
  }
});

test('a server on this Mac needs no copy here', () => {
  assert.deepEqual(['ws://127.0.0.1:12393/client-ws', 'ws://localhost:1/', 'wss://192.168.1.5:12393/client-ws', ''].map(isThisMac), [true, true, false, false]);
});
