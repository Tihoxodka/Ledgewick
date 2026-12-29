// Used by talk.sh: app_talk.mjs <address> <speech.wav> <language>. The app's own conversation code without its window
import { readFileSync } from 'node:fs';

const app = new URL('../../apps/desktop/src/', import.meta.url).href;
const { Conversation } = await import(`${app}renderer/conversation.ts`);
const { macToolsFingerprint } = await import(`${app}mac-tools.ts`);
const [address, speech, language = 'ru'] = process.argv.slice(2);
const say = {
  ru: {
    list: 'Дела', milk: 'Купить молоко', bank: 'Позвонить в банк', typed: 'Привет! Назови столицу Японии.', tool: 'Что у меня в напоминаниях?',
    incognito: 'Скажи одно слово: тест', long: 'Расскажи длинную историю про маяк.', sum: 'Сколько будет два плюс три?', heard: 'Какой сегодня день недели', back: 'Ещё тут?',
    from: 'Клиника', visit: 'Вы записаны к стоматологу завтра в 14:30', who: 'А кто это написал?', yes: 'Да, добавь в календарь', nothing: 'Да',
  },
  en: {
    list: 'Errands', milk: 'Buy milk', bank: 'Call the bank', typed: 'Hi! What is the capital of Japan?', tool: 'What is in my reminders?',
    incognito: 'Say one word: test', long: 'Tell me a long story about a lighthouse.', sum: 'How much is two plus three?', heard: 'What day of the week is it', back: 'Still there?',
    from: 'Clinic', visit: 'You have a dentist appointment tomorrow at 2:30 pm', who: 'Who wrote that?', yes: 'Yes, add it to the calendar', nothing: 'Yes',
  },
}[language];
const reminders = [
  { id: '1', title: say.milk, list: say.list, completed: false },
  { id: '2', title: say.bank, list: say.list, completed: false },
];

let reply = [];
let tools = [];
let idle = () => {};
let judged = () => {};
let ready;
const isReady = new Promise((r) => { ready = r; });
const c = new Conversation({
  onState(s) { if (s === 'idle' && reply.length) idle(); },
  onError(e) { console.log('  ERROR', e); },
  onLine(l) { if (l.text) reply.push(l.text); },
  play: async (a) => { reply.push(`<sound ${Math.round(a.length * 3 / 4 / 48000)}s>`); },
  stop() {},
  onReady() { ready(); },
  askClaude: async () => ({ error: 'network' }),
  cancelClaude() {},
  onMode(m) { console.log('  mode', JSON.stringify(m)); },
  onUserTranscription(t) { console.log('  heard:', t); },
  onWatchMode(e) { console.log('  watch', e); },
  onNewsJudged(id, worth, later) { judged({ id, worth, later }); },
  async runMacTool(call) {
    tools.push(`${call.tool} ${JSON.stringify(call.args)}`);
    return { ok: true, data: { reminders, count: reminders.length } };
  },
});
c.connect(address);
await isReady;
c.setMacTools({ enabled: true, confirmMode: 'smart', reminderList: say.list, writableDirs: [], permissions: {}, fingerprint: macToolsFingerprint() });

async function turn(name, start) {
  reply = [];
  tools = [];
  console.log(name);
  const done = new Promise((r) => { idle = r; });
  const began = Date.now();
  start();
  let timer;
  await Promise.race([done, new Promise((r) => { timer = setTimeout(() => { console.log('  NO END'); r(); }, 25_000); })]);
  clearTimeout(timer);
  console.log('  ', reply.join(' | '), tools.length ? `\n   tools: ${tools.join('; ')}` : '', `(${Date.now() - began} ms)`);
  await new Promise((r) => { setTimeout(r, 300); });
}

function samples(file) {
  const b = readFileSync(file);
  const from = b.indexOf('data') + 8; // after the name and the length of the block
  return Float32Array.from(new Int16Array(b.buffer.slice(b.byteOffset + from, b.byteOffset + from + ((b.length - from) & ~1))), (x) => x / 32768);
}

await turn('typed', () => c.sendText(say.typed));
await turn('spoken', () => { c.userStartedSpeaking(); c.userStoppedSpeaking(samples(speech), [], []); });
await turn('spoken, recognized by the app', () => { c.userStartedSpeaking(); c.userStoppedSpeaking(samples(speech), [], [], Date.now(), say.heard); });
await turn('mac tool', () => c.sendText(say.tool));
await turn('set up', () => c.tell({ event: 'set-up' }));
await turn('speaks first', () => c.speakUp([], []));
const isJudged = new Promise((r) => { judged = r; setTimeout(() => r('NO ANSWER'), 25_000); });
const item = { source: 'messages', id: 1, from: say.from, chat: '1', at: new Date().toISOString(), text: say.visit };
console.log('news', c.judgeNews({ id: 1, items: [item], more: 0 }), JSON.stringify(await isJudged));
await turn('she tells and asks', () => c.tell({ event: 'news' }));
await turn('a question about it', () => c.sendText(say.who));
await turn('one calendar_add', () => c.sendText(say.yes));
await turn('no second one', () => c.sendText(say.nothing));
c.setSessionProfile(true);
await turn('incognito', () => c.sendText(say.incognito));
c.setSessionProfile(false);
await turn('interrupted', () => {
  c.sendText(say.long);
  // In the middle of the reply, however long the model thinks: a stop before the first word ends nothing
  const waiting = setInterval(() => { if (reply.length) { clearInterval(waiting); setTimeout(() => c.stopReply(), 300); } }, 50);
});
await turn('after it', () => c.sendText(say.sum));
c.setMode('teacher');
await turn('lesson', () => c.sendText('Hej! Jag har två hund.'));
c.setMode('');
await turn('back', () => c.sendText(say.back));
process.exit(0);
