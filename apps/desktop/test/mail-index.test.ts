/** Letters from the files of Mail: a made-up folder with its list of letters, made-up people. */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { htmlText, readLetterFile } from '../src/main/mail-file.ts';
import { mailFromFiles } from '../src/main/mail-index.ts';
import { News } from '../src/main/news.ts';
import type { MacToolResult } from '../src/settings.ts';

const dir = mkdtempSync(join(tmpdir(), 'ledgewick-mail-'));
after(() => rmSync(dir, { recursive: true }));

const emlx = (letter: string | Buffer, flags = 1) => {
  const bytes = Buffer.from(letter);
  return Buffer.concat([Buffer.from(`${bytes.length}      \n`), bytes, Buffer.from(`<?xml version="1.0"?><plist><dict><key>flags</key>\n\t<integer>${flags}</integer></dict></plist>`)]);
};
const crlf = (s: string) => s.replace(/\n/g, '\r\n');

test('mail file: the parts, the charsets and the attachments of a letter', () => {
  const letter = readLetterFile(emlx(crlf(`From: Anna <anna@example.com>
To: "Berg, Olle" <olle@example.com>,
 kim@example.com
Content-Type: multipart/mixed; boundary="a b"

--a b
Content-Type: multipart/alternative; boundary=in

--in
Content-Type: text/plain; charset=utf-8

simple
--in
Content-Type: text/html; charset="windows-1251"
Content-Transfer-Encoding: base64

${Buffer.from([0x3c, 0x70, 0x3e, 0xcf, 0xf0, 0xe8, 0xb8, 0xec, 0x3c, 0x2f, 0x70, 0x3e]).toString('base64')}
--in--
--a b
Content-Type: application/pdf; name="=?utf-8?B?${Buffer.from('счёт.pdf').toString('base64')}?="
Content-Transfer-Encoding: base64

AAAA
--a b
Content-Type: text/plain
Content-Disposition: attachment; filename*=utf-8''r%C3%A4kning.txt

not the letter
--a b--
`)));
  assert.equal(letter.text, 'Приём');
  assert.deepEqual(letter.to, ['olle@example.com', 'kim@example.com']);
  assert.deepEqual(letter.attachments, ['счёт.pdf', 'räkning.txt']);
  assert.equal(letter.junk, false);
  const soft = readLetterFile(emlx('Content-Transfer-Encoding: quoted-printable\nContent-Type: text/plain; charset=iso-8859-1\n\nTid f=F6r l=\n=E4kare 1 + 1 =3D 2', 2 ** 24 + 1));
  assert.deepEqual([soft.text, soft.junk], ['Tid för läkare 1 + 1 = 2', true]);
  assert.equal(htmlText('<style>p{}</style><p>Hej&nbsp;&ouml;l</p><!-- x --><div>kl.&#32;15<br>rum 2</div>'), 'Hej öl\nkl. 15\nrum 2');
  assert.throws(() => readLetterFile(Buffer.from('something else')));
});

const helper = join(import.meta.dirname, '../out/native/mac_tools');
const skip = !existsSync(helper) && 'the helper is not compiled';
const now = Math.floor(Date.now() / 1000);

function makeMail(name: string) {
  const root = join(dir, name);
  mkdirSync(join(root, 'V9'), { recursive: true });
  mkdirSync(join(root, 'V10/MailData'), { recursive: true });
  const index = join(root, 'V10/MailData/Envelope Index');
  const sql = (text: string) => execFileSync('/usr/bin/sqlite3', [index, text]);
  sql(`
    CREATE TABLE messages (ROWID INTEGER PRIMARY KEY, sender INTEGER, subject_prefix TEXT, subject INTEGER, summary INTEGER, date_received INTEGER,
      mailbox INTEGER, read INTEGER, deleted INTEGER);
    CREATE TABLE subjects (subject TEXT); CREATE TABLE addresses (address TEXT, comment TEXT); CREATE TABLE summaries (summary TEXT);
    CREATE TABLE mailboxes (url TEXT); CREATE TABLE labels (message_id INTEGER, mailbox_id INTEGER);
    INSERT INTO mailboxes VALUES ('imap://ONE/INBOX'), ('imap://TWO/%5BGmail%5D/All%20Mail'), ('imap://TWO/INBOX'), ('imap://ONE/Sent'), ('imap://ONE/Old/Inbox');
    INSERT INTO addresses VALUES ('anna@example.com', 'Анна'), ('shop@example.com', '');
    INSERT INTO subjects VALUES ('Приём'), ('Sale'), ('Hello');`);
  const add = (id: number, mailbox: number, subject: number, from: number, more: { read?: boolean; age?: number; text?: string; headers?: string; flags?: number; deleted?: boolean } = {}) => {
    sql(`INSERT INTO messages VALUES (${id}, ${from}, ${subject === 1 ? "'Re: '" : 'NULL'}, ${subject}, NULL, ${now - (more.age ?? 10)}, ${mailbox}, ${more.read ? 1 : 0}, ${more.deleted ? 1 : 0});`);
    if (more.text === undefined) return;
    const box = ['', 'ONE/INBOX.mbox', 'TWO/[Gmail].mbox/All Mail.mbox', '', 'ONE/Sent.mbox', ''][mailbox];
    const folder = join(root, 'V10', box, 'STORE/Data', ...[...String(Math.floor(id / 1000) || '')].reverse(), 'Messages');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.emlx`), emlx(`${more.headers ?? 'To: me@example.com'}\nContent-Type: text/plain; charset=utf-8\n\n${more.text}`, more.flags));
  };
  const native = async (cmd: string, args: object): Promise<MacToolResult> =>
    JSON.parse(spawnSync(helper, [], { input: JSON.stringify({ cmd, args: { running: true, ...args } }), encoding: 'utf8' }).stdout);
  const run = (cmd: string, args: object) => mailFromFiles(native, cmd, args as Record<string, unknown>, root);
  const data = async (cmd: string, args: object) => (await run(cmd, args))!.data as any;
  return { root, index, sql, add, native, run, data };
}

test('mail index: new letters of all inboxes, only what is unread, loaded and not junk', { skip }, async () => {
  const mail = makeMail('new');
  mail.add(999, 1, 1, 1, { text: 'старое' });
  assert.deepEqual(await mail.data('mail_new', {}), { running: true, files: true, last: 999, messages: [], more: 0 });
  mail.add(123456, 1, 1, 1, { text: 'завтра в 15:00' });
  mail.add(123457, 2, 3, 1, { text: 'a label' });
  mail.sql('INSERT INTO labels VALUES (123457, 3);');
  mail.add(123458, 2, 3, 1, { text: 'only in All Mail' });
  mail.add(123459, 1, 2, 2, { text: 'cheap', headers: 'List-Unsubscribe: <x>' });
  mail.add(123460, 1, 2, 2, { text: 'junk', flags: 2 ** 24 });
  mail.add(123461, 1, 3, 1, { text: 'read', read: true });
  mail.add(123462, 1, 3, 1, { text: 'long ago', age: 5 * 86_400 });
  mail.add(123463, 1, 3, 1, { text: 'deleted', deleted: true });
  mail.add(123464, 4, 3, 1, { text: 'sent' });
  const found = await mail.data('mail_new', { afterInFiles: 999, after: 5 });
  assert.deepEqual(found.messages.map((m: any) => [m.id, m.from, m.subject, m.text, m.bulk]), [
    [123456, 'Анна <anna@example.com>', 'Re: Приём', 'завтра в 15:00', false],
    [123457, 'Анна <anna@example.com>', 'Hello', 'a label', false],
    [123459, 'shop@example.com', 'Sale', 'cheap', true],
  ]);
  assert.equal(found.last, 123461);
  assert.equal((await mail.data('mail_new', { afterInFiles: 999, limit: 1 })).more, 3);
  // In the list, but its text is not here yet: the next time. If it never comes, it is told without the text
  mail.add(123470, 1, 3, 1);
  assert.deepEqual(await mail.data('mail_new', { afterInFiles: 123461 }), { running: true, files: true, last: 123469, messages: [], more: 0 });
  mail.sql(`UPDATE messages SET date_received = ${now - 600} WHERE ROWID = 123470;`);
  assert.equal((await mail.data('mail_new', { afterInFiles: 123461 })).messages.length, 1);
});

test('mail index: search and reading', { skip }, async () => {
  const mail = makeMail('search');
  mail.add(1, 1, 1, 1, { text: 'в среду', age: 300 });
  mail.add(2, 1, 2, 2, { text: 'the word is in the text: дантист', age: 200, read: true });
  mail.add(3, 1, 3, 1, { text: 'nothing', age: 100 });
  mail.add(4, 4, 3, 1, { text: 'sent', age: 50 });
  const ids = async (args: object) => (await mail.data('mail_search', args)).messages.map((m: any) => m.id);
  assert.deepEqual(await ids({}), [3, 2, 1]);
  assert.deepEqual(await ids({ limit: 1 }), [3]);
  assert.deepEqual(await ids({ query: 'приём' }), [1]);
  assert.deepEqual(await ids({ query: 'ДАНТИСТ' }), [2]);
  assert.deepEqual(await ids({ sender: 'анна' }), [3, 1]);
  assert.deepEqual(await ids({ unreadOnly: true }), [3, 1]);
  const { date, ...first } = (await mail.data('mail_search', { query: 'приём' })).messages[0];
  assert.match(date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
  assert.deepEqual(first, { id: 1, subject: 'Re: Приём', sender: 'Анна <anna@example.com>', read: false, mailbox: 'INBOX', preview: 'в среду' });
  const letter = await mail.data('mail_read', { id: 4 });
  assert.deepEqual([letter.mailbox, letter.content, letter.truncated, letter.to], ['Sent', 'sent', false, ['me@example.com']]);
  assert.equal(await mail.run('mail_read', { id: 77 }), undefined); // Mail may know
  // The selected letters: the same number has to mean the same letter
  assert.equal((await mail.data('mail_current', { ids: [1, 3], subjects: ['Re: Приём', 'Hello'] })).count, 2);
  assert.equal(await mail.run('mail_current', { ids: [1], subjects: ['Another'] }), undefined);
});

test('mail index: nothing is written there; closed, unknown or without Mail it says so', { skip }, async () => {
  const mail = makeMail('states');
  mail.add(1, 1, 1, 1, { text: 'x' });
  const before = [readFileSync(mail.index).toString('hex'), statSync(mail.index).mtimeMs];
  await mail.data('mail_search', {});
  assert.deepEqual([readFileSync(mail.index).toString('hex'), statSync(mail.index).mtimeMs], before);
  const off = (cmd: string, args: object) => mail.native(cmd, { ...args, running: false });
  assert.deepEqual((await mailFromFiles(off, 'mail_new', {}, mail.root))!.data, { running: false, messages: [] });
  assert.equal((await mailFromFiles(off, 'mail_search', {}, mail.root))!.ok, false);
  assert.equal(await mailFromFiles(mail.native, 'mail_new', {}, join(dir, 'nowhere')), undefined);
  mail.sql('ALTER TABLE messages RENAME COLUMN date_received TO arrived;');
  assert.equal(await mail.run('mail_new', {}), undefined);
});

test('mail index: letters told by the numbers of Mail itself are not told again by those of its files, and the other way round', async () => {
  const file = join(dir, 'news.json');
  writeFileSync(file, '{"mail":500}');
  let files = true;
  const asked: unknown[] = [];
  const news = new News({
    file, wanted: () => ({ messages: false, mail: true }), native: async () => ({ ok: false }), stamp: () => undefined,
    mail: async (_cmd, args) => {
      asked.push([args.after, args.afterInFiles]);
      const mark = files ? args.afterInFiles : args.after;
      return { ok: true, data: { running: true, files, last: 40, messages: mark === undefined ? [] : [{ id: 40, from: 'A', at: '', text: 'x' }] } };
    },
  });
  assert.equal(await news.check(0), null);
  assert.equal(readFileSync(file, 'utf8'), '{"mailFiles":40}');
  const batch = (await news.check(31_000))!;
  news.done(batch.id);
  files = false;
  assert.equal(await news.check(62_000), null);
  assert.equal(readFileSync(file, 'utf8'), '{"mail":40}');
  assert.deepEqual(asked, [[500, undefined], [undefined, 40], [undefined, 40]]);
});
