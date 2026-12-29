/** The screen helper: answers in order, a hung process is replaced by a new one. */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ScreenHelper } from '../src/main/screen-helper.ts';

function program(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-screen-'));
  const file = join(dir, 'screen');
  writeFileSync(file, `#!/bin/sh\n${body.replaceAll('$DIR', dir)}\n`);
  chmodSync(file, 0o755);
  return file;
}

test('answers come in order from one process', async () => {
  const helper = new ScreenHelper(program('while read q; do echo "$$ $q"; done'));
  const answers = await Promise.all([helper.query('list'), helper.query('front'), helper.query('list')]);
  assert.deepEqual(answers.map((a) => a.split(' ')[1]), ['list', 'front', 'list']);
  assert.equal(new Set(answers.map((a) => a.split(' ')[0])).size, 1);
  helper.stop();
});

test('hung: this request fails, a new process answers the next one', async () => {
  const helper = new ScreenHelper(program(
    'if [ -e $DIR/second ]; then while read q; do echo "жив $q"; done; else touch $DIR/second; exec sleep 30; fi',
  ), 300);
  const stuck = assert.rejects(helper.query('list'), /did not answer/);
  const after = helper.query('front');
  await stuck;
  assert.equal(await after, 'жив front');
  helper.stop();
});

test('the process quit or does not exist: an error and not endless waiting', async () => {
  const helper = new ScreenHelper(program('exit 1'));
  await assert.rejects(helper.query('list'), /closed/);
  await assert.rejects(new ScreenHelper('/нет/такой').query('list'), /ENOENT/);
});
