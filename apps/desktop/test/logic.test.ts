import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agySaving, askAgy, askAgyDocument, cancelAgy, parseAgy, parseAgyUsage, refreshAgyUsage,
} from '../src/main/agy.ts';
import { askClaude, cancelClaude, parse, saving } from '../src/main/claude.ts';
import { MacAssistant } from '../src/main/mac-assistant.ts';
import { checkFileAccess } from '../src/main/mac-policy.ts';
import { incognitoModel, vrmName } from '../src/main/vrm-file.ts';
import { wardrobeLabels } from '../src/main/wardrobe-labels.ts';
import { Object3D, Quaternion, Vector3 } from 'three';
import {
  Conversation, encodePcm16, hasSpeakableText, MAX_MERGED_AUDIO_SAMPLES, mergeVoiceAudio, VOICE_CONTINUATION_MS,
  VOICE_GAP_SAMPLES,
} from '../src/renderer/conversation.ts';
import { Gestures, requestedGesture } from '../src/renderer/gestures.ts';
import type { PreparedVoice } from '../src/renderer/local-voice.ts';
import { Roam } from '../src/renderer/roam.ts';
import { STAND_INS, withStandIns } from '../src/motion-roles.ts';
import { Motion } from '../src/renderer/motion.ts';
import { workPose } from '../src/renderer/work-pose.ts';
import { type Cue, shouldSpeakUp, shouldTease, Teaser } from '../src/renderer/proactive.ts';
import { ChatHistory } from '../src/chat-history.ts';
import { fileName, keepPicture } from '../src/picture-files.ts';
import { MAC_TOOLS, workModeFor } from '../src/mac-tools.ts';
import { matchesDebugFilter, newTraceId, sanitizeDebugValue } from '../src/debug-sanitize.ts';
import { localizeWardrobeCategory, localizeWardrobeItem } from '../src/i18n/index.ts';
import {
  allowsProactive, evalCondition, filterWear, groupWardrobe, isHiddenWear, isWatchIgnoredApp,
  isWatchMediaApp, normalizeTalkMode, putOn, sanitizeWatchAppContext, usesMic, usesVoiceOutput,
} from '../src/settings.ts';

/** A pretend voice on the Mac: synth prepares a sentence, play plays it */
const macVoice = (synth: (text: string, emotion?: string) => Promise<string | null>, play: (audio: string) => Promise<void> = async () => {}) =>
  (text: string, emotion?: string): PreparedVoice => {
    const made = synth(text, emotion);
    return {
      play: async (onFirstAudio) => {
        const audio = await made;
        if (!audio) return;
        onFirstAudio();
        await play(audio);
      },
    };
  };

/** A conversation with a fake server: sent is what left, server() is what came. */
function setup() {
  const sent: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const lines: string[] = [];
  let finish = () => {};
  let answer = (_a: any) => {};
  const questions: string[] = [];
  const abouts: unknown[] = [];
  const timers: unknown[] = [];
  const asked: string[] = [];
  const names: object[] = [];
  const speaks: object[] = [];
  const c = new Conversation({
    onState() {}, onError() {},
    onLine: (l) => lines.push(l.text),
    play: () => new Promise<void>((r) => { finish = r; }),
    stop: () => finish(),
    onReady() {},
    onCharacter: (her) => names.push(her),
    onSpeaks: (now) => speaks.push(now),
    askClaude: (q, about) => { questions.push(q); abouts.push(about); return new Promise((r) => { answer = r; }); },
    onTimer: (timer) => timers.push(timer),
    onTimersCancelled: (ids) => timers.push(ids),
    cancelClaude() {},
    onMode: (mode) => asked.push(mode),
  });
  c.connect('ws://x');
  const server = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const audio = (text: string) => server({ type: 'audio', audio: 'x', display_text: { text }, actions: { expressions: ['joy'] } });
  const control = (text: string) => server({ type: 'control', text });
  const tick = () => new Promise((r) => setImmediate(r));
  server({ type: 'set-model-and-conf', conf_uid: 'a' });
  return { c, abouts, timers, names, speaks, sent, lines, server, audio, control, tick, finish: () => finish(), questions, asked, answer: (a: object) => answer(a), types: () => sent.map((m) => m.type) };
}

test('lines go one after another, the server is told after the last one', async () => {
  const t = setup();
  t.control('conversation-chain-start');
  t.audio('[smirk] раз');
  t.audio('два');
  t.server({ type: 'backend-synth-complete' });
  await t.tick();
  assert.deepEqual(t.lines, ['раз']);
  assert.ok(!t.types().includes('frontend-playback-complete'));
  t.finish(); await t.tick();
  assert.deepEqual(t.lines, ['раз', 'два']);
  t.finish(); await t.tick();
  assert.ok(t.types().includes('frontend-playback-complete'));
  assert.equal(t.c.state, 'speaking');
  t.control('conversation-chain-end');
  assert.equal(t.c.state, 'idle');
});

test('the server sets and cancels kitchen timers, a search for a recipe is asked for in its own way', async () => {
  const t = setup();
  t.server({ type: 'timer', id: 'a', seconds: 300, step: 2 });
  t.server({ type: 'timer-cancel', ids: ['a'] });
  t.server({ type: 'claude-ask', id: 'q', question: 'Рецепт: плов.', about: 'recipe' });
  t.server({ type: 'claude-ask', id: 'w', question: 'Что такое ледник?' });
  await t.tick();
  assert.deepEqual(t.timers, [{ id: 'a', seconds: 300, step: 2 }, ['a']]);
  assert.deepEqual(t.abouts, ['recipe', undefined]);
});

test('an interruption: the rest of the old reply is not played, the new one is', async () => {
  const t = setup();
  t.control('conversation-chain-start');
  t.audio('старое');
  await t.tick();
  t.c.userStartedSpeaking();
  t.audio('опоздавшее');
  t.control('conversation-chain-end');
  await t.tick();
  assert.deepEqual(t.sent.slice(-2), [{ type: 'interrupt-signal', text: 'старое' }, { type: 'user-speaks' }]);
  assert.equal(t.c.state, 'listening');
  const sample = new Float32Array(5000);
  sample[0] = -1;
  sample[1] = 0.5;
  sample[2] = 1;
  t.c.userStoppedSpeaking(sample, [], [{ app: 'Telegram', text: 'привет' }]);
  assert.deepEqual(t.types().slice(-2), ['mic-audio-data', 'mic-audio-end']);
  const pcmBytes = Uint8Array.fromBase64(t.sent.at(-2).pcm16);
  const pcm16 = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength / 2);
  assert.equal(pcm16.length, 5000);
  assert.equal(pcm16[0], -32768);
  assert.ok(Math.abs(pcm16[1] - 16384) <= 1);
  assert.equal(pcm16[2], 32767);
  assert.equal(encodePcm16(new Float32Array([0])), 'AAA=');
  assert.deepEqual(t.sent.at(-1).screen, [{ app: 'Telegram', text: 'привет' }]);
  t.control('conversation-chain-start');
  t.audio('новое');
  await t.tick();
  assert.deepEqual(t.lines, ['старое', 'новое']);
});

test('after a break the conversation goes on, another character starts a new one', () => {
  const t = setup();
  assert.equal(t.types().at(-2), 'create-new-history'); // 'mode' comes last
  t.server({ type: 'new-history-created', history_uid: 'h1' });
  t.server({ type: 'set-model-and-conf', conf_uid: 'a' });
  assert.deepEqual(t.sent.at(-2), { type: 'fetch-and-set-history', history_uid: 'h1' });
  t.server({ type: 'set-model-and-conf', conf_uid: 'b', character: { name: 'Ада', to: 'Аде' } });
  assert.equal(t.types().at(-2), 'create-new-history'); // 'mode' comes last
  assert.deepEqual(t.names, [{ name: 'Ада', to: 'Аде', with: 'Ада', gender: 'female' }]);
  // Until somebody has set the server up, its language is nobody's choice. An old server says nothing and teaches Swedish
  t.server({ type: 'set-model-and-conf', conf_uid: 'a', set_up: false, language: 'ru', lesson: true });
  t.server({ type: 'set-model-and-conf', conf_uid: 'a', set_up: true, language: 'en', lesson: false });
  assert.deepEqual(t.speaks.at(0), { language: undefined, lesson: true });
  assert.deepEqual(t.speaks.slice(-2), [{ language: undefined, lesson: true }, { language: 'en', lesson: false }]);
});

test('speaks first only after a pause and when somebody is there to listen', () => {
  const s = { enabled: true, state: 'idle', silentMs: 600_000, pauseMinutes: 10, userIdleSeconds: 5, busy: false };
  assert.equal(shouldSpeakUp(s), true);
  assert.equal(shouldSpeakUp({ ...s, silentMs: 599_000 }), false);
  assert.equal(shouldSpeakUp({ ...s, enabled: false }), false);
  assert.equal(shouldSpeakUp({ ...s, state: 'speaking' }), false);
  assert.equal(shouldSpeakUp({ ...s, userIdleSeconds: 300 }), false);
  assert.equal(shouldSpeakUp({ ...s, busy: true }), false, 'a call');
});

test('teases seldom, does not interrupt, is silent during a call', () => {
  const s = { enabled: true, state: 'idle', silentMs: 180_000, userIdleSeconds: 5, busy: false, waiting: false, sinceTeaseMs: 1_200_000 };
  assert.equal(shouldTease(s), true);
  for (const no of [{ enabled: false }, { state: 'speaking' }, { state: 'offline' }, { waiting: true }, { busy: true },
    { silentMs: 179_000 }, { sinceTeaseMs: 1_199_000 }, { userIdleSeconds: 120 }]) {
    assert.equal(shouldTease({ ...s, ...no }), false, JSON.stringify(no));
  }
});

test('occasions for a tease: a new program, a long stay, jumping about; never the same program twice in a row', () => {
  const min = 60_000;
  const t = new Teaser();
  t.see('Code', 0);
  assert.equal(t.cue(2 * min), undefined, 'the first program is no occasion');
  t.see('Почта', 10 * min);
  assert.equal(t.cue(10.5 * min), undefined, 'only a glance');
  const cue = t.cue(11 * min)!;
  assert.deepEqual(cue, { kind: 'switch', apps: ['Почта'] });
  assert.equal(t.cue(16 * min), undefined, 'no longer news');
  t.teased(cue, 11 * min);
  t.see('Code', 20 * min);
  t.see('Почта', 21 * min);
  assert.equal(t.cue(22 * min), undefined, 'there was a joke about mail already');
  t.see('Code', 30 * min);
  assert.deepEqual(t.cue(75 * min), { kind: 'long', apps: ['Code'] });
  t.left();
  t.see('Code', 80 * min);
  assert.equal(t.cue(82 * min), undefined, 'back to the same one');
  for (let i = 0; i < 8; i++) t.see(i % 2 ? 'Code' : 'Safari', 90 * min + i * 10_000);
  const hop = t.cue(92 * min)!;
  assert.deepEqual([hop.kind, hop.apps.toSorted()], ['hop', ['Code', 'Safari']]);
  t.teased(hop, 92 * min);
  assert.notEqual(t.cue(92 * min)?.kind, 'hop');
});

test('an event has a type: the app names what happened and does not describe it', () => {
  const t = setup();
  t.c.tell({ event: 'first-start', facts: 2 });
  assert.deepEqual([t.sent.at(-1), t.c.state], [{ type: 'event', event: 'first-start', facts: 2 }, 'thinking']);
});

test('the pose follows the tool and not its label', () => {
  const poses = Object.groupBy(Object.entries(MAC_TOOLS), ([tool, { category }]) => workModeFor({ active: true, tool, category }));
  assert.deepEqual(poses.write?.map(([tool]) => tool), [
    'reminders_list', 'reminders_create_list', 'reminders_add', 'reminders_complete', 'calendar_add', 'calendar_move', 'mail_draft',
    'fs_write', 'expense_add',
  ]);
  assert.deepEqual(poses.ui?.map(([tool]) => tool), ['ui_inspect', 'ui_set_values', 'ui_type_text', 'ui_click']);
  assert.equal(workModeFor({ active: false }), 'none');
});

test('Quiet: stops speech and waiting, starts nothing, then all is as before', async () => {
  const t = setup();
  t.control('conversation-chain-start');
  t.audio('раз');
  t.audio('два');
  await t.tick();
  t.c.setQuiet(true);
  await t.tick();
  assert.deepEqual(t.sent.at(-1), { type: 'interrupt-signal', text: 'раз' });
  assert.deepEqual([t.c.state, t.lines], ['idle', ['раз']]);
  const sent = t.sent.length;
  t.c.tell({ event: 'set-up' });
  t.c.speakUp([], []);
  t.c.userStartedSpeaking();
  t.server({ type: 'claude-ask', id: '1', question: 'Что такое ледник?' });
  t.control('conversation-chain-start'); // the server replied before it learned about Quiet
  t.audio('опоздавшее');
  await t.tick();
  assert.deepEqual([t.c.state, t.lines, t.sent.length, t.questions], ['idle', ['раз'], sent, []]);
  t.c.setQuiet(false);
  t.c.tell({ event: 'set-up' });
  t.control('conversation-chain-start');
  t.audio('снова');
  await t.tick();
  assert.deepEqual([t.c.state, t.lines], ['speaking', ['раз', 'снова']]);
});

test('Quiet while waiting for the server or Claude', async () => {
  const t = setup();
  t.server({ type: 'claude-ask', id: '1', question: 'Что такое ледник?' });
  t.c.tell({ event: 'set-up' });
  assert.deepEqual([t.c.state, t.c.waiting], ['thinking', true]);
  t.c.setQuiet(true);
  t.answer({ text: 'Лёд.' });
  await t.tick();
  assert.deepEqual([t.c.state, t.c.waiting, t.types().at(-1)], ['idle', false, 'interrupt-signal']);
  t.c.setQuiet(false);
  await t.tick();
  assert.ok(!t.types().includes('claude-answer'));
});

test('a lesson: interrupts, tells the server and greets, goes on after a break', async () => {
  const t = setup();
  t.control('conversation-chain-start');
  t.audio('раз');
  await t.tick();
  t.c.setMode('teacher');
  assert.deepEqual(t.types().slice(-3), ['interrupt-signal', 'mode', 'event']);
  assert.deepEqual([t.sent.at(-2), t.c.state], [{ type: 'mode', mode: 'teacher' }, 'thinking']);
  t.server({ type: 'set-model-and-conf', conf_uid: 'a' });
  assert.deepEqual(t.sent.at(-1), { type: 'mode', mode: 'teacher' }); // without a new greeting
  t.server({ type: 'mode', mode: '' }); // asked by voice to end it
  assert.deepEqual(t.asked, ['']);
  t.c.setMode('');
  assert.deepEqual([t.sent.at(-1), t.c.state], [{ type: 'mode', mode: '' }, 'idle']);
  t.server({ type: 'set-model-and-conf', conf_uid: 'a' });
  assert.deepEqual(t.sent.at(-1), { type: 'mode', mode: '' }); // may have been switched off without a connection
});

test('first acquaintance: onNewSession gets the number of facts from new-history-created', () => {
  let seenFacts: number | undefined;
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send() {}
    close() {}
  };
  const c = new Conversation({
    onState() {},
    onLine() {},
    onError() {},
    play: async () => {},
    stop() {},
    onReady() {},
    onNewSession(n) { seenFacts = n; },
    askClaude: async () => ({ text: '' }),
    cancelClaude() {},
    onMode() {},
  });
  c.connect('ws://example');
  socket.onmessage({ data: JSON.stringify({ type: 'new-history-created', history_uid: 'h1', facts_count: 0 }) });
  assert.equal(seenFacts, 0);
});

test('an answer of Claude waits until the user has finished and does not lose the phrase', async () => {
  const t = setup();
  t.server({ type: 'claude-ask', id: '1', question: 'Что такое ледник?' });
  assert.deepEqual(t.questions, ['Что такое ледник?']);
  t.c.userStartedSpeaking();
  t.answer({ text: 'Лёд.' });
  await t.tick();
  assert.equal(t.c.state, 'listening');
  assert.ok(!t.types().includes('claude-answer'));
  t.c.cancelListening();
  assert.deepEqual(t.sent.at(-1), { type: 'claude-answer', id: '1', text: 'Лёд.' });
  assert.equal(t.c.state, 'thinking');
});

test('a cancelled question to Claude gives no answer', async () => {
  const t = setup();
  t.server({ type: 'claude-ask', id: '1', question: 'Что такое ледник?' });
  t.server({ type: 'claude-cancel' });
  t.answer({ text: 'Лёд.' });
  await t.tick();
  assert.ok(!t.types().includes('claude-answer'));
});

test('output of claude: answer, limit and errors', () => {
  const out = (...m: object[]) => ['не json', ...m.map((x) => JSON.stringify(x))].join('\n');
  const limit = (status: string) => ({ type: 'rate_limit_event', rate_limit_info: { status, unifiedWindows: { five_hour: { utilization: 0.7, resetsAt: 5 } } } });
  assert.deepEqual(parse(out(limit('allowed'), { type: 'result', is_error: false, result: ' Лёд. ' })),
    { answer: { text: 'Лёд.' }, windows: [{ utilization: 0.7, resetsAt: 5 }] });
  const error = (m: object) => parse(out({ type: 'result', is_error: true, ...m })).answer;
  assert.deepEqual(error({ api_error_status: 429 }), { error: 'limit' });
  assert.deepEqual(error({ result: 'Not logged in · Please run /login' }), { error: 'login' });
  assert.deepEqual(error({ result: 'API Error: Connection refused' }), { error: 'network' });
  assert.deepEqual(parse(''), { answer: { error: 'network' }, windows: undefined });
});

/** A fake claude: records what it was started with */
function fake(body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-claude-'));
  const file = join(dir, 'claude');
  writeFileSync(file, `#!/bin/sh\n${body.replaceAll('$DIR', dir)}\n`);
  chmodSync(file, 0o755);
  return { file, read: (name: string) => readFileSync(join(dir, name), 'utf8') };
}

test('starting claude: clean environment, an empty folder that is removed, the limit is remembered', async () => {
  process.env.ANTHROPIC_API_KEY = 'чужой ключ';
  const soon = Math.round(Date.now() / 1000) + 600;
  const f = fake(`env > $DIR/env; pwd > $DIR/pwd; ls -A > $DIR/ls; cat > $DIR/question
echo '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"seven_day":{"utilization":0.71,"resetsAt":${soon}}}}}'
echo '{"type":"result","is_error":false,"result":"Лёд."}'`);
  assert.equal(saving(), false);
  assert.deepEqual(await askClaude('--help?', 'токен', undefined, f.file), { text: 'Лёд.' });
  delete process.env.ANTHROPIC_API_KEY;
  assert.equal(f.read('question'), '--help?');
  assert.ok(!f.read('env').includes('ANTHROPIC_API_KEY'));
  assert.equal(f.read('ls'), '');
  assert.equal(existsSync(f.read('pwd').trim()), false);
  assert.equal(saving(), true);
  assert.equal(saving((soon + 1) * 1000), false);
});

test('cancelling stops claude', async () => {
  const f = fake('exec sleep 30');
  const started = Date.now();
  const answer = askClaude('?', 'т', undefined, f.file);
  setTimeout(cancelClaude, 100);
  assert.ok('error' in await answer);
  assert.ok(Date.now() - started < 5000);
});

test('output of agy: answer, errors and quota', () => {
  const ok = JSON.stringify({
    conversation_id: 'e2f19666-7193-4c43-a48a-012ddf04449e',
    status: 'SUCCESS',
    response: ' Одиннадцать крон.\n',
  });
  assert.deepEqual(parseAgy(ok), {
    answer: { text: 'Одиннадцать крон.' },
    conversationId: 'e2f19666-7193-4c43-a48a-012ddf04449e',
  });
  assert.deepEqual(parseAgy(JSON.stringify({ status: 'ERROR', error: 'Quota exceeded 429' })).answer, { error: 'limit' });
  assert.deepEqual(parseAgy(JSON.stringify({ status: 'ERROR', error: 'authentication required' })).answer, { error: 'login' });
  assert.deepEqual(parseAgy('', 'Not signed in').answer, { error: 'login' });
  assert.deepEqual(parseAgy('').answer, { error: 'network' });
  const id = 'e2f19666-7193-4c43-a48a-012ddf04449e';
  const stream = [
    { event: 'init', conversation_id: id, init: { model: 'x' } },
    { event: 'step_update', step_update: { conversation_id: id, state: 'DONE', text_delta: 'Лёд' } },
    { event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: 'Лёд.\n' } },
  ].map((m) => JSON.stringify(m));
  assert.deepEqual(parseAgy(stream.join('\n')), { answer: { text: 'Лёд.' }, conversationId: id });
  assert.deepEqual(parseAgy(stream[0]), { answer: { error: 'network' }, conversationId: id }, 'no answer came: the conversation must be removed all the same');

  const future = new Date(Date.now() + 3600_000).toISOString();
  const usageJson = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { window: 'weekly', remaining_fraction: 0.9, reset_time: future },
              { window: '5h', remaining_fraction: 0.25, reset_time: future },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [{ window: '5h', remaining_fraction: 0.0, reset_time: future }],
          },
        ],
      },
    },
  });
  const parsed = parseAgyUsage(usageJson);
  assert.equal(parsed.windows?.length, 2);
  assert.ok(Math.abs(parsed.windows![1].utilization - 0.75) < 1e-6);
  assert.match(parsed.summary ?? '', /5 часов: осталось 25%/);
});

test('starting agy: no API keys, the empty folder and the temporary conversation are removed, the limit works', async () => {
  process.env.GEMINI_API_KEY = 'чужой ключ';
  process.env.GOOGLE_API_KEY = 'ещё ключ';
  const future = new Date(Date.now() + 3600_000).toISOString();
  const f = fake(`if [ "$1" = "conversations" ]; then
  echo "$*" > $DIR/cleaned
  exit 0
fi
if [ "$1" = "usage" ]; then
  echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"window":"5h","remaining_fraction":0.28,"reset_time":"${future}"}]}]}}}'
  exit 0
fi
env > $DIR/env; pwd > $DIR/pwd; ls -A > $DIR/ls; printf '%s\\n' "$@" > $DIR/args; cat > $DIR/input
echo '{"conversation_id":"12345678-1234-1234-1234-1234567890ab","status":"SUCCESS","response":"Лёд."}'`);
  assert.equal(agySaving(), false);
  assert.deepEqual(await askAgy('Что такое ледник?', undefined, f.file), { text: 'Лёд.' });
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  assert.ok(!f.read('env').includes('GEMINI_API_KEY'));
  assert.ok(!f.read('env').includes('GOOGLE_API_KEY'));
  assert.equal(f.read('ls'), '');
  assert.equal(existsSync(f.read('pwd').trim()), false);
  assert.ok(f.read('args').includes('--disable-slash-commands'));
  assert.ok(f.read('args').includes('gemini-4-hydrogen-low'));
  assert.ok(!f.read('args').includes('ледник'), 'the question is not visible in the process list');
  assert.match(JSON.parse(f.read('input')).message.content, /Что такое ледник\?$/);
  assert.match(f.read('args'), /"allow":\["read_url/);
  await askAgyDocument('Проверь договор', f.file);
  assert.match(f.read('args'), /"deny":\[[^\]]*"read_url\(\*\)"\],"allow":\[\]/, 'text of a document cannot leave in a page address');
  assert.equal(JSON.parse(f.read('input')).message.content, 'Проверь договор');
  // The background cleanup of the temporary conversation
  // The shell makes the file first and writes into it a moment later
  const cleaned = () => existsSync(join(f.file, '..', 'cleaned')) && f.read('cleaned').trim();
  for (let i = 0; i < 80 && !cleaned(); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(f.read('cleaned').trim(), 'conversations clean --yes 12345678-1234-1234-1234-1234567890ab');
  await refreshAgyUsage(f.file);
  assert.equal(agySaving(), true);
  assert.equal(agySaving(Date.parse(future) + 10_000), false);
});

test('cancelling stops agy, and setClaude passes the provider', async () => {
  const f = fake('exec sleep 30');
  const started = Date.now();
  const answer = askAgy('?', undefined, f.file);
  setTimeout(cancelAgy, 100);
  assert.ok('error' in await answer);
  assert.ok(Date.now() - started < 5000);

  const t = setup();
  t.c.setClaude('on', 'gemini');
  assert.deepEqual(t.sent.at(-1), { type: 'claude-status', status: 'on', provider: 'gemini' });
});

test('movements: a clip plays to the end, the transition is smooth, a new clip replaces the old one', () => {
  const nodes: Record<string, Object3D> = { hips: new Object3D(), head: new Object3D() };
  const vrm: any = {
    meta: { metaVersion: '1' },
    humanoid: { normalizedHumanBones: nodes, getNormalizedBoneNode: (n: string) => nodes[n], normalizedRestPose: { hips: { position: [0, 1, 0] } } },
  };
  const turn = (deg: number) => new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (deg * Math.PI) / 180).toArray().map((x) => x * 1e4);
  const clip = (deg: number, loop: boolean) => ({ fps: 10, loop, bones: { head: [...turn(deg), ...turn(deg)] }, hips: [0, 0, 0, 0, 0, 0] });
  const m = new Motion(vrm, { a: clip(0, true), b: clip(90, false) });
  m.play('a', 0);
  m.update(0);
  assert.equal(m.weight('a'), 1, 'a change without a transition');
  const angle = () => (2 * Math.acos(Math.min(1, nodes.head.quaternion.w)) * 180) / Math.PI;
  m.play('нет такого');
  assert.equal(m.current, 'a');
  m.update(5);
  assert.equal(m.done, false);
  m.play('b', 1);
  m.update(0.5);
  assert.ok(Math.abs(angle() - 45) < 0.5);
  m.update(0.5);
  assert.ok(Math.abs(angle() - 90) < 0.5);
  assert.equal(m.done, true);
  assert.equal(nodes.hips.position.y, 1);

  // Turning a bone through the Map index, and the seat (perch) for the legs
  const legNodes: Record<string, Object3D> = {
    hips: new Object3D(),
    head: new Object3D(),
    leftUpperLeg: new Object3D(),
  };
  const vrm2: any = {
    meta: { metaVersion: '1' },
    humanoid: {
      normalizedHumanBones: legNodes,
      getNormalizedBoneNode: (n: string) => legNodes[n],
      normalizedRestPose: { hips: { position: [0, 1, 0] } },
    },
  };
  const seatClip = {
    fps: 10,
    loop: true,
    bones: { leftUpperLeg: [...turn(90), ...turn(90)], head: [...turn(0), ...turn(0)] },
    hips: [0, 0, 0, 0, 0, 0],
  };
  const m2 = new Motion(vrm2, { a: clip(0, true), perch: seatClip });
  m2.play('a', 0);
  m2.seated = true;
  m2.update(1);
  const legAngle = (2 * Math.acos(Math.min(1, legNodes.leftUpperLeg.quaternion.w)) * 180) / Math.PI;
  assert.ok(Math.abs(legAngle - 90) < 0.5, 'the leg takes the perch pose');
  m2.add('head' as any, 0, Math.PI / 2, 0);
  const headAngle = (2 * Math.acos(Math.min(1, legNodes.head.quaternion.w)) * 180) / Math.PI;
  assert.ok(Math.abs(headAngle - 90) < 0.5, 'add() turns a bone through the Map');
});

test('gestures: fitting, never twice in a row, softly interrupted; with nobody there sits down and dozes', () => {
  const g = new Gestures(() => 0);
  let now = 0;
  const step = (ms: number, s: object = {}) => {
    now += ms;
    return g.update({ now, state: 'idle', waiting: false, quietMs: 0, done: false, perched: false, ...s })?.clip;
  };
  const line = (text: string, emotion = 'neutral', found = false) => g.line({ text, emotion, found, audio: null }, now);
  step(0);

  step(0, { state: 'thinking' });
  assert.equal(step(300, { state: 'thinking' }), undefined, 'a quick reply: the hand does not twitch');
  assert.equal(step(900, { state: 'thinking' }), 'think');
  line('Привет, Гоша.', 'joy');
  assert.equal(step(10, { state: 'speaking' }), 'wave');
  assert.equal(step(100, { state: 'listening' }), 'stand', 'interrupted');
  line('Привет ещё раз.');
  assert.equal(step(100, { state: 'speaking' }), 'nodYes', 'greetings do not repeat the same clip');

  line('Этого я не помню.');
  assert.equal(step(100, { state: 'speaking' }), 'shrug');
  assert.equal(step(1600, { state: 'speaking', done: true }), 'stand', 'played to the end');
  line('Я правда не знаю.');
  assert.equal(step(100, { state: 'speaking' }), undefined, 'not the same movement in a row');
  line('Какая прелесть!', 'joy');
  assert.equal(step(100, { state: 'speaking' }), undefined, 'gestures are rare');
  line('Пока ты работал, снег растаял.', 'fear', true);
  assert.equal(step(100, { state: 'speaking' }), 'pointUp', 'an answer of Claude; "пока" is not a goodbye here');
  step(3000, { state: 'speaking', done: true });
  now += 20_000;
  line('Нет, код не диктуй.', 'anger');
  assert.equal(step(0, { state: 'speaking' }), 'no');
  assert.equal(step(2000, { done: true }), 'stand');
  assert.equal(step(100, { waiting: true }), 'think', 'waits for Claude');
  assert.equal(step(100), 'stand');
  assert.equal(step(60_000), 'lookAround');
  assert.equal(step(9000), 'stand');

  assert.equal(step(0, { quietMs: 11 * 60_000 }), 'sitDown');
  assert.equal(step(100, { quietMs: 11 * 60_000 }), undefined, 'sits down to the end');
  assert.equal(step(900, { quietMs: 11 * 60_000, done: true }), 'sit');
  assert.equal(step(900, { quietMs: 21 * 60_000 }), 'doze');
  line('Доброе утро!');
  assert.equal(step(100, { state: 'speaking' }), 'standUp', 'stands up first');
  assert.equal(step(900, { state: 'speaking', done: true }), 'wave');

  assert.equal(step(100, { state: 'offline' }), 'stand');
  assert.equal(step(6000, { state: 'offline' }), 'sitDown');
  assert.equal(step(900, { state: 'offline', done: true }), 'doze');

  g.resume(now); // fell from the window and stood up
  assert.equal(step(100), 'stand');
  assert.equal(step(100, { perched: true }), 'sit', 'on the edge of a window the hands are on the knees');
  line('Этого я не знаю.');
  assert.equal(step(100, { perched: true, state: 'speaking' }), 'shrug', 'the gestures are the same');
  assert.equal(step(2000, { perched: true, done: true }), 'sit');
  assert.equal(step(100, { perched: true, quietMs: 21 * 60_000 }), 'doze', 'dozes at once, it already sits');
  assert.equal(g.free, false);
  assert.equal(step(100, { perched: true }), 'sit', 'and does not stand up when it wakes');
});

/** A screen of 2000x1000, the character 400 high: the floor at y=600, sits 200 below the top of its window */
function walker(random: () => number, windows: object[] = []) {
  const r = new Roam(random);
  Object.assign(r, { height: 400, seatLine: 200 });
  const place = (x = 500, y = 600): any => ({ area: { x: 0, y: 0, w: 2000, h: 1000 }, x, y, windows });
  let now = 0;
  const step = (s: object = {}, dt = 0.02) => r.update({ now: (now += dt * 1000), dt, step: 4, calm: true, done: false, ...s });
  const until = (phase: string, s: object = {}) => {
    for (let i = 0; i < 2000 && r.phase !== phase; i++) step(s);
    assert.equal(r.phase, phase);
  };
  return { r, place, step, until, now: () => now };
}
const win = (id: number, x: number, y: number, w: number, h = 300) => ({ id, app: 'x', x, y, w, h });

test('a walk: not at once, arrives, stops when somebody speaks', () => {
  const t = walker(() => 0.5);
  t.r.settle(t.place(), 0);
  assert.equal(t.r.phase, 'stand');
  assert.equal(t.r.due(60_000, true), false, 'has only just come');
  assert.equal(t.r.due(5 * 60_000, true), true);
  assert.equal(t.r.due(5 * 60_000, false), false);
  assert.equal(t.r.due(5 * 60_000 + 10_000, true), false, 'does not leave right after a talk');
  t.r.go(t.place(), t.now());
  assert.equal(t.step(), 'walk');
  assert.equal(t.r.facing, 1, 'to the side with more space');
  t.until('stand');
  assert.equal(t.r.x, 1000);
  assert.equal(t.r.facing, 0);
  t.r.go(t.place(1000), t.now());
  t.step();
  assert.equal(t.step({ calm: false }), undefined);
  assert.equal(t.r.phase, 'stand');
  t.r.enabled = false;
  assert.equal(t.r.due(1e9, true), false);
});

test('a walk: jumps onto a window, rides along with it, falls when it is gone', () => {
  const t = walker(() => 0, [win(1, 900, 500, 600)]);
  t.r.settle(t.place(), 0);
  t.r.go(t.place(), t.now());
  assert.ok(t.r.watching);
  t.until('jump');
  assert.equal(t.r.facing, 0);
  t.step({ done: true });
  let top = Infinity;
  for (let i = 0; i < 500 && t.r.phase === 'air'; i++) { t.step(); top = Math.min(top, t.r.y); }
  assert.equal(t.r.phase, 'perch');
  assert.equal(t.r.y, 300);
  assert.ok(top < 300 && top > 250, 'a little above the edge, then down');
  const { x } = t.r;
  t.r.windows([win(1, 950, 450, 600)], t.now());
  assert.deepEqual([t.r.phase, t.r.x, t.r.y], ['perch', x + 50, 250]);
  t.r.windows([win(2, 0, 100, 500), win(1, 950, 450, 600)], t.now());
  assert.equal(t.r.phase, 'perch', 'a neighbouring window does not matter');
  t.r.windows([win(3, 900, 300, 600), win(1, 950, 450, 600)], t.now());
  assert.equal(t.r.phase, 'air', 'the edge was covered');
  t.until('land');
  assert.equal(t.r.y, 600);
  assert.equal(t.step({ done: true }), undefined);
  assert.equal(t.r.watching, false);
});

test('a walk: the window goes into the Dock or changes its size', () => {
  const sat = () => {
    const t = walker(() => 0.5, [win(1, 900, 500, 600)]);
    t.r.grab();
    t.r.settle(t.place(1000, 200), 0, true);
    t.until('perch');
    return t;
  };
  const before = win(1, 900, 500, 600);
  const t = sat();
  const { x } = t.r;
  t.r.windows([{ ...before, x: 1000, y: before.y + 190, w: 450, h: before.h - 110 }], t.now());
  assert.deepEqual([t.r.phase, t.r.x], ['air', x], 'does not follow it sideways');
  const t2 = sat();
  t2.r.windows([{ ...before, y: before.y + 50, h: before.h - 50 }], t2.now());
  assert.equal(t2.r.phase, 'perch', 'the top edge was lowered: goes on sitting');
});

test('a walk: let go above a window, at the edge of the screen, under another window', () => {
  const drop = (x: number, y: number, windows: object[], released = true) => {
    const t = walker(() => 0.5, windows);
    t.r.grab();
    assert.equal(t.step(), 'held');
    t.r.settle(t.place(x, y), 0);
    assert.equal(t.r.phase, 'held', 'does not fall while held');
    t.r.settle(t.place(x, y), 0, released);
    for (let i = 0; i < 500 && t.r.moving && (t.r.phase as string) !== 'land'; i++) t.step();
    return [t.r.phase, t.r.y];
  };
  assert.deepEqual(drop(1000, 100, [win(1, 900, 500, 600)]), ['perch', 300], 'fell onto the edge');
  assert.deepEqual(drop(1000, 400, [win(1, 900, 500, 600)]), ['perch', 300], 'a little below the edge');
  assert.deepEqual(drop(1000, 450, [win(1, 900, 500, 600)]), ['land', 600], 'far from the edge');
  assert.deepEqual(drop(100, 100, [win(1, 900, 500, 600)]), ['land', 600], 'past the window');
  assert.deepEqual(drop(1000, 50, [win(1, 0, 25, 2000, 975)]), ['land', 600], 'a full-screen window: no room for the head');
  assert.deepEqual(drop(1000, 50, [win(2, 800, 450, 900), win(1, 900, 500, 600)]), ['perch', 250], 'the edge of the window behind is covered');
  assert.deepEqual(drop(1000, 50, [win(1, 1120, 500, 60)]), ['land', 600], 'the window is narrower than the character');
  assert.deepEqual(drop(1000, 600, []), ['stand', 600], 'was put on the floor');
});

test('a walk: with walking switched off it goes down to the floor and stays', () => {
  const t = walker(() => 0.5, [win(1, 900, 500, 600)]);
  t.r.grab();
  t.r.settle(t.place(1000, 300), 0, true);
  assert.equal(t.r.phase, 'perch');
  t.r.enabled = false;
  t.r.settle(t.place(1000, 300), 0);
  t.until('land');
  t.step({ done: true });
  t.r.grab();
  t.r.settle(t.place(700, 200), 0, true);
  assert.deepEqual([t.r.phase, t.r.y], ['stand', 200], 'stands where it was put');
});

test('wardrobe: only one of a group is worn, the rest is not touched', () => {
  const wardrobe = {
    'clothes/cap': true,
    'accessories/horns: small': true,
    'accessories/horns: big': false,
  };
  const big = putOn(wardrobe, { 'clothes/cap': false }, 'accessories/horns: big', true);
  assert.deepEqual(big, {
    'clothes/cap': false,
    'accessories/horns: small': false,
    'accessories/horns: big': true,
  });
  assert.deepEqual(putOn(wardrobe, big, 'accessories/horns: big', false), {
    'clothes/cap': false,
    'accessories/horns: small': false,
    'accessories/horns: big': false,
  });
  assert.deepEqual(putOn(wardrobe, {}, 'clothes/cap', true), { 'clothes/cap': true });
});

test('wardrobe: conditions of visibility and groups by category', () => {
  const state: Record<string, boolean> = { '5': true, '11': true, '8': false, '9': true };
  const worn = (id: string) => state[id] ?? false;
  assert.equal(evalCondition('11&!5', worn), false, 'hidden while the dress is on');
  state['5'] = false;
  assert.equal(evalCondition('11&!5', worn), true, 'visible when the dress is off');
  assert.equal(evalCondition('!8+!9', worn), true, 'goes away without stockings');
  state['8'] = true;
  assert.equal(evalCondition('!8+!9', worn), false, 'stays when both are worn');

  const grouped = groupWardrobe({
    'clothes/dress': true,
    'clothes/skirt': true,
    'underwear/bra': true,
    cap: false,
  });
  assert.deepEqual(grouped, [
    {
      category: 'clothes',
      items: [
        { key: 'clothes/dress', label: 'dress', worn: true },
        { key: 'clothes/skirt', label: 'skirt', worn: true },
      ],
    },
    {
      category: 'underwear',
      items: [{ key: 'underwear/bra', label: 'bra', worn: true }],
    },
    {
      category: '',
      items: [{ key: 'cap', label: 'cap', worn: false }],
    },
  ]);

  assert.equal(isHiddenWear('Одежда/Чулки'), true, 'an old model file: its clothes are left as they are');
  assert.equal(isHiddenWear('underwear/bra'), true);
  assert.equal(isHiddenWear('figure/bust'), true);
  assert.equal(isHiddenWear('clothes/coat'), false);
  assert.equal(isHiddenWear('face/makeup: office'), false);
  assert.equal(isHiddenWear('face/eyes: brown'), false);

  // English internal wardrobe IDs localize cleanly to labels in the person's language
  assert.equal(localizeWardrobeCategory('clothes'), 'Одежда');
  assert.equal(localizeWardrobeCategory('face'), 'Лицо');
  assert.equal(localizeWardrobeCategory('wings'), 'wings', 'a name without a translation is shown as it is');
  assert.equal(localizeWardrobeItem('clothes/top: sweater', 'top: sweater'), 'Верх: свитер');
  assert.equal(localizeWardrobeItem('clothes/cap', 'cap'), 'cap');

  // Mutually exclusive English radio groups swap cleanly via putOn()
  const blWardrobe = {
    'face/makeup: office': true,
    'face/makeup: smoky': false,
    'face/eyes: brown': true,
    'face/eyes: grey': false,
  };
  assert.deepEqual(putOn(blWardrobe, {}, 'face/makeup: smoky', true), {
    'face/makeup: office': false,
    'face/makeup: smoky': true,
  });

  const mixed = { 'clothes/stockings': false, 'hair/bangs': false, 'underwear/bra': false, 'figure/wide_waist': true };
  assert.deepEqual(filterWear(mixed), { 'clothes/stockings': false, 'hair/bangs': false });
});

test('the local MLX voice: sentences are prepared in the queue, an interruption during preparation is safe', async () => {
  const sent: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const played: string[] = [];
  const synthCalls: { text: string; emotion?: string; resolve: (v: string | null) => void }[] = [];
  let cancelled = 0;
  let finishPlay = () => {};
  const play = (audio: string) => { played.push(audio); return new Promise<void>((r) => { finishPlay = r; }); };
  const c = new Conversation({
    onState() {},
    onError() {},
    onLine() {},
    play,
    stop: () => finishPlay(),
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    prepareVoice: macVoice((text, emotion) => new Promise((resolve) => { synthCalls.push({ text, emotion, resolve }); }), play),
    cancelSynth: () => { cancelled++; },
  });
  c.connect('ws://x');
  const server = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const tick = () => new Promise((r) => setImmediate(r));
  server({ type: 'set-model-and-conf', conf_uid: 'a' });

  c.setLocalTts(true);
  assert.deepEqual(sent.at(-1), { type: 'tts-mode', local: true });

  server({ type: 'control', text: 'conversation-chain-start' });
  server({ type: 'audio', audio: null, tts_text: 'Первая фраза', display_text: { text: '[joy] Первая фраза' }, actions: { expressions: ['joy'] } });
  server({ type: 'audio', audio: null, tts_text: 'Вторая фраза', display_text: { text: 'Вторая фраза' }, actions: { expressions: ['smirk'] } });
  await tick();

  // Both phrases go to the voice at once, while the first is not ready yet
  assert.equal(synthCalls.length, 2);
  assert.equal(synthCalls[0].text, 'Первая фраза');
  assert.equal(synthCalls[0].emotion, 'joy');
  assert.equal(synthCalls[1].emotion, 'smirk');
  assert.equal(c.state, 'thinking');

  // The first is ready and plays, the second is already being prepared
  synthCalls[0].resolve('wav1');
  await tick();
  assert.equal(c.state, 'speaking');
  assert.deepEqual(played, ['wav1']);

  // An interruption while waiting for the second phrase
  const beforeCancel = cancelled;
  c.userStartedSpeaking();
  assert.equal(cancelled, beforeCancel + 1);
  synthCalls[1].resolve('wav2-stale');
  await tick();
  assert.deepEqual(played, ['wav1'], 'an old line must not play after an interruption');

  // A new turn after the interruption works and does not hang
  server({ type: 'control', text: 'conversation-chain-start' });
  server({ type: 'audio', audio: null, tts_text: 'Новая', display_text: { text: 'Новая' }, actions: { expressions: ['neutral'] } });
  await tick();
  synthCalls[2].resolve('wav3');
  await tick();
  assert.deepEqual(played, ['wav1', 'wav3']);
});

test('gestures by mode: stances, the teacher, incognito, new clothes and sitting', () => {
  const g = new Gestures(() => 0);
  let now = 0;
  const step = (ms: number, s: object = {}) => {
    now += ms;
    return g.update({ now, state: 'idle', waiting: false, quietMs: 0, done: false, perched: false, ...s });
  };
  const line = (text: string, emotion = 'neutral', found = false) => g.line({ text, emotion, found, audio: null }, now);

  // The usual mode: sadness, fear, surprise and thanks
  step(0);
  line('Спасибо тебе большое.', 'joy');
  assert.equal(step(10, { state: 'speaking' })?.clip, 'gratitude');
  assert.equal(step(3000, { state: 'speaking', done: true })?.clip, 'stand');

  now += 15_000;
  line('Мне немного грустно.', 'sadness');
  assert.equal(step(10, { state: 'speaking' })?.clip, 'sad');
  assert.equal(step(3200, { state: 'speaking', done: true })?.clip, 'stand');

  now += 15_000;
  line('Ой, что это было?', 'fear');
  assert.equal(step(10, { state: 'speaking' })?.clip, 'nervous');
  assert.equal(step(3500, { state: 'speaking', done: true })?.clip, 'stand');

  now += 15_000;
  line('Ничего себе!', 'surprise');
  assert.equal(step(10, { state: 'speaking' })?.clip, 'surprise');
  assert.equal(step(3500, { state: 'speaking', done: true })?.clip, 'stand');

  // New clothes: shows them
  step(10); // from speaking to idle
  g.dressed(now);
  assert.equal(step(10)?.clip, 'catwalkTwist');
  assert.equal(step(5000, { done: true })?.clip, 'stand');

  // The teacher: a stance of its own, Swedish phrases and praise
  g.setMode('teacher', now);
  assert.equal(step(10, { mode: 'teacher' })?.clip, 'nodYes');
  assert.equal(step(3000, { mode: 'teacher', done: true })?.clip, 'teacherStand');
  line('Hej! Hur mår du?', 'joy');
  assert.equal(step(10, { mode: 'teacher', state: 'speaking' })?.clip, 'wave');
  assert.equal(step(2500, { mode: 'teacher', state: 'speaking', done: true })?.clip, 'teacherStand');
  line('Jättebra, rätt svar!', 'joy');
  assert.equal(step(10, { mode: 'teacher', state: 'speaking' })?.clip, 'approve');
  assert.equal(step(2500, { mode: 'teacher', state: 'speaking', done: true })?.clip, 'teacherStand');
  now += 10_000;
  line('Vad betyder det här ordet på svenska?', 'neutral');
  assert.equal(step(10, { mode: 'teacher', state: 'speaking' })?.clip, 'curious');
  assert.equal(step(4000, { mode: 'teacher', state: 'speaking', done: true })?.clip, 'teacherStand');
  // When idle the teacher makes an idle gesture (not curious twice in a row)
  step(10, { mode: 'teacher' }); // from speaking to idle
  assert.equal(step(80_000, { mode: 'teacher' })?.clip, 'lookAround');
  assert.equal(step(9000, { mode: 'teacher' })?.clip, 'teacherStand');

  // Back to the usual mode: the stand stance, none of the old clips
  g.setMode('', now);
  assert.equal(step(10, { mode: '' })?.clip, 'hairFlip');
  assert.equal(step(5000, { mode: '', done: true })?.clip, 'stand');

  // Sitting on the edge of a window: showing clothes and STANDING_ONLY do not start
  assert.equal(step(10, { mode: '', perched: true })?.clip, 'sit');
  g.dressed(now);
  assert.equal(step(10, { mode: '', perched: true }), undefined, 'sitting on a window it does not spin');
  g.trigger({ clip: 'catwalkTwist', face: 'warm' }, now);
  assert.equal(step(10, { mode: '', perched: true }), undefined, 'sitting on a window, STANDING_ONLY does not start');

  // A walk on the floor is always the usual step
  const r = new Roam(() => 0.9);
  r.height = 640;
  r.go({ area: { x: 0, y: 0, w: 1920, h: 1080 }, x: 100, y: 440, windows: [] }, 0);
  assert.equal(r.phase, 'walk');
  assert.equal(r.update({ now: 16, dt: 0.016, step: 20, calm: true, done: false }), 'walk');
});

test('new movements of the person are made from time to time, borrowed ones only if there is nothing else', () => {
  let now = 0;
  const seen = (gestures: Gestures, times = 300) => {
    const clips = new Set<string>();
    for (let i = 0; i < times; i++) {
      now += 50_000;
      const act = gestures.update({ now, state: 'idle', waiting: false, quietMs: 0, done: true, perched: false, mode: '' });
      if (act) clips.add(act.clip);
    }
    return clips;
  };
  const g = new Gestures();
  assert.ok(seen(g).has('sigh'));
  g.missing = new Set(['sigh', 'hairPlay']);
  g.extra = ['My dance'];
  const clips = seen(g);
  assert.ok(clips.has('My dance') && clips.has('lookAround') && !clips.has('sigh') && !clips.has('hairPlay'));
  g.trigger({ clip: 'sigh' }, now);
  assert.equal(g.update({ now, state: 'idle', waiting: false, quietMs: 0, done: false, perched: false, mode: '' })?.clip, 'sigh', 'asked for, it comes');
});

test('without a server she sleeps, but shows what was asked for', () => {
  const g = new Gestures();
  const at = (now: number, done = true) => g.update({ now, state: 'offline', waiting: false, quietMs: 0, done, perched: false, mode: '' })?.clip;
  at(0);
  assert.equal(at(6000), 'sitDown');
  assert.equal(at(8000), 'doze');
  g.trigger({ clip: 'My dance' }, 9000);
  assert.equal(at(9000), 'standUp');
  assert.equal(at(11_000), 'My dance');
  assert.equal(at(12_000, false), undefined, 'to its end');
  assert.equal(at(13_000), 'sitDown');
  g.line({ text: 'hello', emotion: 'joy' } as any, 14_000);
  assert.equal(at(15_000), 'doze', 'gestures of the talk do not wake her');
});

test('there is a clip for everything gestures.ts and roam.ts use', () => {
  const { clips } = withStandIns(JSON.parse(readFileSync(new URL('../src/renderer/public/motions.json', import.meta.url), 'utf8')));
  const names = new Set(Object.keys(clips));

  const gesturesSrc = readFileSync(new URL('../src/renderer/gestures.ts', import.meta.url), 'utf8');
  for (const m of gesturesSrc.matchAll(/clip:\s*'([a-zA-Z0-9_]+)'/g)) {
    assert.ok(names.has(m[1]), `motions.json has no clip '${m[1]}' of gestures.ts`);
  }
  for (const req of ['walk', 'jump', 'fall', 'land', 'held', 'perch', 'sitTalk']) {
    assert.ok(names.has(req), `motions.json has no clip '${req}'`);
  }
  const code = ['gestures', 'roam', 'motion', 'character', 'main']
    .map((name) => readFileSync(new URL(`../src/renderer/${name}.ts`, import.meta.url), 'utf8')).join('\n');
  const standInBases = new Set(Object.values(STAND_INS).map((s) => s.by));
  assert.deepEqual([...names].filter((name) => !code.includes(`'${name}'`) && !standInBases.has(name)), [], 'every clip is used');
  for (const [k, v] of Object.entries<any>(clips)) {
    assert.ok(v.fps > 0 && v.hips.length >= 6 && Object.keys(v.bones).length > 0, `broken clip '${k}'`);
  }
});

test('Conversation and Gestures: mac-tool-call / mac-tool-result over WebSocket and the working pose', async () => {
  const sent: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const actions: any[] = [];
  let cancelled = 0;

  const conv = new Conversation({
    onState() {},
    onLine() {},
    onError() {},
    play: () => Promise.resolve(),
    stop() {},
    onReady() {},
    askClaude: () => Promise.resolve({ text: '' }),
    cancelClaude() {},
    onMode() {},
    runMacTool: async (call) => ({ ok: true, data: { tool: call.tool, title: call.args.title } }),
    cancelMacTools: () => { cancelled++; },
    onMacAction: (a) => { actions.push(a); },
  });
  conv.connect('ws://test');
  socket.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'c' }) });

  conv.setMacTools({ enabled: true, confirmMode: 'smart', reminderList: 'Марина', writableDirs: ['/tmp'], fingerprint: '' });
  assert.equal(sent.at(-1).type, 'mac-tools-status');
  assert.equal(sent.at(-1).reminderList, 'Марина');

  socket.onmessage({
    data: JSON.stringify({
      type: 'mac-tool-call',
      id: 'call-1',
      tool: 'reminders_add',
      args: { title: 'Позвонить в клинику' },
      category: 'reminders',
      label: 'Записываю в Напоминания…',
    }),
  });
  await new Promise((r) => setTimeout(r, 10));

  const resMsg = sent.find((m) => m.type === 'mac-tool-result' && m.id === 'call-1');
  assert.equal(resMsg?.ok, true);
  assert.equal(resMsg?.data?.title, 'Позвонить в клинику');
  assert.equal(actions[0]?.active, true);
  assert.equal(actions[0]?.category, 'reminders');

  socket.onmessage({ data: JSON.stringify({ type: 'mac-action-done', mutated: true }) });
  assert.deepEqual(actions.at(-1), { active: false, done: true });

  // At work the gestures keep the basic stance (so as not to clash with the notepad)
  const g = new Gestures(() => 0);
  assert.equal(
    g.update({ now: 2000, state: 'thinking', waiting: true, working: true, quietMs: 0, done: false, perched: false }),
    undefined, // stays in the stand stance and does not think
  );

  // MacAssistant: a proper refusal when the tools are switched off
  const assistant = new MacAssistant({
    helperPath: '/nonexistent',
    getSettings: () => ({ macTools: false, reminderList: 'Марина', writableDirs: [], confirmMode: 'smart', searchProvider: 'gemini', askClaude: false, seeScreen: false }),
    confirm: async () => true,
    openPath: async () => '',
    trash: async () => {},
  });
  const disabled = await assistant.execute({ id: '1', tool: 'reminders_list', args: {} });
  assert.equal(disabled.ok, false);
  assert.equal(cancelled, 0);
});

test('ways to talk: microphone, voice, speaking first and the old listen field', () => {
  assert.equal(normalizeTalkMode('voice', false), 'voice');
  assert.equal(normalizeTalkMode('text_voice', true), 'text_voice');
  assert.equal(normalizeTalkMode('text', true), 'text');
  assert.equal(normalizeTalkMode(undefined, false), 'text_voice');
  assert.equal(normalizeTalkMode(undefined, true), 'voice');

  assert.equal(usesMic({ talkMode: 'voice', quiet: false }), true);
  assert.equal(usesMic({ talkMode: 'voice', quiet: true }), false);
  assert.equal(usesMic({ talkMode: 'text_voice', quiet: false }), false);
  assert.equal(usesMic({ talkMode: 'text', quiet: false }), false);

  assert.equal(usesVoiceOutput({ talkMode: 'voice', quiet: false }), true);
  assert.equal(usesVoiceOutput({ talkMode: 'text_voice', quiet: false }), true);
  assert.equal(usesVoiceOutput({ talkMode: 'text', quiet: false }), false);
  assert.equal(usesVoiceOutput({ talkMode: 'voice', quiet: true }), false);

  assert.equal(allowsProactive({ talkMode: 'voice', quiet: false, mode: '' }), true);
  assert.equal(allowsProactive({ talkMode: 'text_voice', quiet: false, mode: '' }), true);
  assert.equal(allowsProactive({ talkMode: 'text', quiet: false, mode: '' }), false);
  assert.equal(allowsProactive({ talkMode: 'voice', quiet: true, mode: '' }), false);
  assert.equal(allowsProactive({ talkMode: 'voice', quiet: false, mode: 'teacher' }), false);
});

test('ChatHistory: joins sentences of a reply, separates turns and clears the history', () => {
  const h = new ChatHistory();
  h.addUser('  Привет  ', 100);
  h.appendAssistantChunk('Привет!', 'warm', 101);
  h.appendAssistantChunk('Как дела?', 'joy', 102);
  assert.equal(h.messages.length, 2);
  assert.equal(h.messages[1].text, 'Привет! Как дела?');
  assert.equal(h.messages[1].streaming, true);
  assert.equal(h.messages[1].emotion, 'joy');

  h.finishAssistant();
  assert.equal(h.messages[1].streaming, false);

  h.appendAssistantChunk('Вторая реплика', 'neutral', 103);
  assert.equal(h.messages.length, 3);
  assert.equal(h.messages[2].text, 'Вторая реплика');

  h.addSystem('⚠️ Ошибка', 104);
  assert.equal(h.messages.length, 4);
  assert.equal(h.messages[2].streaming, false);

  h.clear();
  assert.equal(h.messages.length, 0);
});

test('ChatHistory: a picture leaves with its message, and incognito leaves none', () => {
  const h = new ChatHistory();
  const usual = h.addPicture({ png: 'AA==', title: 'море' }, 1);
  assert.deepEqual(h.messages, [{ id: usual.id, role: 'assistant', text: '', at: 1, picture: { title: 'море' } }], 'the picture itself does not go with every word');
  h.beginIncognito();
  const secret = h.addPicture({ png: 'BB==', title: 'тайна' }, 2);
  assert.equal(h.picture(secret.id)?.png, 'BB==');
  h.clear();
  assert.equal(h.picture(secret.id), undefined);
  const another = h.addPicture({ png: 'CC==', title: 'тайна' }, 3);
  h.endIncognito();
  assert.equal(h.picture(another.id), undefined);
  assert.equal(h.picture(usual.id)?.png, 'AA==');
  for (let i = 0; i < 200; i++) h.addUser(`${i}`);
  assert.equal(h.picture(usual.id), undefined, 'the history is not endless');
});

test('a picture is kept in the folder of the person under a name that leads nowhere else', () => {
  const folder = join(mkdtempSync(join(tmpdir(), 'pictures-')), 'pictures');
  try {
    const path = keepPicture(folder, { png: 'AAEC', title: '../../Море: закат/ночь' }, new Date(2026, 0, 2, 3, 4, 5));
    assert.equal(path, join(folder, '2026-01-02 03.04.05 Море закат ночь.png'));
    assert.deepEqual([...readFileSync(path)], [0, 1, 2]);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(fileName('///'), 'Ledgewick');
  } finally {
    rmSync(join(folder, '..'), { recursive: true });
  }
});

test('Conversation: text chat, interruption, the silent mode and the text of speech', async () => {
  const sent: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const lines: { text: string; audio: string | null; emotion?: string }[] = [];
  const transcripts: string[] = [];
  let played = 0;
  let synthCalls = 0;
  let turnEnds = 0;
  let finishPlay = () => {};

  const c = new Conversation({
    onState() {},
    onError() {},
    onLine: (l) => lines.push({ text: l.text, audio: l.audio, emotion: l.emotion }),
    play: () => { played++; return new Promise<void>((r) => { finishPlay = r; }); },
    stop: () => finishPlay(),
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    prepareVoice: macVoice(async () => { synthCalls++; return 'base64wav'; }),
    onUserTranscript: (t) => transcripts.push(t),
    onTurnEnd: () => { turnEnds++; },
  });
  c.connect('ws://chat-test');
  const server = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const tick = () => new Promise((r) => setImmediate(r));
  server({ type: 'set-model-and-conf', conf_uid: 'a' });

  // The silent mode: the server gets local: true (no Silero), the client neither prepares nor plays sound
  c.setLocalTts(false);
  c.setVoiceOutput(false);
  assert.deepEqual(sent.at(-1), { type: 'tts-mode', local: true });

  const ok = c.sendText('Напиши короткий ответ', [], [{ app: 'Notes', text: 'заметка' }]);
  assert.equal(ok, true);
  assert.equal(c.state, 'thinking');
  assert.deepEqual(sent.at(-1), {
    type: 'text-input',
    text: 'Напиши короткий ответ',
    images: [],
    screen: [{ app: 'Notes', text: 'заметка' }],
  });

  server({ type: 'control', text: 'conversation-chain-start' });
  server({ type: 'audio', audio: 'server-wav-ignored', display_text: { text: '[warm] Держи ответ.' }, actions: { expressions: ['warm'] } });
  server({ type: 'backend-synth-complete' });
  server({ type: 'control', text: 'conversation-chain-end' });
  await tick();

  assert.equal(played, 0);
  assert.equal(synthCalls, 0);
  assert.deepEqual(lines, [{ text: 'Держи ответ.', audio: null, emotion: 'warm' }]);
  assert.equal(c.state, 'idle');
  assert.equal(turnEnds, 1);

  // "I write, it speaks": switch the voice on again and check that a new text message interrupts
  c.setVoiceOutput(true);
  assert.deepEqual(sent.at(-1), { type: 'tts-mode', local: false });
  c.sendText('Первое сообщение');
  server({ type: 'control', text: 'conversation-chain-start' });
  server({ type: 'audio', audio: 'wav1', display_text: { text: 'Отвечаю на первое' } });
  await tick();
  assert.equal(played, 1);
  assert.equal(c.state, 'speaking');

  // A new text message interrupts the spoken reply
  c.sendText('Второе сообщение');
  assert.equal(sent.at(-2).type, 'interrupt-signal');
  assert.equal(sent.at(-1).type, 'text-input');
  assert.equal(sent.at(-1).text, 'Второе сообщение');
  assert.equal(c.state, 'thinking');

  // Stop interrupts waiting for a reply
  c.stopReply();
  assert.equal(sent.at(-1).type, 'interrupt-signal');
  assert.equal(c.state, 'idle');

  // The text of the speech reaches the chat
  server({ type: 'user-input-transcription', text: 'Сказал вслух' });
  assert.deepEqual(transcripts, ['Сказал вслух']);

  // In Quiet sending text is blocked
  c.setQuiet(true);
  assert.equal(c.sendText('Не должно уйти'), false);
});

test('"Watch together": watch-mode, chunks of sound and frames, switching by voice', () => {
  const sent: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const toggled: boolean[] = [];
  const conv = new Conversation({
    onState() {},
    onLine() {},
    onError() {},
    play: () => Promise.resolve(),
    stop() {},
    onReady() {},
    askClaude: () => Promise.resolve({ text: '' }),
    cancelClaude() {},
    onMode() {},
    onWatchMode: (on) => toggled.push(on),
  });
  conv.connect('ws://test');
  socket.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'c' }) });

  // While the mode is off, no chunks leave
  conv.sendWatchChunk({ pcm16: 'AAAA', app: 'Chrome' });
  assert.equal(sent.some((m) => m.type === 'watch-chunk'), false);

  // Switch the mode on and send a chunk
  conv.setWatchTogether(true);
  assert.equal(sent.at(-1).type, 'watch-mode');
  assert.equal(sent.at(-1).enabled, true);

  conv.sendWatchChunk({ pcm16: 'AAAA', image: 'data:image/jpeg;base64,xx', app: 'Chrome', durationSec: 12 });
  assert.equal(sent.at(-1).type, 'watch-chunk');
  assert.equal(sent.at(-1).app, 'Chrome');

  // In Quiet no chunks are sent
  conv.setQuiet(true);
  const countBefore = sent.length;
  conv.sendWatchChunk({ pcm16: 'BBBB', app: 'Chrome' });
  assert.equal(sent.length, countBefore);

  // The server's command to switch the mode reaches the callback
  socket.onmessage({ data: JSON.stringify({ type: 'watch-mode', enabled: false }) });
  assert.deepEqual(toggled, [false]);
});

test('debugging: secrets and base64 are cleaned, Live Inspector filters, debug-mode / debug-event over WS', () => {
  const clean = sanitizeDebugValue({
    token: 'sk-ant-oat1234567890abcdef',
    msg: 'Bearer secret_token_value_1234567890 inside\u2028next',
    image: `data:image/jpeg;base64,${'A'.repeat(400)}`,
    pcm16: 'B'.repeat(200),
    ok: true,
  }) as Record<string, unknown>;
  assert.equal(clean.token, '<REDACTED>');
  assert.equal(String(clean.msg).includes('secret_token_value'), false);
  assert.equal(String(clean.msg).includes('<REDACTED>'), true);
  assert.equal(String(clean.msg).includes('\u2028'), false);
  assert.equal(String(clean.image).startsWith('<data:image/jpeg;base64'), true);
  assert.equal(String(clean.pcm16).startsWith('<base64'), true);
  assert.equal(clean.ok, true);
  assert.match(newTraceId('bug'), /^bug-[0-9a-f]{8}$/);

  const ev = {
    ts: '2026-12-17T18:00:00.000Z',
    side: 'server' as const,
    cat: 'mac_tools' as const,
    event: 'planner_step',
    level: 'warn' as const,
    traceId: 'c-11223344',
    msg: 'Шаг 1: mail_search',
  };
  assert.equal(matchesDebugFilter(ev, { side: 'server', cat: 'mac_tools', level: 'warn+', query: 'mail_search' }), true);
  assert.equal(matchesDebugFilter(ev, { side: 'client' }), false);
  assert.equal(matchesDebugFilter(ev, { level: 'error' }), false);

  const sent: any[] = [];
  const debugEvents: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const conv = new Conversation({
    onState() {},
    onLine() {},
    onError() {},
    play: () => Promise.resolve(),
    stop() {},
    onReady() {},
    askClaude: () => Promise.resolve({ text: '' }),
    cancelClaude() {},
    onMode() {},
    onDebugEvent: (e) => debugEvents.push(e),
  });
  conv.setDebugMode(true);
  conv.connect('ws://test');
  socket.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'c' }) });
  assert.equal(sent.some((m) => m.type === 'debug-mode' && m.enabled === true), true);

  conv.sendText('Проверь почту');
  const txtMsg = sent.find((m) => m.type === 'text-input');
  assert.match(txtMsg.trace_id, /^c-[0-9a-f]{8}$/);

  conv.sendDebugMark('bug-deadbeef', 'не сработал поиск');
  assert.deepEqual(sent.at(-1), { type: 'debug-mark', trace_id: 'bug-deadbeef', note: 'не сработал поиск' });

  socket.onmessage({ data: JSON.stringify({ type: 'debug-event', event: ev }) });
  assert.equal(debugEvents.some((e) => e.side === 'server' && e.event === 'planner_step'), true);
});

test('a limit on prepared sentences, no hanging in listening, gestures asked for by voice', async () => {
  // 1. Spoken requests for gestures
  assert.equal(requestedGesture('А можешь покататься на скейте'), null);
  assert.equal(requestedGesture('Станцуй для меня')?.clip, 'rumba');
  assert.equal(requestedGesture('Покрутись пожалуйста')?.clip, 'catwalkTwist');
  assert.equal(requestedGesture('Поправь волосы')?.clip, 'hairFlip');
  assert.equal(requestedGesture('Пошли воздушный поцелуй')?.clip, 'blowKiss');
  assert.equal(requestedGesture('Просто обычная фраза'), null);

  // 2. The limit of preparation (at most 2 next sentences in the queue), and a late chain-start is ignored while
  // listening
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send() {}
    close() {}
  };
  const synthCalls: { text: string; resolve: (v: string | null) => void }[] = [];
  const conv = new Conversation({
    onState() {},
    onError() {},
    onLine() {},
    play: async () => {},
    stop() {},
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    prepareVoice: macVoice((text) => new Promise((resolve) => { synthCalls.push({ text, resolve }); })),
  });
  conv.connect('ws://x');
  const server = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const tick = () => new Promise((r) => setImmediate(r));
  server({ type: 'set-model-and-conf', conf_uid: 'a' });
  conv.setLocalTts(true);

  // A race on cancelling at the server: start and an immediate conversation-chain-end from CancelledError bring the
  // client back to idle
  server({ type: 'control', text: 'conversation-chain-start' });
  assert.equal(conv.state, 'thinking');
  server({ type: 'control', text: 'conversation-chain-end' });
  assert.equal(conv.state, 'idle');

  // Of 5 sentences at most 3 go to the voice at once (1 current and 2 next)
  server({ type: 'control', text: 'conversation-chain-start' });
  for (let i = 1; i <= 5; i++) {
    server({ type: 'audio', audio: null, tts_text: `Фраза ${i}`, display_text: { text: `Фраза ${i}` } });
  }
  await tick();
  assert.ok(synthCalls.length <= 3, `expected at most 3 active preparations, got ${synthCalls.length}`);
  for (const c of synthCalls) c.resolve('wav');
  await tick();
  await tick();
  // The rest is prepared as the queue frees up
  assert.equal(synthCalls.length, 5);
});

test('incognito: the hidden model is closed to mac_tools, the profile is reset at the start and debug events are silenced', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-incog-'));
  try {
    const altAccess = checkFileAccess(
      join(dir, 'Library', 'Application Support', 'Ledgewick', 'models', '.alt.vrm'),
      'read',
      [],
      dir,
    );
    assert.equal(altAccess.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // WebSocket: no needless session-profile at the start, true after unlocking, the same again after a reconnection, and
  // the client's debug events are fully silenced
  const debugEvents: any[] = [];
  let sock2: any;
  const sent2: any[] = [];
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { sock2 = this; }
    send(m: string) { sent2.push(JSON.parse(m)); }
    close() {}
  };
  const c2 = new Conversation({
    onState() {},
    onError() {},
    onLine() {},
    play: async () => {},
    stop() {},
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    onDebugEvent: (ev) => debugEvents.push(ev),
  });
  c2.connect('ws://x');
  sock2.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'a' }) });
  assert.equal(sent2.some((m) => m.type === 'session-profile'), false);
  assert.ok(debugEvents.length > 0);

  sent2.length = 0;
  debugEvents.length = 0;
  c2.setSessionProfile(true);
  assert.deepEqual(sent2, [{ type: 'session-profile', unrestricted: true }]);
  c2.sendText('секретное сообщение');
  assert.equal(debugEvents.length, 0, 'in incognito there must be no debug events');
  sent2.length = 0;
  sock2.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'a' }) });
  assert.ok(sent2.some((m) => m.type === 'session-profile' && m.unrestricted === true));

  // Leaving the mode sends unrestricted: false and brings debug events back
  sent2.length = 0;
  c2.setSessionProfile(false);
  assert.deepEqual(sent2, [{ type: 'session-profile', unrestricted: false }]);
  c2.sendText('обычное сообщение');
  assert.ok(debugEvents.length > 0);
});

test('ChatHistory in incognito: the usual history is visible, and incognito lines disappear completely on leaving', () => {
  const h = new ChatHistory();
  h.addUser('обычный вопрос', 1);
  h.appendAssistantChunk('обычный ответ', 'warm', 2);
  h.finishAssistant();

  h.beginIncognito();
  assert.equal(h.messages.length, 2, 'entering incognito shows the present usual history');
  h.addUser('секретный вопрос', 3);
  h.appendAssistantChunk('секретный ответ', 'smirk', 4);
  h.finishAssistant();
  assert.equal(h.messages.length, 4);

  // A second beginIncognito does not overwrite the snapshot of the usual history
  h.beginIncognito();
  h.addUser('ещё секрет', 5);
  assert.equal(h.messages.length, 5);

  // Even clearing inside incognito does not erase the usual history
  h.clear();
  assert.equal(h.messages.length, 0);

  h.endIncognito();
  assert.deepEqual(
    h.messages.map((m) => [m.role, m.text]),
    [['user', 'обычный вопрос'], ['assistant', 'обычный ответ']],
  );
});

test('incognito: switches stance and keeps the usual set of gestures', () => {
  const g = new Gestures(() => 0);
  let now = 1000;
  const step = (ms: number, s: object = {}) => {
    now += ms;
    return g.update({ now, state: 'idle', waiting: false, quietMs: 0, done: false, perched: false, ...s });
  };
  step(0);

  // Entering incognito starts hairFlip and moves the stance to darkStand
  g.setUnrestricted(true, now);
  const enter = step(10);
  assert.deepEqual([enter?.clip, enter?.face], ['hairFlip', 'warm']);
  assert.equal(step(2000, { done: true })?.clip, 'darkStand');

  // Greetings and thanks keep the usual restrained gestures
  g.line({ text: 'Привет, Гоша.', emotion: 'neutral', audio: null }, now);
  assert.equal(step(10, { state: 'speaking' })?.clip, 'wave');
  step(2000, { state: 'speaking', done: true });

  g.line({ text: 'Спасибо тебе.', emotion: 'joy', audio: null }, now);
  assert.equal(step(10, { state: 'speaking' })?.clip, 'gratitude');
  step(2000, { state: 'speaking', done: true });

  // Spoken requests work the same in every mode
  assert.equal(requestedGesture('потанцуй для меня')?.clip, 'rumba');
  assert.equal(requestedGesture('станцуй сальсу')?.clip, 'salsa');
  assert.equal(requestedGesture('подиумная проходка')?.clip, 'catwalkTwist');
  assert.equal(requestedGesture('поправь волосы')?.clip, 'hairFlip');
  assert.equal(requestedGesture('потянись')?.clip, 'slowStretch');
  assert.equal(requestedGesture('попозируй')?.clip, 'modelPose');

  // Leaving incognito brings back the stand stance
  g.setUnrestricted(false, now);
  const leave = step(10);
  assert.deepEqual([leave?.clip, leave?.face], ['sigh', 'warm']);
  assert.equal(step(2000, { done: true })?.clip, 'stand');
});

test('the clothes of a model may have names of their own', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-labels-'));
  try {
    const file = join(dir, 'wardrobe.json');
    assert.deepEqual(wardrobeLabels(file), {}, 'no file: the names from the model');
    writeFileSync(file, '{"clothes/coat": "Плащ", "clothes/cape": 5, "hair/bun": " "}');
    assert.deepEqual(wardrobeLabels(file), { 'clothes/coat': 'Плащ' });
    writeFileSync(file, '["coat"]');
    assert.deepEqual(wardrobeLabels(file), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('incognito: takes only an adult model, Milltina does not pass under any file name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledgewick-vrm-'));
  const vrm = (file: string, extensions: object) => {
    const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, extensions }));
    const head = Buffer.alloc(20);
    head.write('glTF', 0, 'latin1');
    head.writeUInt32LE(2, 4);
    head.writeUInt32LE(20 + json.length, 8);
    head.writeUInt32LE(json.length, 12);
    head.write('JSON', 16, 'latin1');
    writeFileSync(join(dir, file), Buffer.concat([head, json]));
    return join(dir, file);
  };
  try {
    const dark = vrm('.alt.vrm', { VRMC_vrm: { meta: { name: 'Office Dark' } } });
    const usual = vrm('office.vrm', { VRMC_vrm: { meta: { name: 'Office' } } });
    const hidden = vrm('renamed.vrm', { VRMC_vrm: { meta: { name: 'Milltina' } } });
    const old = vrm('old.vrm', { VRM: { meta: { title: 'FC_Milltina' } } });
    const nameless = vrm('nameless.vrm', {});
    const missing = join(dir, 'missing.vrm');
    assert.equal(vrmName(hidden), 'Milltina');
    assert.equal(incognitoModel([dark, usual]), dark);
    assert.equal(incognitoModel([missing, usual]), usual, 'without the dark model the usual adult one is fine');
    assert.equal(incognitoModel([hidden, usual]), usual);
    assert.equal(incognitoModel([hidden, old, nameless, missing]), null, 'none fits: the mode does not start');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('words recognized on this Mac go without the sound, a noise too', () => {
  const t = setup();
  for (const heard of ['what time is it', '']) {
    t.c.userStartedSpeaking();
    t.sent.length = 0;
    t.c.userStoppedSpeaking(new Float32Array(1600), [], [{ app: 'Mail', text: 'a' }], Date.now(), heard);
    assert.deepEqual(t.sent, [{ type: 'mic-audio-end', images: [], screen: [{ app: 'Mail', text: 'a' }], heard }]);
    t.c.stopReply();
  }
  // This Mac has recognized only the end of a phrase with a pause: the server gets the sound of both parts
  t.c.userStartedSpeaking(1000);
  t.c.userStoppedSpeaking(new Float32Array(1600), [], [], 2000, 'remind me');
  t.c.userStartedSpeaking(2400);
  t.sent.length = 0;
  t.c.userStoppedSpeaking(new Float32Array(800), [], [], 3000, 'tomorrow');
  assert.deepEqual(t.types(), ['mic-audio-data', 'mic-audio-end']);
  assert.ok(!('heard' in t.sent.at(-1)));
});

test('a continued phrase is merged: a short pause does not lose the beginning', () => {
  const t = setup();
  const a1 = new Float32Array(1600).fill(0.25);
  const a2 = new Float32Array(800).fill(-0.5);

  // 1. Said the first part, paused and finished 400 ms later while the server is still thinking
  t.c.userStartedSpeaking(1000);
  t.c.userStoppedSpeaking(a1, [], [], 2000);
  assert.equal(t.c.state, 'thinking');

  t.c.userStartedSpeaking(2400);
  assert.equal(t.sent.at(-2).type, 'interrupt-signal');
  t.sent.length = 0;

  t.c.userStoppedSpeaking(a2, [], [], 3000);
  const pcmChunks = t.sent.filter((m) => m.type === 'mic-audio-data');
  assert.equal(pcmChunks.length, 1);
  const pcmBytes = Uint8Array.fromBase64(pcmChunks[0].pcm16);
  const pcm16 = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, pcmBytes.byteLength / 2);
  assert.equal(pcm16.length, a1.length + VOICE_GAP_SAMPLES + a2.length);
  assert.ok(pcm16[0] > 7000, 'the beginning of the first part is kept');
  assert.equal(pcm16[a1.length + 10], 0, 'silence between the parts');
  assert.ok(pcm16[a1.length + VOICE_GAP_SAMPLES + 10] < -15000, 'the second part is added');

  // 2. After VOICE_CONTINUATION_MS nothing is merged
  t.sent.length = 0;
  t.c.userStartedSpeaking(3000 + VOICE_CONTINUATION_MS + 500);
  t.sent.length = 0;
  t.c.userStoppedSpeaking(a2, [], [], 3000 + VOICE_CONTINUATION_MS + 1000);
  const freshBytes = Uint8Array.fromBase64(t.sent.find((m) => m.type === 'mic-audio-data').pcm16);
  assert.equal(freshBytes.byteLength / 2, a2.length);

  // 3. The limit MAX_MERGED_AUDIO_SAMPLES (45 s) keeps the tail and does not lose the whole first part
  assert.equal(MAX_MERGED_AUDIO_SAMPLES, 45 * 16_000);
  const huge = new Float32Array(MAX_MERGED_AUDIO_SAMPLES - 100).fill(0.25);
  const trimmed = mergeVoiceAudio(huge, a2);
  assert.equal(trimmed.length, MAX_MERGED_AUDIO_SAMPLES);
  assert.equal(trimmed[0], 0.25, 'a part of the first phrase is kept in the tail');
  assert.equal(trimmed[trimmed.length - 1], -0.5, 'the second phrase is whole at the end');
});

test('bare punctuation is not sent to the local voice', async () => {
  const synthCalls: string[] = [];
  let sock: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { sock = this; }
    send() {}
    close() {}
  };
  const c = new Conversation({
    onState() {},
    onError() {},
    onLine() {},
    play: async () => {},
    stop() {},
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    prepareVoice: macVoice(async (text) => { synthCalls.push(text); return 'wav'; }),
  });
  c.connect('ws://x');
  c.setLocalTts(true);
  sock.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'a' }) });
  sock.onmessage({ data: JSON.stringify({ type: 'control', text: 'conversation-chain-start' }) });
  sock.onmessage({ data: JSON.stringify({ type: 'audio', audio: null, tts_text: '.!', display_text: { text: '.!' } }) });
  sock.onmessage({ data: JSON.stringify({ type: 'audio', audio: null, tts_text: 'Привет.', display_text: { text: 'Привет.' } }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(hasSpeakableText('.!'), false);
  assert.equal(hasSpeakableText('Привет.'), true);
  assert.deepEqual(synthCalls, ['Привет.']);
});

test('watch-react updates the client\'s traceId from conversation-chain-start, and watch-chunk carries the title', () => {
  const sent: any[] = [];
  const debugEvents: any[] = [];
  let sock: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { sock = this; }
    send(m: string) { sent.push(JSON.parse(m)); }
    close() {}
  };
  const c = new Conversation({
    onState() {},
    onError() {},
    onLine() {},
    play: async () => {},
    stop() {},
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    onDebugEvent: (ev) => debugEvents.push(ev),
  });
  c.connect('ws://x');
  sock.onmessage({ data: JSON.stringify({ type: 'set-model-and-conf', conf_uid: 'a' }) });
  c.setWatchTogether(true);
  c.sendWatchChunk({ pcm16: 'AAAA', durationSec: 7.2, app: 'Safari', title: 'Тестовый ролик - YouTube' });
  const wsChunk = sent.find((m) => m.type === 'watch-chunk');
  assert.equal(wsChunk?.title, 'Тестовый ролик - YouTube');
  assert.equal(wsChunk?.durationSec, 7.2);

  // The user's old turn sets a t-... traceId, and the server's watch-react sends a new t-... trace_id
  c.sendText('привет');
  sock.onmessage({ data: JSON.stringify({ type: 'control', text: 'conversation-chain-start' }) });
  sock.onmessage({ data: JSON.stringify({ type: 'backend-synth-complete' }) });
  sock.onmessage({ data: JSON.stringify({ type: 'control', text: 'conversation-chain-end' }) });
  debugEvents.length = 0;
  sock.onmessage({ data: JSON.stringify({ type: 'control', text: 'conversation-chain-start', trace_id: 't-watch999' }) });
  const stateEv = debugEvents.find((e) => e.cat === 'turn' && e.event === 'state');
  assert.equal(stateEv?.traceId, 't-watch999');
});

test('"Watch together": isWatchIgnoredApp and sanitizeWatchAppContext hide Discord and other call apps', () => {
  for (const app of ['Discord', 'discord ptb', 'Discord Canary', 'Discord Helper', 'Vesktop', 'FaceTime', 'zoom.us', 'Zoom Workplace', 'Microsoft Teams', 'Skype', 'Webex']) {
    assert.equal(isWatchIgnoredApp(app), true, `expected to ignore ${app}`);
  }
  for (const app of ['', 'Safari', 'Google Chrome', 'VLC', 'IINA', 'Finder', 'Telegram']) {
    assert.equal(isWatchIgnoredApp(app), false, `did not expect to ignore ${app}`);
  }

  // If Discord is active at once with no video before it, nothing about Discord leaves
  const initialDiscord = sanitizeWatchAppContext({ app: 'Discord', title: '#voice - Discord' });
  assert.deepEqual(initialDiscord, { app: '', title: '', ignored: true, nextAllowed: undefined });

  // Watching YouTube in Safari
  const watching = sanitizeWatchAppContext({ app: 'Safari', title: 'Обзор игры - YouTube' }, initialDiscord.nextAllowed);
  assert.deepEqual(watching, {
    app: 'Safari',
    title: 'Обзор игры - YouTube',
    ignored: false,
    nextAllowed: { app: 'Safari', title: 'Обзор игры - YouTube' },
  });

  // Switched to Discord: the YouTube context stays, the Discord title does not leak
  const altTabbed = sanitizeWatchAppContext({ app: 'Discord', title: 'Личка с другом - Discord' }, watching.nextAllowed);
  assert.deepEqual(altTabbed, {
    app: 'Safari',
    title: 'Обзор игры - YouTube',
    ignored: true,
    nextAllowed: { app: 'Safari', title: 'Обзор игры - YouTube' },
  });

  // A full-screen Safari with an empty title keeps the name of the video
  const fullscreenSafari = sanitizeWatchAppContext({ app: 'Safari', title: '' }, watching.nextAllowed);
  assert.deepEqual(fullscreenSafari, {
    app: 'Safari',
    title: 'Обзор игры - YouTube',
    ignored: false,
    nextAllowed: { app: 'Safari', title: 'Обзор игры - YouTube' },
  });

  // Went back to VLC: the context is updated (and an empty title of another app does not inherit the old one)
  const backToVideo = sanitizeWatchAppContext({ app: 'VLC', title: 'movie.mkv' }, altTabbed.nextAllowed);
  assert.deepEqual(backToVideo, {
    app: 'VLC',
    title: 'movie.mkv',
    ignored: false,
    nextAllowed: { app: 'VLC', title: 'movie.mkv' },
  });
  // Switching to an app without media (Finder, Mail) keeps the context of the active video
  const otherNonMedia = sanitizeWatchAppContext({ app: 'Finder', title: '' }, backToVideo.nextAllowed);
  assert.deepEqual(otherNonMedia, {
    app: 'VLC',
    title: 'movie.mkv',
    ignored: false,
    nextAllowed: { app: 'VLC', title: 'movie.mkv' },
  });
  const mailFocus = sanitizeWatchAppContext({ app: 'Mail', title: 'Входящие' }, backToVideo.nextAllowed);
  assert.equal(mailFocus.app, 'VLC');
  assert.equal(mailFocus.title, 'movie.mkv');
  assert.equal(isWatchMediaApp('Safari'), true);
  assert.equal(isWatchMediaApp('Mail'), false);

  // Switching to another player with an empty title updates the app and does not inherit the title
  const emptyOtherMedia = sanitizeWatchAppContext({ app: 'Safari', title: '' }, backToVideo.nextAllowed);
  assert.deepEqual(emptyOtherMedia, {
    app: 'Safari',
    title: '',
    ignored: false,
    nextAllowed: { app: 'Safari', title: '' },
  });
});

test('repeated settings are not sent twice over WS, a reconnection resets the cache', () => {
  const t = setup();
  const baseLen = t.sent.length;
  t.c.setTtsOptions(true, true);
  t.c.setTtsOptions(true, true);
  t.c.setLocalTts(true);
  t.c.setClaude('on', 'claude');
  t.c.setClaude('on', 'claude');
  const status = { enabled: true, confirmMode: 'smart' as const, reminderList: 'Марина', writableDirs: ['/tmp'], fingerprint: '' };
  t.c.setMacTools(status);
  t.c.setMacTools({ ...status });

  const added = t.sent.slice(baseLen);
  assert.equal(added.filter((m) => m.type === 'tts-mode').length, 1);
  assert.equal(added.filter((m) => m.type === 'claude-status').length, 1);
  assert.equal(added.filter((m) => m.type === 'mac-tools-status').length, 1);

  // After a reconnection the cache is reset and the values are sent again
  t.server({ type: 'set-model-and-conf', conf_uid: 'a' });
  const afterReconnect = t.sent.length;
  t.c.setTtsOptions(true, true);
  t.c.setClaude('on', 'claude');
  t.c.setMacTools(status);
  const resent = t.sent.slice(afterReconnect);
  assert.equal(resent.filter((m) => m.type === 'tts-mode').length, 1);
  assert.equal(resent.filter((m) => m.type === 'claude-status').length, 1);
  assert.equal(resent.filter((m) => m.type === 'mac-tools-status').length, 1);
});

test('"Watch together": a silent watch-brief-ask and a series of frames in watch-chunk', async () => {
  const t = setup();
  t.c.setWatchTogether(true);
  t.c.sendWatchChunk({
    pcm16: 'AAAA',
    durationSec: 7.5,
    image: 'data:image/jpeg;base64,LATEST',
    frames: [
      { dtSec: 5.0, image: 'data:image/jpeg;base64,F1' },
      { dtSec: 2.5, image: 'data:image/jpeg;base64,F2' },
      { dtSec: 0.0, image: 'data:image/jpeg;base64,LATEST' },
    ],
    app: 'Safari',
    title: 'Man City 2-1 Leeds United - YouTube',
  });
  const chunkMsg = t.sent.at(-1);
  assert.equal(chunkMsg.type, 'watch-chunk');
  assert.equal(chunkMsg.frames.length, 3);

  // A silent background request for facts neither turns to thinking nor raises waiting
  t.server({
    type: 'watch-brief-ask',
    id: 'b1',
    title: 'Man City 2-1 Leeds United - YouTube',
    question: 'Фактическая справка о матче...',
  });
  assert.equal(t.c.state, 'idle');
  assert.equal(t.c.waiting, false);
  assert.equal(t.questions.at(-1), 'Фактическая справка о матче...');
  t.answer({ text: 'Сити в голубом, Халл в чёрно-жёлтом, вратарь Сити — Доннарумма.' });
  await t.tick();
  assert.deepEqual(t.sent.at(-1), {
    type: 'watch-brief-answer',
    id: 'b1',
    title: 'Man City 2-1 Leeds United - YouTube',
    text: 'Сити в голубом, Халл в чёрно-жёлтом, вратарь Сити — Доннарумма.',
  });
  assert.equal(t.c.state, 'idle');
});

test('Motion: restPose from stand for missing bones, and isLoop()', () => {
  const nodes: Record<string, Object3D> = {
    hips: new Object3D(),
    head: new Object3D(),
    leftIndexProximal: new Object3D(),
  };
  const vrm: any = {
    meta: { metaVersion: '1' },
    humanoid: {
      normalizedHumanBones: nodes,
      getNormalizedBoneNode: (n: string) => nodes[n],
      normalizedRestPose: { hips: { position: [0, 1, 0] } },
    },
  };
  const turn = (deg: number) =>
    new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (deg * Math.PI) / 180).toArray().map((x) => x * 1e4);
  const standClip = {
    fps: 10,
    loop: true,
    bones: {
      head: [...turn(0), ...turn(0)],
      leftIndexProximal: [...turn(45), ...turn(45)],
    },
    hips: [0, 0, 0, 0, 0, 0],
  };
  const lookClip = {
    fps: 10,
    loop: false,
    bones: { head: [...turn(30), ...turn(30)] },
    hips: [0, 0, 0, 0, 0, 0],
  };
  const m = new Motion(vrm, { stand: standClip, lookAround: lookClip });
  assert.equal(m.isLoop('stand'), true);
  assert.equal(m.isLoop('lookAround'), false);
  assert.equal(m.isLoop('missing'), false);

  m.play('lookAround', 0);
  m.update(0.1);
  const fingerAngle = (2 * Math.acos(Math.min(1, nodes.leftIndexProximal.quaternion.w)) * 180) / Math.PI;
  assert.ok(Math.abs(fingerAngle - 45) < 0.5, `the finger must keep the restPose of stand (45 degrees), got ${fingerAngle}`);
});

test('the voice on the Mac: sentences follow each other, tags with an underscore, a debug line for a continued phrase', async () => {
  const debugEvents: any[] = [];
  let socket: any;
  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send() {}
    close() {}
  };
  const lines: string[] = [];
  const prepared: string[] = [];
  const played: string[] = [];
  let finish = () => {};
  const c = new Conversation({
    onState() {},
    onError() {},
    onLine: (l) => lines.push(l.text),
    play: async () => assert.fail('звука с сервера нет'),
    prepareVoice: (text) => {
      prepared.push(text);
      return {
        play: (onFirstAudio) => {
          played.push(text);
          onFirstAudio();
          return new Promise<void>((r) => { finish = r; });
        },
      };
    },
    stop: () => finish(),
    onReady() {},
    askClaude: async () => ({ error: 'network' }),
    cancelClaude() {},
    onMode() {},
    onDebugEvent: (ev) => debugEvents.push(ev),
  });
  c.connect('ws://x');
  const server = (m: object) => socket.onmessage({ data: JSON.stringify(m) });
  const tick = () => new Promise((r) => setImmediate(r));
  server({ type: 'set-model-and-conf', conf_uid: 'a' });
  c.setLocalTts(true);

  // The first sentence sounds, the second is being prepared meanwhile
  server({ type: 'control', text: 'conversation-chain-start' });
  server({ type: 'audio', audio: null, tts_text: 'Первая.', display_text: { text: '[soft_smile] Первая.' }, actions: { expressions: ['warm'] } });
  server({ type: 'audio', audio: null, tts_text: 'Вторая.', display_text: { text: 'Вторая.' }, actions: { expressions: ['neutral'] } });
  server({ type: 'backend-synth-complete' });
  await tick();
  assert.deepEqual(prepared, ['Первая.', 'Вторая.']);
  assert.deepEqual(played, ['Первая.']);
  assert.deepEqual(lines, ['Первая.'], 'the tag [soft_smile] with an underscore is cut out');
  assert.equal(c.state, 'speaking');

  finish();
  await tick();
  assert.deepEqual(played, ['Первая.', 'Вторая.']);
  assert.deepEqual(lines, ['Первая.', 'Вторая.']);
  const silences = debugEvents.filter((e) => e.event === 'silence');
  assert.equal(silences.length, 1, 'silence between sentences is seen in the journal');
  assert.ok(silences[0].ms >= 0);
  finish();
  await tick();
  server({ type: 'control', text: 'conversation-chain-end' });
  assert.equal(c.state, 'idle');

  // A phrase continued during thinking is logged as turn:voice_continue (debug), not as turn:interrupt (warn)
  debugEvents.length = 0;
  c.userStartedSpeaking(1000);
  c.userStoppedSpeaking(new Float32Array(1600), [], [], 2000);
  c.userStartedSpeaking(2400);
  assert.equal(debugEvents.some((e) => e.event === 'voice_continue' && e.level === 'debug'), true);
  assert.equal(debugEvents.some((e) => e.event === 'interrupt' && e.level === 'warn'), false);
});

test('the hands are in front of the body while she works', () => {
  for (const mode of ['write', 'read', 'ui'] as const) {
    for (const time of [0, 0.4, 1.1, 2.3]) {
      const turns = new Map(workPose(mode, time).map(([bone, ...turn]) => [bone, turn]));
      for (const [side, out] of [['left', 1], ['right', -1]] as const) {
        // A straight arm of a VRM: the shoulder, the elbow and the wrist on one line to the side
        const joints = (['UpperArm', 'LowerArm', 'Hand'] as const).map((part, i) => {
          const joint = new Object3D();
          joint.position.x = out * (i ? 0.25 : 0.12);
          const [x, y, z] = turns.get(`${side}${part}`)!;
          joint.rotation.set(x, y, z);
          return joint;
        });
        joints[0].add(joints[1]);
        joints[1].add(joints[2]);
        const [shoulder, elbow, hand] = joints.map((joint) => joint.getWorldPosition(new Vector3()));
        assert.ok(elbow.y < shoulder.y - 0.15, `${mode}: the ${side} elbow is down`);
        assert.ok(hand.z > 0.15, `${mode}: the ${side} hand is in front, not at ${hand.z.toFixed(2)}`);
        assert.ok(hand.x * out < elbow.x * out, `${mode}: the ${side} hand is nearer to the middle than the elbow`);
      }
    }
  }
});
