import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  emergencyNumber, listOf, putStressed, type ReadyCharacter, readyFor, serverAddress, stressedForms, stressIn, vowelsOf, withPlus,
} from '../src/setup.ts';

const VOWELS = 'aeiou';

test('the address of the server as people write it', () => {
  assert.equal(serverAddress('192.168.1.5'), 'ws://192.168.1.5:12393/client-ws');
  assert.equal(serverAddress(' http://brain:9000/ '), 'ws://brain:9000/client-ws');
  assert.equal(serverAddress('wss://brain.example/talk'), 'wss://brain.example/talk');
  assert.equal(serverAddress('192.168.1.5:9000#abc.def'), 'wss://192.168.1.5:9000/client-ws#abc.def', 'with a code it is encrypted');
  assert.equal(serverAddress('brain#abc.def'), 'wss://brain:12393/client-ws#abc.def');
  assert.equal(serverAddress(''), undefined);
  assert.equal(serverAddress('not an address'), undefined);
});

test('the stressed vowel of a name', () => {
  assert.deepEqual(vowelsOf('Marina', VOWELS), [1, 3, 5]);
  assert.deepEqual(vowelsOf('Max', VOWELS), [], 'one vowel: nothing to choose');
  assert.deepEqual(vowelsOf('Anna Maria', VOWELS), [], 'several words are read as they are');
  assert.equal(withPlus('Marina', 3), 'Mar+ina');
  assert.equal(stressIn(['+Olga', 'Mar+ina'], 'marina'), 3);
  assert.equal(stressIn(['Marina'], 'Marina'), undefined);
  assert.equal(stressIn([], 'Marina'), undefined);
});

test('every form of the name is marked for the voice on the Mac', () => {
  assert.deepEqual(stressedForms('Marina', 3, ['Marine', 'Marinoj', 'Marina'], VOWELS), ['marIna', 'marIne', 'marInoj']);
  assert.deepEqual(stressedForms('Ilja', 3, ['Ilji', 'Iljoj'], VOWELS), ['iljA', 'iljI', 'iljOj'], 'the ending is stressed in every form');
  assert.deepEqual(stressedForms('Olga', 0, ['Olge'], VOWELS), [], 'a capital first letter says it already');
  assert.equal(putStressed('dOma mArina\nkofE\n', ['marIna']), 'dOma kofE marIna\n');
  assert.equal(putStressed('', ['marIna']), 'marIna\n');
});

test('ready characters: of the right gender, and those of animals not for people', () => {
  const one = { title: '{Calm|Quiet}', about: '', text: '{She|He} reads.', interests: '', avoid: '', manner: {} };
  const ready: ReadyCharacter[] = [{ ...one, id: 'a', whose: 'human' }, { ...one, id: 'b', whose: 'other' }, { ...one, id: 'c' }];
  assert.deepEqual(readyFor(ready, 'male', true).map(({ id, title, text }) => [id, title, text]), [['a', 'Quiet', 'He reads.'], ['c', 'Quiet', 'He reads.']]);
  assert.deepEqual(readyFor(ready, 'female', false).map(({ id, text }) => [id, text]), [['b', 'She reads.'], ['c', 'She reads.']]);
});

test('small things the window fills in', () => {
  assert.equal(emergencyNumber('US'), '911');
  assert.equal(emergencyNumber('SE'), '112');
  assert.deepEqual(listOf('one, two;two\n three ,'), ['one', 'two', 'three']);
});

test('the page has every field its code asks for', () => {
  const code = readFileSync(new URL('../src/renderer/setup.ts', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../src/renderer/setup.html', import.meta.url), 'utf8');
  const ids = [...code.matchAll(/(?:input\('|\$(?:<\w+>)?\('#)([\w-]+)'/g)].map((m) => m[1]);
  assert.ok(ids.length > 40);
  for (const id of ids) assert.ok(page.includes(`id="${id}"`), `there is no #${id}`);
});
