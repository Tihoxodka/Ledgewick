/** The texts of the app live in packs/languages: every key that the code, the pages and the helpers name is there. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import en from '../../../packs/languages/en/app.json' with { type: 'json' };
import enLinux from '../../../packs/languages/en/linux.json' with { type: 'json' };
import ru from '../../../packs/languages/ru/app.json' with { type: 'json' };
import ruLinux from '../../../packs/languages/ru/linux.json' with { type: 'json' };
import { inGender, type Key, LANGUAGES, localizeWardrobeCategory, t, useGender, useLanguage, useSystem, useTexts } from '../src/i18n/index.ts';
import { decide, preview } from '../src/main/mac-policy.ts';
import { questionFor } from '../src/main/mac-questions.ts';
import { parseResult } from '../src/main/mac-run.ts';
import { MAC_TOOLS } from '../src/mac-tools.ts';
import { requestedGesture } from '../src/renderer/gestures.ts';

const sources = (dir: string, ending: string) => readdirSync(dir, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith(ending)).map((name) => readFileSync(join(dir, name), 'utf8')).join('\n');
const code = sources('src', '.ts');
const pages = sources('src', '.html');
const swift = readFileSync('native/mac_tools.swift', 'utf8').replaceAll('\\"', '"');
const linux = readdirSync('native/linux', { withFileTypes: true }).filter((item) => item.isFile()).map(({ name }) => readFileSync(join('native/linux', name), 'utf8')).join('\n');
const all = (text: string, pattern: RegExp) => [...text.matchAll(pattern)].map((m) => m[1]);

test('every text named by the pages, the helpers and the scripts for Mail and Safari is in the pack', () => {
  const inPages = all(pages, /\bdata-(?:text|title|placeholder|label)="([^"]+)"/g);
  const errors = [...all(swift, /\bfail\(\s*"([^"]+)"/g), ...all(swift, /"code":\s*"([^".]+)"/g), ...all(code, /ok: false,\s+(?:permission: '\w+',\s+)?code: '([^']+)'/g),
    ...all(linux, /\bRefusal\(\s*"([^"]+)"/g), ...all(linux, /"code":\s*"([^".]+)"/g)];
  assert.ok(inPages.length > 30 && errors.length > 60, `${inPages.length} in the pages, ${errors.length} errors`);
  const known = new Set(Object.keys(ru));
  assert.deepEqual([...inPages, ...errors.map((e) => `error.${e}`)].filter((key) => !known.has(key)), []);
  assert.doesNotMatch(swift, /[а-яё]/i, 'the helper knows no language');
  // Those for Linux only recognise a password field and a mailing by the word, in several languages at once
  assert.doesNotMatch(linux.replace(/^(?:SECRET|MAILING) = .*$/gm, ''), /[а-яё]/i);
});

test('no text of the pack is left without use', () => {
  const byName = /^(?:state|wardrobe)\./; // the name is put together: state.idle, wardrobe.clothes/coat
  const everywhere = `${code}\n${pages}`;
  const unused = Object.keys(ru).filter((key) => !byName.test(key) && !['\'', '"'].some((q) => everywhere.includes(q + key + q))
    && !(key.startsWith('words.') && everywhere.includes(`'${key.slice(6)}'`))
    && !(key.startsWith('error.') && [swift, linux, code].some((s) => s.includes(`"${key.slice(6)}"`) || s.includes(`'${key.slice(6)}'`))));
  assert.deepEqual(unused, []);
});

test('the English texts take the same values as the Russian ones and have no Russian letter', () => {
  const values = (text: string) => all(text, /(?<!p)\{(\w+)\}/g).sort();
  const spared = ['setup.name.forms', 'setup.name.to', 'setup.name.with', 'setup.name.latin', 'setup.name.latin.hint',
    'setup.you.stress', 'setup.you.stress.hint', 'setup.you.swedish', 'setup.vowels']; // English has no such fields
  assert.deepEqual(Object.keys(en), Object.keys(ru));
  for (const key of Object.keys(ru) as Key[]) {
    if (spared.includes(key)) { assert.equal(en[key], '', key); continue; }
    assert.ok(en[key].trim() && ru[key].trim(), key);
    assert.doesNotMatch(en[key], /[а-яё]/i, key);
    assert.deepEqual([...new Set(values(en[key]))], [...new Set(values(ru[key]))], key);
    if (key.startsWith('words.')) assert.doesNotThrow(() => new RegExp(en[key], 'iu'), key);
  }
  assert.deepEqual(LANGUAGES, [{ id: 'ru', title: 'Русский' }, { id: 'en', title: 'English' }]);
});

test('in English the app speaks English and understands it', () => {
  useLanguage('en');
  try {
    assert.equal(t('menu.memory'), 'What she remembers…');
    useGender('male');
    assert.equal(t('menu.memory'), 'What he remembers…');
    assert.equal(questionFor('mail_draft', { to: 'ann@example.com', subject: 'Hello', content: 'Hi' }).title, 'Create a draft in Apple Mail?');
    for (const [asked, clip] of [['Could you dance for me?', 'rumba'], ['Turn around, please', 'catwalkTwist'], ['Fix your hair', 'hairFlip'],
      ['Blow me a kiss', 'blowKiss'], ['Strike a pose!', 'modelPose'], ['Do a salsa dance', 'salsa']]) {
      assert.equal(requestedGesture(asked)?.clip, clip, asked);
    }
    for (const said of ['How do I turn off the lights?', 'She likes ballet', 'What is a pose estimator?', 'Станцуй, пожалуйста']) assert.equal(requestedGesture(said), null, said);
  } finally {
    useLanguage('ru');
    useGender('female');
  }
});

test('on Linux the texts speak of its programs, on a Mac they stay as they are', () => {
  for (const [language, texts, { app, replace }] of [['ru', ru, ruLinux], ['en', en, enLinux]] as const) {
    assert.deepEqual(Object.keys(app).filter((key) => !Object.hasOwn(texts, key)), [], language);
    for (const [pattern] of replace) assert.doesNotThrow(() => new RegExp(pattern, 'gm'), pattern);
  }
  try {
    for (const [language, hidden] of [['ru', ru], ['en', en]] as const) {
      useLanguage(language);
      const onMac = Object.keys(ru).map((key) => t(key as Key));
      useSystem('linux');
      useLanguage(language);
      // Phone messages exist only on a Mac, nothing on Linux shows these. And VRoid Studio is really for macOS
      const left = (Object.keys(hidden) as Key[]).filter((key) => /Safari|Finder|TextEdit|Apple Mail|macOS|Messages\.app/.test(t(key)));
      assert.deepEqual(left.filter((key) => !/messages|^setup.model.own.install$/.test(key)), [], language);
      useSystem('mac');
      useLanguage(language);
      assert.deepEqual(Object.keys(ru).map((key) => t(key as Key)), onMac);
    }
  } finally {
    useSystem('mac');
    useLanguage('ru');
  }
});

test('values are put into a text once, foreign words in braces stay as they are', () => {
  assert.equal(t('error.app-not-running', { app: '{app} {x}' }), 'Приложение «{app} {x}» не запущено');
  assert.equal(t('error.app-not-running'), 'Приложение «{app}» не запущено');
  assert.equal(t('nothing' as Key), 'nothing');
});

test('the texts speak of the character in its own gender', () => {
  assert.equal(inGender('{Она|Он} сказал{а|}: {"a": 1} {name}', 'male'), 'Он сказал: {"a": 1} {name}');
  assert.equal(inGender('{She|He|It} is here', 'female'), 'She is here');
  assert.equal(inGender('{She|He|It} is here', 'male'), 'He is here');
  assert.equal(inGender('{She|He|It} is here', 'neutral'), 'It is here');
  assert.equal(inGender('Сказал{а|}', 'neutral'), 'Сказал', 'without a third form the second one');
  assert.equal(t('menu.memory'), 'Что она помнит…');
  useGender('male');
  try {
    assert.equal(t('menu.memory'), 'Что он помнит…');
    assert.equal(t('why.foreign', { source: '{a|b}' }).includes('он читал чужой текст ({a|b})'), true, 'a value stays as it is');
    for (const key of Object.keys(ru) as Key[]) assert.doesNotMatch(t(key), /\{[^{}"]*\|/, key);
  } finally {
    useGender('female');
  }
});

test('an error of a helper comes as a code and leaves as words', () => {
  assert.deepEqual(
    parseResult('{"ok":false,"code":"letter-not-found","values":{"id":7}}'),
    { ok: false, error: 'Письмо с id=7 не найдено' },
  );
  assert.deepEqual(
    parseResult('{"ok":false,"code":"mail-closed","permission":"mail"}'),
    { ok: false, permission: 'mail', error: t('error.mail-closed') },
  );
  // Several fields at once: every one has its own result
  assert.deepEqual(
    parseResult('{"ok":true,"data":{"app":"Notes","results":[{"ok":true,"path":"1"},{"ok":false,"path":"2","code":"field-changed"}]}}'),
    { ok: true, data: { app: 'Notes', results: [{ ok: true, path: '1' }, { ok: false, path: '2', error: 'Окно изменилось, поле уже другое' }] } },
  );
  assert.equal(parseResult('not json'), undefined);
});

/** A made-up language: the Russian pack in Armenian letters. Whatever still asks for Russian stays Russian */
const RUSSIAN = 'абвгдежзийклмнопрстуфхцчшщъыьэюяё';
const other = (text: string) => text.replace(/[а-яё]/gi, (c) => {
  const code = 0x561 + RUSSIAN.indexOf(c.toLowerCase());
  return String.fromCodePoint(c === c.toLowerCase() ? code : code - 0x30);
});

test('in a second language nothing asks for Russian', () => {
  assert.equal(other('Ёж, обед'), 'Ցէ, կբզե');
  useTexts({ ...Object.fromEntries(Object.entries(ru).map(([key, text]) => [key, other(text)])), language: 'zz', locale: 'sv-SE' });
  try {
    const args = {
      titles: Array.from({ length: 15 }, () => 'a'), due: '2026-12-24T10:00', start: '2026-12-24', list: 'b', content: 'c'.repeat(400),
      query: 'd', sender: 'e', url: 'http://192.168.1.1/', mode: 'overwrite', fields: [{ value: 'x' }], label: 'f', text: 'g', question: 'h',
    };
    const now = { targetExists: true, kind: 'program', commandWindow: true, button: '', foreignNow: t('foreign.mail'), seesScreen: true } as const;
    const target = { app: 'Notes', pid: 1, windowTitle: 'w', element: { label: '', role: 'AXButton' }, fields: [{ found: false }] };
    const shown = [...Object.keys(MAC_TOOLS), 'unknown'].flatMap((tool) => [
      questionFor(tool, args, { path: '/a/b', kind: 'program', target, files: ['i'], provider: 'Claude' }), questionFor(tool, {}),
      decide(tool, args, { ...now, mode: 'autonomous' }).why, decide(tool, {}, { ...now, kind: 'link', mode: 'smart' }).why,
    ]);
    const errors = all(swift, /\bfail\(\s*"([^"]+)"/g).map((code) => parseResult(JSON.stringify({ ok: false, code })));
    const seen = JSON.stringify([shown, errors, preview('j'.repeat(400)), localizeWardrobeCategory('hair')]);
    assert.match(seen, /[ա-և]/);
    assert.doesNotMatch(seen, /[а-яё]/i);
    // Words that start a movement: of this language and no longer of the other
    assert.equal(requestedGesture(other('Станцуй, пожалуйста'))?.clip, 'rumba');
    assert.equal(requestedGesture('Станцуй, пожалуйста'), null);
  } finally {
    useTexts(ru);
  }
  assert.equal(requestedGesture('Станцуй, пожалуйста')?.clip, 'rumba');
});
