/** New messages and letters: what is fetched, what counts as told, and when she may speak. Everything here is made up. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { MAIL_SCRIPT } from '../src/main/mac-mail.ts';
import { News } from '../src/main/news.ts';
import { mayTellNews, NewsDesk } from '../src/renderer/news.ts';
import type { MacToolResult } from '../src/settings.ts';

const dir = mkdtempSync(join(tmpdir(), 'ledgewick-news-'));
after(() => rmSync(dir, { recursive: true }));

const ok = (data: unknown): MacToolResult => ({ ok: true, data });
const text = (id: number) => ({ id, from: 'Анна', at: '2026-12-27T10:00:00', text: `сообщение ${id}` });

let files = 0;
function setUp(file = join(dir, `news${++files}.json`)) {
  const state = {
    file, wanted: { messages: true, mail: false }, last: 10, messages: [] as ReturnType<typeof text>[], stamp: 'a' as string | undefined,
    unread: 3, searches: 0, letters: [] as ReturnType<typeof text>[], running: true, fail: undefined as MacToolResult | undefined, calls: [] as unknown[], changes: 0,
  };
  const news = new News({
    file,
    wanted: () => state.wanted,
    native: async (_cmd, args) => {
      state.calls.push(args.after);
      const fresh = args.after === undefined ? [] : state.messages.filter((m) => m.id > Number(args.after));
      return state.fail ?? ok({ last: state.last, messages: fresh });
    },
    mail: async (_cmd, args) => {
      state.calls.push(['mail', args.after]);
      if (state.fail) return state.fail;
      if (state.running && args.unread !== undefined && state.unread <= Number(args.unread)) return ok({ running: true, same: true, unread: state.unread, messages: [] });
      state.searches++;
      return ok(state.running ? { unread: state.unread, running: true, last: 5, messages: args.after === undefined ? [] : state.letters, more: 2 } : { running: false, messages: [] });
    },
    stamp: () => state.stamp,
    onChange: () => { state.changes++; },
  });
  return { state, news };
}

test('news: what was there at the first start is old, the rest comes until it is told, also after a restart', async () => {
  const { state, news } = setUp();
  assert.equal(await news.check(), null);
  Object.assign(state, { last: 12, messages: [text(11), text(12)], stamp: 'b' });
  const batch = (await news.check())!;
  assert.deepEqual(batch.items.map((i) => [i.source, i.id]), [['messages', 11], ['messages', 12]]);
  // Not told yet: it comes again, and to a new start of the app too
  const again = setUp(state.file);
  Object.assign(again.state, { last: 12, messages: state.messages });
  assert.equal((await again.news.check())!.items.length, 2);
  const second = (await news.check())!;
  news.done(batch.id); // an old batch says nothing about the new one
  assert.equal((await news.check())!.items.length, 2);
  news.done(second.id + 1);
  assert.equal(await news.check(), null);
  // On the disk are only numbers
  assert.equal(readFileSync(state.file, 'utf8'), '{"messages":12}');
});

test('news: the database is not opened while it has not changed, a new one is begun anew', async () => {
  const { state, news } = setUp();
  await news.check();
  await news.check();
  assert.equal(state.calls.length, 1);
  state.stamp = 'b';
  await news.check();
  assert.equal(state.calls.length, 2);
  Object.assign(state, { stamp: 'c', last: 3, messages: [] });
  await news.check();
  Object.assign(state, { stamp: 'd', last: 4, messages: [text(4)] });
  assert.equal((await news.check())!.items.length, 1);
});

test('news: turned off or in incognito nothing is fetched, turned on again it begins with what comes then', async () => {
  const { state, news } = setUp();
  await news.check();
  state.wanted = { messages: false, mail: false };
  Object.assign(state, { last: 11, messages: [text(11)], stamp: 'b' });
  assert.equal(await news.check(), null);
  assert.equal(state.calls.length, 1);
  // Incognito keeps the mark, so what came meanwhile is told afterwards
  state.wanted = { messages: true, mail: false };
  assert.equal((await news.check())!.items.length, 1);
  news.forget('messages');
  assert.equal(await news.check(), null);
  // Turned off while the helper was reading
  state.messages = [text(12)];
  Object.assign(state, { last: 12, stamp: 'e' });
  const reading = news.check();
  state.wanted = { messages: false, mail: false };
  assert.equal(await reading, null);
});

test('news: letters rarely, never when Mail is not running; no access is shown and gone when it is given', async () => {
  const { state, news } = setUp();
  state.wanted = { messages: false, mail: true };
  state.running = false;
  assert.equal(await news.check(0), null);
  assert.ok(!existsSync(state.file));
  state.running = true;
  assert.equal(await news.check(1000), null);
  assert.equal(state.calls.length, 1);
  await news.check(31_000);
  state.letters = [text(5)];
  state.unread = 4;
  const batch = (await news.check(62_000))!;
  assert.deepEqual([batch.items[0].source, batch.more], ['mail', 2]);
  state.fail = { ok: false, error: 'x', permission: 'mail' } as MacToolResult;
  assert.equal(await news.check(93_000), null);
  assert.ok(news.closed.has('mail'));
  state.fail = { ok: false, error: 'cancelled' } as MacToolResult; // says nothing about the access
  await news.check(124_000);
  assert.ok(news.closed.has('mail'));
  state.fail = undefined;
  await news.check(155_000); // after a failure it rests longer
  assert.ok(news.closed.has('mail'));
  await news.check(185_000);
  assert.ok(!news.closed.has('mail'));
  assert.equal(state.changes, 2);
});

test('news: Mail is searched only when there are more unread letters, and every five minutes', async () => {
  const { state, news } = setUp();
  state.wanted = { messages: false, mail: true };
  await news.check(0);
  for (const [at, unread, searches] of [[30, 3, 1], [60, 2, 1], [90, 3, 2], [120, 3, 2], [380, 3, 2], [410, 3, 3]]) {
    state.unread = unread;
    await news.check(at * 1000);
    assert.equal(state.searches, searches, `${at} s`);
  }
});

test('news: she speaks only at a good moment', () => {
  const good = { enabled: true, state: 'idle', waiting: false, silentMs: 20_000, userIdleSeconds: 5, busy: false };
  assert.ok(mayTellNews(good));
  for (const bad of [{ enabled: false }, { state: 'speaking' }, { waiting: true }, { silentMs: 3000 }, { userIdleSeconds: 3000 }, { busy: true }]) {
    assert.ok(!mayTellNews({ ...good, ...bad }), JSON.stringify(bad));
  }
});

test('news: from the fetch to the first word', () => {
  const desk = new NewsDesk();
  assert.equal(desk.next(0), 'fetch');
  desk.sent(1, 0);
  assert.equal(desk.next(1000), undefined);
  assert.equal(desk.judged(7, 1, false, 1000), false); // of another batch
  assert.equal(desk.judged(1, 0, false, 1000), true); // nothing to tell: done with
  desk.sent(2, 2000);
  desk.judged(2, 1, false, 3000);
  assert.equal(desk.next(4000), 'tell');
  desk.telling();
  assert.equal(desk.state('thinking', 4000), undefined);
  assert.equal(desk.state('speaking', 5000), 2);
  assert.equal(desk.next(6000), undefined); // not every message of a lively chat
  assert.equal(desk.next(66_000), 'fetch');
  // Interrupted before the first word: not told
  desk.sent(3, 70_000);
  desk.judged(3, 1, false, 70_000);
  desk.telling();
  assert.equal(desk.state('listening', 71_000), undefined);
  assert.equal(desk.next(200_000), 'fetch');
  // Kept too long: the person may have read it meanwhile
  desk.sent(4, 200_000);
  desk.judged(4, 1, false, 201_000);
  assert.equal(desk.next(400_000), 'fetch');
  // The server is busy, or silent, or gone
  desk.sent(5, 400_000);
  assert.equal(desk.judged(5, 0, true, 401_000), false);
  assert.equal(desk.next(402_000), undefined);
  desk.sent(6, 500_000);
  assert.equal(desk.next(700_000), undefined);
  assert.equal(desk.next(800_000), 'fetch');
  desk.sent(7, 800_000);
  desk.state('offline', 800_000);
  assert.equal(desk.next(801_000), 'fetch');
});

test('news: new letters from Mail', () => {
  const letter = (id: number, more: { read?: boolean; junk?: boolean; headers?: string } = {}) => ({
    id: () => id, sender: () => 'Анна <anna@example.com>', subject: () => 'Привет', dateReceived: () => new Date(), content: () => `письмо ${id}`,
    readStatus: () => more.read ?? false, junkMailStatus: () => more.junk ?? false, allHeaders: () => more.headers ?? '',
  });
  const inbox = [letter(9), letter(8, { read: true }), letter(7, { junk: true }), letter(6, { headers: 'From: x\nPrecedence: bulk' }), letter(5, { headers: 'List-Unsubscribe: <x>' }), letter(3)];
  const run = (args: object, running = true) => {
    const whose = (filter: { id?: number }) => {
      const found = filter.id === undefined ? inbox : inbox.filter((m) => m.id() === filter.id);
      return Object.assign(() => found, { id: () => found.map((m) => m.id()), readStatus: () => found.map((m) => m.readStatus()) });
    };
    const Mail = { running: () => running, inbox: { messages: { whose }, unreadCount: () => 4 } };
    return JSON.parse(runInNewContext(`${MAIL_SCRIPT}\nhandle(req)`, { Application: () => Mail, req: { cmd: 'mail_new', args } })).data;
  };
  assert.deepEqual(run({}), { running: true, unread: 4, last: 9, messages: [], more: 0 });
  assert.deepEqual(run({ after: 4, unread: 4 }), { running: true, unread: 4, same: true, messages: [] });
  assert.equal(run({ after: 4, unread: 3 }).messages.length, 3);
  assert.deepEqual(run({}, false), { running: false, messages: [] });
  const found = run({ after: 4 });
  assert.deepEqual(found.messages.map((m: { id: number; bulk: boolean }) => [m.id, m.bulk]), [[5, true], [6, true], [9, false]]);
  assert.deepEqual([found.last, found.messages[2].text], [9, 'письмо 9']);
  assert.equal(run({ after: 4, limit: 1 }).more, 3);
});

const helper = join(import.meta.dirname, '../out/native/mac_tools');
test('news: new messages from a made-up database', { skip: !existsSync(helper) && 'the helper is not compiled' }, () => {
  const db = join(dir, 'chat.db');
  const now = `(strftime('%s','now') - 978307200) * 1000000000`;
  execFileSync('/usr/bin/sqlite3', [db, `
    CREATE TABLE message (text TEXT, attributedBody BLOB, date INTEGER, is_from_me INTEGER, is_read INTEGER, item_type INTEGER,
      associated_message_type INTEGER, handle_id INTEGER, cache_has_attachments INTEGER);
    CREATE TABLE handle (id TEXT); CREATE TABLE chat (display_name TEXT, style INTEGER, chat_identifier TEXT);
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
    INSERT INTO handle VALUES ('+15550100'), ('Klinik');
    INSERT INTO chat VALUES ('', 45, '+15550100'), ('Соседи', 43, 'chat1');
    INSERT INTO message VALUES
      ('старое', NULL, ${now}, 0, 0, 0, 0, 1, 0), ('новое', NULL, ${now}, 0, 0, 0, 0, 1, 0), ('моё', NULL, ${now}, 1, 0, 0, 0, 1, 0),
      ('прочитано', NULL, ${now}, 0, 1, 0, 0, 1, 0), ('сердечко', NULL, ${now}, 0, 0, 0, 2000, 1, 0), ('вошёл', NULL, ${now}, 0, 0, 1, 0, 1, 0),
      ('в группе', NULL, ${now}, 0, 0, 0, 0, 2, 0), (char(65532), NULL, ${now}, 0, 0, 0, 0, 1, 1), ('давно', NULL, 1000, 0, 0, 0, 0, 1, 0);
    INSERT INTO chat_message_join SELECT CASE ROWID WHEN 7 THEN 2 ELSE 1 END, ROWID FROM message;`]);
  const run = (args: object) => JSON.parse(spawnSync(helper, ['messages_new'], { input: JSON.stringify({ cmd: 'messages_new', args: { db, ...args } }), encoding: 'utf8' }).stdout).data;
  assert.deepEqual(run({}), { last: 9, messages: [] });
  const { last, messages } = run({ after: 1 });
  assert.equal(last, 9);
  assert.deepEqual(messages.map((m: any) => [m.id, m.from, m.group, m.text, m.attachment]), [
    [2, '', '', 'новое', false], [7, 'Klinik', 'Соседи', 'в группе', false], [8, '', '', '', true],
  ]);
});
