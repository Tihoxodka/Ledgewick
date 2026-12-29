import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { cameFromOldName, moveOldData } from '../src/main/old-name.ts';

function folders(run: (old: string, now: string) => void) {
  const top = mkdtempSync(join(tmpdir(), 'old name-'));
  const old = join(top, 'Millina');
  mkdirSync(join(old, 'copies'), { recursive: true });
  mkdirSync(join(old, 'motions'));
  writeFileSync(join(old, 'motions', 'wave.json'), 'mine');
  writeFileSync(join(old, 'copies', 'millina-2026-12-01.tar.gz'), 'copy');
  writeFileSync(join(old, 'settings.json'), JSON.stringify({ modelPath: join(old, 'models', 'her.vrm'), character: { name: 'Millina' } }));
  try { run(old, join(top, 'Ledgewick')); } finally { rmSync(top, { recursive: true, force: true }); }
}

test('the data go over to the new name of the app, the character keeps hers', () => folders((old, now) => {
  mkdirSync(now); // made by Chromium
  assert.equal(moveOldData(now), true);
  assert.deepEqual(JSON.parse(readFileSync(join(now, 'settings.json'), 'utf8')), { modelPath: join(now, 'models', 'her.vrm'), character: { name: 'Millina' } });
  assert.equal(readFileSync(join(now, 'motions', 'wave.json'), 'utf8'), 'mine');
  assert.deepEqual(readdirSync(join(now, 'copies')), ['ledgewick-2026-12-01.tar.gz']);
  assert.ok(lstatSync(old).isSymbolicLink() && existsSync(join(old, 'settings.json')), 'the old paths still lead there');
  assert.ok(cameFromOldName(now));
  assert.equal(moveOldData(now), true, 'the second start');
  assert.ok(lstatSync(now).isDirectory());
}));

test('nothing moves while the app runs under the old name, or over data that are there', () => folders((old, now) => {
  symlinkSync(`${hostname()}-${process.pid}`, join(old, 'SingletonLock'));
  assert.equal(moveOldData(now), false);
  assert.ok(!cameFromOldName(now) && !existsSync(now) && lstatSync(old).isDirectory());
  rmSync(join(old, 'SingletonLock'));
  mkdirSync(now);
  writeFileSync(join(now, 'settings.json'), '{}');
  assert.equal(moveOldData(now), true);
  assert.ok(lstatSync(old).isDirectory() && readFileSync(join(now, 'settings.json'), 'utf8') === '{}');
}));
