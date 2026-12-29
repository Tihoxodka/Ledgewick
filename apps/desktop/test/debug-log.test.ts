/** The journal: contents of letters and files stay in the window and never reach the disk, old files are removed. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { outline } from '../src/debug-sanitize.ts';
import { debugLog } from '../src/main/debug-log.ts';

const dir = join(mkdtempSync(join(tmpdir(), 'logs-')), 'logs');
const onDisk = () => (existsSync(debugLog.currentLogFile) ? readFileSync(debugLog.currentLogFile, 'utf8') : '');

test('a tool call: whole in the window, only kind and size on disk', () => {
  debugLog.open(dir);
  debugLog.setEnabled(true);
  const args = { path: '/Users/me/Договор.docx', content: 'Личный номер 1234', days: 3, start: '2026-12-22T10:00', fields: [{ label: 'Имя', value: 'Анна' }] };
  debugLog.log('mac_tools', 'exec_start', { msg: 'fs_write', data: { args: outline(args) }, live: { args } });
  const line = onDisk();
  assert.ok(line.includes('Договор.docx') && line.includes('2026-12-22T10:00') && line.includes('<17 chars>') && line.includes('<1 items>'));
  assert.ok(!line.includes('1234') && !line.includes('Анна'));
  assert.match(JSON.stringify(debugLog.getEvents().at(-1)), /Личный номер 1234/);
  assert.equal(statSync(debugLog.currentLogFile).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('detailed logs off: only errors reach the disk, and the server writes its own events itself', () => {
  debugLog.setEnabled(false);
  const before = onDisk();
  debugLog.log('turn', 'text_send', { msg: 'обычная фраза' });
  assert.equal(onDisk(), before);
  debugLog.log('ws', 'broken', { level: 'error', msg: 'сломалось' });
  assert.ok(onDisk().includes('сломалось'));
  debugLog.record({ side: 'server', cat: 'ws', event: 'x', level: 'error', msg: 'серверная' });
  assert.ok(!onDisk().includes('серверная'));
  debugLog.setMuted(true);
  assert.equal(debugLog.log('ws', 'secret', { level: 'error', msg: 'не записывать' }), null);
  debugLog.setMuted(false);
  assert.ok(!onDisk().includes('не записывать'));
});

test('logs and snapshots older than a week are removed at the start, the rest is readable only by the user', async () => {
  const { debugLog: fresh } = await import(`../src/main/debug-log.ts?${Date.now()}`);
  const file = (name: string, days: number) => {
    const path = join(dir, name);
    writeFileSync(path, '{}', { mode: 0o644 });
    const at = new Date(Date.now() - days * 86_400_000);
    utimesSync(path, at, at);
    return path;
  };
  const [oldLog, oldSnapshot, recent, other] = [
    file('client-2026-01-01.jsonl', 8), file('snapshot-2026-01-01.json', 8), file('snapshot-new.json', 1), file('notes.txt', 30),
  ];
  fresh.open(dir);
  assert.deepEqual([oldLog, oldSnapshot, recent, other].map(existsSync), [false, false, true, true]);
  assert.equal(statSync(recent).mode & 0o777, 0o600);
});
