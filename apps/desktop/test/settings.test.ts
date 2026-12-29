/** The settings file: damaged, with strange values, with an interrupted write. */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { languageFor } from '../src/i18n/index.ts';
import { loadSettings, parseSettings, saveSettings } from '../src/main/settings-store.ts';
import { defaults } from '../src/settings.ts';

const fresh = () => join(mkdtempSync(join(tmpdir(), 'settings-')), 'settings.json');

test('settings are written whole and read back', () => {
  const file = fresh();
  assert.deepEqual(loadSettings(file), { settings: defaults }, 'there is no file yet');
  const mine = { ...defaults, height: 900, quiet: true, writableDirs: ['/Users/me/Docs'], position: { x: -5, y: 0 } };
  saveSettings(file, mine);
  assert.deepEqual(loadSettings(file), { settings: mine, problem: undefined });
  assert.equal(statSync(file).mode & 0o777, 0o600, 'only the user can see them');
  assert.ok(!readdirSync(join(file, '..')).some((name) => name.endsWith('.tmp')));
});

test('a damaged file: take the settings of the last start and keep the file itself', () => {
  const file = fresh();
  saveSettings(file, { ...defaults, height: 900 });
  loadSettings(file); // a good start leaves a spare copy
  writeFileSync(file, '{"height": 90');
  const { settings, problem } = loadSettings(file);
  assert.equal(settings.height, 900);
  assert.match(problem!, /last start/);
  assert.equal(readFileSync(join(file, '../settings.broken.json'), 'utf8'), '{"height": 90');

  const other = fresh();
  writeFileSync(other, '[]');
  assert.deepEqual(loadSettings(other).settings, defaults);
  assert.match(loadSettings(other).problem!, /default values/);
  assert.ok(existsSync(other));
});

test('the language: of macOS at the first start, Russian in a file from before there was a choice', () => {
  const file = fresh();
  assert.equal(loadSettings(file, 'en').settings.language, 'en');
  const { language: _, ...before } = defaults;
  writeFileSync(file, JSON.stringify(before));
  assert.deepEqual(loadSettings(file, 'en'), { settings: defaults, problem: undefined });
  assert.equal(defaults.language, 'ru');
  assert.deepEqual(parseSettings({ language: 'zz' }).wrong, ['language']);
  assert.deepEqual([languageFor(['sv-SE', 'ru-RU', 'en-GB']), languageFor(['en-SE']), languageFor(['sv-SE']), languageFor([])], ['ru', 'en', 'en', 'en']);
});

test('strange values are replaced, the rest stays', () => {
  const { settings, wrong } = parseSettings({
    height: 'большой', proactiveMinutes: 0, confirmMode: 'всё можно', wsUrl: 'http://x', macTools: 'да', writableDirs: [1],
    position: { x: 1 }, chatBounds: { x: 1, y: 2 }, wear: [], quiet: true, reminderList: 'Дела', cableUrl: 'ws://10.0.0.2:1/x',
    talkMode: 'пение', listen: false, unknown: 1, character: { name: 'Ада', to: 5 },
  });
  assert.deepEqual(wrong.sort(), [
    'confirmMode', 'height', 'macTools', 'position', 'proactiveMinutes', 'wear', 'writableDirs', 'wsUrl',
  ]);
  for (const key of wrong as (keyof typeof defaults)[]) assert.deepEqual(settings[key], defaults[key], key);
  assert.equal(settings.quiet, true);
  assert.equal(settings.reminderList, 'Дела');
  assert.deepEqual(settings.character, { name: 'Ада', to: 'Ада', with: 'Ада', gender: 'female' });
  assert.equal(settings.cableUrl, 'ws://10.0.0.2:1/x');
  assert.equal(settings.chatBounds, null);
  assert.equal(settings.talkMode, 'text_voice', 'the old listen field is still understood');
  assert.equal(settings.listen, false);
});

test('detailed logs are off by default', () => assert.equal(defaults.debugMode, false));
