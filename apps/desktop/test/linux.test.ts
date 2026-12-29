/** The helpers for Linux in native/linux: the calendar, letters, tabs and documents, with made-up files in a home of their own. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { browser, findByName, mail } from '../src/main/linux.ts';
import { linuxFolders } from '../src/main/mac-policy.ts';

const folder = join(import.meta.dirname, '../native/linux');
const python = (code: string, home: string, input = '') => spawnSync('/usr/bin/python3', ['-B', '-c', code], {
  cwd: folder, input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, TZ: 'Europe/Stockholm', LEDGEWICK_CALENDARS: join(home, 'calendars'), LANG: 'C.UTF-8' },
});
const missing = process.platform !== 'linux' ? 'only for Linux'
  : python('import dateutil', '/tmp').status !== 0 ? 'python-dateutil is not installed' : false;
const it = (name: string, run: (home: string) => void) => test(name, { skip: missing }, () => run(mkdtempSync(join(tmpdir(), 'linux-'))));

function tool(home: string, cmd: string, args: Record<string, unknown> = {}) {
  const done = spawnSync(join(folder, 'mac_tools'), {
    input: JSON.stringify({ cmd, args }), encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: home, TZ: 'Europe/Stockholm', LEDGEWICK_CALENDARS: join(home, 'calendars'), LANG: 'C.UTF-8' },
  });
  assert.equal(done.stderr, '');
  return JSON.parse(done.stdout);
}
const ok = (home: string, cmd: string, args = {}) => {
  const res = tool(home, cmd, args);
  assert.ok(res.ok, JSON.stringify(res));
  return res.data;
};
const ics = (home: string, name: string, lines: string[]) => {
  mkdirSync(join(home, 'calendars/work'), { recursive: true });
  writeFileSync(join(home, 'calendars/work', name), ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR', ''].join('\r\n'));
};

it('reminders: written down, listed by time, ticked once, and what is written is a proper file', (home) => {
  const made = ok(home, 'reminders_add', { list: 'Мира', title: 'Купить хлеб; молоко, сыр', due: '2030-01-05T18:00', notes: 'строка\nвторая' });
  assert.equal(made.listCreated, true);
  assert.equal(made.due, '2030-01-05T18:00:00+01:00');
  assert.equal(ok(home, 'reminders_add', { list: 'мира', titles: ['Позвонить', 'Лечь'], due: '2030-01-04' }).count, 2);
  const listed = ok(home, 'reminders_list', { list: 'МИРА' });
  assert.deepEqual(listed.items.map((i: { title: string }) => i.title).sort(), ['Купить хлеб; молоко, сыр', 'Лечь', 'Позвонить']);
  assert.equal(listed.items[2].title, 'Купить хлеб; молоко, сыр', 'the latest is the last');
  assert.equal(listed.items[2].notes, 'строка\nвторая');
  assert.equal(ok(home, 'reminders_complete', { list: 'Мира', title: 'хлеб' }).completed, true);
  assert.equal(tool(home, 'reminders_complete', { list: 'Мира', title: 'хлеб' }).code, 'reminder-not-found');
  assert.equal(ok(home, 'reminders_list', { list: 'Мира' }).total, 2);
  assert.deepEqual(ok(home, 'reminders_list', { list: 'Нет такого' }).availableLists, ['Мира']);
  const [list] = readdirSync(join(home, 'calendars'));
  for (const name of readdirSync(join(home, 'calendars', list)).filter((n) => n.endsWith('.ics'))) {
    const text = readFileSync(join(home, 'calendars', list, name), 'utf8');
    assert.ok(text.split('\r\n').every((line) => Buffer.byteLength(line) <= 75), 'no line is too long');
    assert.match(text, /^BEGIN:VCALENDAR\r\n[\s\S]*END:VCALENDAR\r\n$/);
  }
});

it('the calendar: a meeting is added, the overlap is named, it is moved, and one that is not there is refused', (home) => {
  const made = ok(home, 'calendar_add', { title: 'Врач', start: '2030-07-05T10:00', newCalendar: 'Календарь' });
  assert.deepEqual([made.end, made.calendar], ['2030-07-05T11:00:00+02:00', 'Календарь']);
  assert.deepEqual(ok(home, 'calendar_add', { title: 'Созвон', start: '2030-07-05T10:30' }).conflicts.map((c: { title: string }) => c.title), ['Врач']);
  const look = ok(home, 'calendar_move', { title: 'врач', from: '2030-07-05', start: '2030-07-06T12:00', look: true });
  assert.equal(look.start, '2030-07-06T12:00:00+02:00');
  assert.equal(ok(home, 'calendar_list', { from: '2030-07-05', to: '2030-07-05' }).total, 2, 'looking changes nothing');
  ok(home, 'calendar_move', { title: 'врач', from: '2030-07-05', start: '2030-07-06T12:00', id: look.id, expectStart: look.from });
  assert.deepEqual(ok(home, 'calendar_list', { from: '2030-07-05', to: '2030-07-07' }).events.map((e: { title: string }) => e.title), ['Созвон', 'Врач']);
  assert.equal(tool(home, 'calendar_move', { title: 'Йога', from: '2030-07-05', start: '2030-07-06T12:00' }).code, 'event-not-found');
  const whole = ok(home, 'calendar_add', { title: 'Отпуск', start: '2030-07-10' });
  assert.equal(whole.allDay, true);
  assert.equal(ok(home, 'calendar_list', { from: '2030-07-11', to: '2030-07-11' }).total, 0, 'a whole day does not reach into the next');
});

it('a repeating event keeps its hour over the change of the clocks, and only one of its days is moved', (home) => {
  ics(home, 'a.ics', ['BEGIN:VEVENT', 'UID:a', 'SUMMARY:Yoga', 'DTSTART;TZID=Europe/Stockholm:20300318T180000', 'DTEND;TZID=Europe/Stockholm:20300318T190000',
    'RRULE:FREQ=WEEKLY;UNTIL=20300430T160000Z', 'EXDATE;TZID=Europe/Stockholm:20300408T180000', 'X-OF-ANOTHER;KEY="a:b":kept', 'END:VEVENT']);
  const days = () => ok(home, 'calendar_list', { from: '2030-03-01', to: '2030-05-31' }).events.map((e: { start: string }) => e.start);
  assert.deepEqual(days(), ['2030-03-18T18:00:00+01:00', '2030-03-25T18:00:00+01:00', '2030-04-01T18:00:00+02:00', '2030-04-15T18:00:00+02:00',
    '2030-04-22T18:00:00+02:00', '2030-04-29T18:00:00+02:00']);
  assert.equal(ok(home, 'calendar_move', { title: 'yoga', from: '2030-04-01', start: '2030-04-02T09:00' }).repeats, true);
  assert.deepEqual(days().slice(1, 4), ['2030-03-25T18:00:00+01:00', '2030-04-02T09:00:00+02:00', '2030-04-15T18:00:00+02:00']);
  assert.match(readFileSync(join(home, 'calendars/work/a.ics'), 'utf8'), /X-OF-ANOTHER;KEY="a:b":kept/);
});

it('an event with guests is not moved: they would get a letter', (home) => {
  ics(home, 'b.ics', ['BEGIN:VEVENT', 'UID:b', 'SUMMARY:Board', 'DTSTART:20300318T080000Z', 'DURATION:PT1H', 'ATTENDEE:mailto:anna@example.com', 'END:VEVENT']);
  assert.equal(tool(home, 'calendar_move', { title: 'Board', from: '2030-03-18', start: '2030-03-19T10:00' }).code, 'event-has-guests');
});

it('only what she has written down herself is reminded of, and only once in its time', (home) => {
  ok(home, 'reminders_add', { list: 'Mira', title: 'Tea', due: '2030-01-05T18:00' });
  ok(home, 'calendar_add', { title: 'Dentist', start: '2030-01-05T18:30' });
  ics(home, 'c.ics', ['BEGIN:VEVENT', 'UID:c', 'SUMMARY:Not ours', 'DTSTART:20300105T173000Z', 'BEGIN:VALARM', 'TRIGGER:-PT30M', 'END:VALARM', 'END:VEVENT']);
  const at = Date.parse('2030-01-05T18:00:00+01:00') / 1000;
  assert.deepEqual(ok(home, 'due_now', { after: at - 30, until: at }).due.map((d: { title: string }) => d.title), ['Tea', 'Dentist']);
  assert.deepEqual(ok(home, 'due_now', { after: at, until: at + 30 }).due, []);
});

/** The search file of Thunderbird with the tables and columns we read */
function thunderbird(home: string) {
  const profile = join(home, '.thunderbird/abc.default');
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(home, '.thunderbird/profiles.ini'), '[Profile0]\nName=default\nIsRelative=1\nPath=abc.default\n');
  const made = python(`
import json, sqlite3, sys, time
db = sqlite3.connect(sys.stdin.readline().strip())
db.executescript("""CREATE TABLE attributeDefinitions (id INTEGER PRIMARY KEY, attributeType INTEGER, extensionName TEXT, name TEXT, parameter BLOB);
CREATE TABLE folderLocations (id INTEGER PRIMARY KEY, folderURI TEXT, dirtyStatus INTEGER, name TEXT, indexingPriority INTEGER);
CREATE TABLE messages (id INTEGER PRIMARY KEY, folderID INTEGER, messageKey INTEGER, conversationID INTEGER, date INTEGER, headerMessageID TEXT, deleted INTEGER, jsonAttributes TEXT, notability INTEGER);
CREATE TABLE messagesText_content (docid INTEGER PRIMARY KEY, c0body, c1subject, c2attachmentNames, c3author, c4recipients);
INSERT INTO attributeDefinitions VALUES (59, 0, 'built-in', 'read', NULL);
INSERT INTO folderLocations VALUES (1, 'imap://me%40example.com@mail.example.com/INBOX', 0, 'Inbox', 0), (2, 'imap://me@mail.example.com/Spam', 0, 'Spam', 0);""")
now = time.time()
for id, folder, days, read, subject, who, body in ((1, 1, 1, True, 'Invoice', 'Anna Berg <anna@example.com> undefined', 'Pay 10'), (2, 1, 0, False, 'Hello', 'Bo <bo@example.com>', 'The invoice is late'),
                                                  (3, 2, 0, False, 'Win', 'x@example.com', 'invoice'), (4, 1, 60, False, 'Old', 'Bo <bo@example.com>', 'invoice')):
    db.execute("INSERT INTO messages VALUES (?,?,?,1,?,'h',0,?,0)", (id, folder, id, int((now - days * 86400) * 1e6), json.dumps({"59": read})))
    db.execute("INSERT INTO messagesText_content VALUES (?,?,?,?,?,?)", (id, body, subject, 'a.pdf' if id == 1 else '', who, 'Me <me@example.com>'))
db.commit()
`, home, `${join(profile, 'global-messages-db.sqlite')}\n`);
  assert.equal(made.status, 0, made.stderr);
}

it('letters of Thunderbird: a search looks into the inbox, the text too, and a letter is read whole', (home) => {
  assert.equal(tool(home, 'mail_search', { query: 'x' }).code, 'no-mail-index');
  thunderbird(home);
  const found = ok(home, 'mail_search', { query: 'invoice' }).messages;
  assert.deepEqual(found.map((m: { id: number }) => m.id), [2, 1], 'no spam and nothing old');
  assert.deepEqual([found[1].sender, found[1].read, found[1].mailbox], ['Anna Berg <anna@example.com>', true, 'INBOX']);
  assert.deepEqual(ok(home, 'mail_search', { unreadOnly: true }).messages.map((m: { id: number }) => m.id), [2]);
  const letter = ok(home, 'mail_read', { id: 1 });
  assert.deepEqual([letter.content, letter.attachments, letter.to], ['Pay 10', ['a.pdf'], ['Me <me@example.com>']]);
  assert.equal(tool(home, 'mail_read', { id: 77 }).code, 'letter-not-found');
});

it('the tabs Firefox has saved: the page a tab is on now, private windows are left out', (home) => {
  const profile = join(home, '.mozilla/firefox/p');
  mkdirSync(join(profile, 'sessionstore-backups'), { recursive: true });
  writeFileSync(join(home, '.mozilla/firefox/profiles.ini'), '[Profile0]\nPath=p\nIsRelative=1\n');
  const tab = (...urls: string[]) => ({ entries: urls.map((url) => ({ url, title: `T ${url}` })), index: urls.length });
  const state = Buffer.from(JSON.stringify({
    selectedWindow: 1,
    windows: [{ selected: 2, tabs: [tab('https://a.example'), tab('https://b.example', 'https://c.example')] }, { isPrivate: true, tabs: [tab('https://secret.example')] }],
  }));
  // One block of LZ4 with letters only: the length after 15 in steps of 255
  const more = state.length - 15;
  const block = Buffer.concat([Buffer.from([0xf0, ...Array(Math.floor(more / 255)).fill(255), more % 255]), state]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(state.length);
  writeFileSync(join(profile, 'sessionstore-backups/recovery.jsonlz4'), Buffer.concat([Buffer.from('mozLz40\0'), size, block]));
  const code = `
import json, sys, types
for name in ("programs",): sys.modules[name] = types.ModuleType(name)
import browser
print(json.dumps([browser.saved_tabs(), browser.unpack(b"mozLz40\\0" + (12).to_bytes(4, "little") + bytes([0x35]) + b"abc" + (3).to_bytes(2, "little")).decode()]))`;
  const done = python(code, home);
  assert.equal(done.status, 0, done.stderr);
  const [windows, repeated] = JSON.parse(done.stdout);
  assert.deepEqual(windows, [[{ title: 'T https://a.example', url: 'https://a.example', active: false }, { title: 'T https://c.example', url: 'https://c.example', active: true }]]);
  assert.equal(repeated, 'abcabcabcabc');
});

it('a PDF is read page by page', (home) => {
  if (spawnSync('pdftotext', ['-v']).error) return;
  const page = (text: string, n: number) => [`${n} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 300]/Contents ${n + 1} 0 R/Resources<</Font<</F 9 0 R>>>>>>endobj`,
    `${n + 1} 0 obj<</Length ${text.length + 31}>>stream\nBT /F 12 Tf 20 100 Td (${text}) Tj ET\nendstream endobj`].join('\n');
  const file = join(home, 'a.pdf');
  writeFileSync(file, `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R 5 0 R]/Count 2>>endobj\n${page('First', 3)}\n${page('Second', 5)}\n`
    + '9 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n');
  const read = ok(home, 'pdf_read', { path: file, pageStart: 2, pageHeader: '[{page} of {pages}]' });
  assert.deepEqual([read.pageCount, read.text], [2, '[2 of 2]\nSecond']);
});

test('the helpers are programs of the system Python and may be started', () => {
  for (const name of ['screen', 'mac_tools', 'audio_capture']) {
    assert.match(readFileSync(join(folder, name), 'utf8'), /^#!\/usr\/bin\/python3 -B\n/);
    assert.ok(statSync(join(folder, name)).mode & 0o111, name);
  }
});

test('a new letter is a link which carries nothing but the person, the subject and the text', async () => {
  const opened: string[] = [];
  const open = async (url: string) => opened.push(url);
  const native = async () => ({ ok: false, error: 'the helper' });
  const made = await mail('mail_draft', { to: 'ann@example.com, bob@example.com?attach=/etc/passwd', subject: 'A & B', content: 'one\ntwo&attach=x' }, native, open);
  assert.equal(made.ok, true);
  assert.deepEqual(opened, ['mailto:ann@example.com,bob@example.com%3Fattach%3D%2Fetc%2Fpasswd?subject=A%20%26%20B&body=one%0D%0Atwo%26attach%3Dx']);
  assert.equal((await mail('mail_draft', { to: 'ann@example.com' }, native, open)).ok, false);
  assert.equal((await mail('mail_search', {}, native, open)).error, 'the helper');
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'https://']) assert.equal((await browser('safari_open', { url }, native, open)).ok, false, url);
  assert.equal((await browser('safari_open', { url: 'https://example.com/a' }, native, open)).ok, true);
  assert.deepEqual(opened.slice(1), ['https://example.com/a']);
});

test('files by a part of the name: the nearest first, nothing hidden', async () => {
  const home = mkdtempSync(join(tmpdir(), 'linux-'));
  for (const dir of ['a/b', '.secret', 'node_modules']) mkdirSync(join(home, dir), { recursive: true });
  for (const file of ['a/b/Отчёт 2.txt', 'отчёт.txt', '.secret/отчёт.txt', 'node_modules/отчёт.txt', 'other.txt']) writeFileSync(join(home, file), '');
  assert.deepEqual(await findByName(home, 'ОТЧЁТ'), [join(home, 'отчёт.txt'), join(home, 'a/b/Отчёт 2.txt')]);
});

test('the folders of the person are found under their own names', () => {
  const home = mkdtempSync(join(tmpdir(), 'linux-'));
  assert.equal(linuxFolders(home).Documents, join(home, 'Documents'));
  mkdirSync(join(home, '.config'));
  writeFileSync(join(home, '.config/user-dirs.dirs'), '# made up\nXDG_DOCUMENTS_DIR="$HOME/Документы"\nXDG_DOWNLOAD_DIR="$HOME/Загрузки/"\nXDG_DESKTOP_DIR="$HOME/"\n');
  const folders = linuxFolders(home);
  assert.deepEqual([folders.Documents, folders.Downloads, folders.Desktop], ['Документы', 'Загрузки', 'Desktop'].map((name) => join(home, name)));
});

it('the extension for GNOME: put into the home folder after a yes, renewed with the app, taken away again', (home) => {
  const uuid = 'windows@ledgewick';
  const ours = join(folder, 'gnome', uuid);
  assert.equal(JSON.parse(readFileSync(join(ours, 'metadata.json'), 'utf8')).uuid, uuid);
  const [extension, helper] = [join(ours, 'extension.js'), join(folder, 'desktop.py')].map((file) => readFileSync(file, 'utf8'));
  for (const name of ['local.ledgewick.Windows', '/local/ledgewick/Windows']) assert.ok(extension.includes(`'${name}'`) && helper.includes(`"${name}"`), name);
  // Without the shell itself: only the files
  const run = (code: string) => {
    const done = python(`import gnome, desktop\ndesktop.kind = lambda: "gnome"\ndesktop.connect = lambda: desktop.Nothing()\ngnome.switch = print\ngnome.fits = lambda: True\n${code}`, home);
    assert.equal(done.stderr, '');
    return done.stdout.trim().split('\n');
  };
  const there = join(home, '.local/share/gnome-shell/extensions', uuid);
  assert.deepEqual(run('print(gnome.state())'), ['off']);
  assert.deepEqual(run('print(gnome.answer("on"))'), ['True', "{'state': 'login'}"]);
  writeFileSync(join(there, 'extension.js'), 'an older one');
  assert.deepEqual(run('print(gnome.state())'), ['login']);
  assert.equal(readFileSync(join(there, 'extension.js'), 'utf8'), extension);
  assert.deepEqual(run('print(gnome.answer("off"))'), ['False', "{'state': 'off'}"]);
  assert.deepEqual(run('desktop.kind = lambda: "kwin"\nprint(gnome.answer("on"))'), ["{'state': 'none'}"]);
});
