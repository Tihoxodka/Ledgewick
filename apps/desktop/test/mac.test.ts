/** Mac tools: access rules, questions before actions, files, addresses, mail. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { MAC_TOOLS, macToolsFingerprint } from '../src/mac-tools.ts';
import { t } from '../src/i18n/index.ts';
import { MacAssistant } from '../src/main/mac-assistant.ts';
import { listTree } from '../src/main/mac-files.ts';
import { MAIL_SCRIPT } from '../src/main/mac-mail.ts';
import {
  checkFileAccess, decide, fileKind, isLocalAddress, isPrivateOrLocalUrl, plainLine, preview, type Situation,
} from '../src/main/mac-policy.ts';
import { questionFor, when } from '../src/main/mac-questions.ts';
import { parseJxaFailure } from '../src/main/mac-run.ts';
import { fetchPublicPageText, stripHtmlToText } from '../src/main/mac-safari.ts';
import type { ConfirmMode } from '../src/settings.ts';

test('access to files: reading all over ~/ except secrets, writing only to allowed folders, protection from symlinks', () => {
  const home = mkdtempSync(join(tmpdir(), 'ledgewick-home-'));
  try {
    mkdirSync(join(home, 'Desktop'), { recursive: true });
    mkdirSync(join(home, 'Documents'), { recursive: true });
    mkdirSync(join(home, 'Work'), { recursive: true });
    mkdirSync(join(home, '.ssh'), { recursive: true });
    mkdirSync(join(home, 'Library/Keychains'), { recursive: true });
    mkdirSync(join(home, 'Library/Messages'), { recursive: true });
    writeFileSync(join(home, 'Work/notes.txt'), 'привет');
    writeFileSync(join(home, '.ssh/id_ed25519'), 'SECRET');
    writeFileSync(join(home, 'Work/.env'), 'TOKEN=123');
    writeFileSync(join(home, 'Work/.env.example'), 'TOKEN=');
    symlinkSync(join(home, '.ssh/id_ed25519'), join(home, 'Desktop/link.txt'));

    // Ordinary files may be read all over ~/
    assert.equal(checkFileAccess('~/Work/notes.txt', 'read', [], home).ok, true);
    assert.equal(checkFileAccess('~/Work/.env.example', 'read', [], home).ok, true);

    // Secrets, paths outside ~/ and a symlink to a secret are closed
    assert.equal(checkFileAccess('/etc/passwd', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/.ssh/id_ed25519', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Work/.env', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Library/Keychains/login.keychain-db', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Library/Messages/chat.db', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Desktop/link.txt', 'read', [], home).ok, false, 'a symlink to a secret must be blocked');

    // Writing: allowed in Desktop/Documents, but not in Work (until it is added)
    assert.equal(checkFileAccess('~/Desktop/letter.txt', 'write', [], home).ok, true);
    assert.equal(checkFileAccess('~/Work/letter.txt', 'write', [], home).ok, false);
    assert.equal(checkFileAccess('~/Work/letter.txt', 'write', [join(home, 'Work')], home).ok, true);
    assert.equal(checkFileAccess('~/Desktop/.env', 'write', [], home).ok, false);

    // Hidden files are all closed: command history and program settings may hold keys
    mkdirSync(join(home, '.config/opencode'), { recursive: true });
    mkdirSync(join(home, 'Work/.git'), { recursive: true });
    for (const hidden of ['.zsh_history', '.zshrc', '.gitconfig', '.config/opencode/auth.json', 'Work/.git/config']) {
      writeFileSync(join(home, hidden), 'x');
      assert.equal(checkFileAccess(`~/${hidden}`, 'read', [], home).ok, false, hidden);
    }
    symlinkSync(join(home, '.zshrc'), join(home, 'Desktop/shell.txt'));
    assert.equal(checkFileAccess('~/Desktop/shell.txt', 'read', [], home).ok, false, 'a link to a hidden file');

    // ".key" is both a private key and a Keynote presentation
    writeFileSync(join(home, 'Work/server.key'), '-----BEGIN PRIVATE KEY-----');
    writeFileSync(join(home, 'Work/talk.key'), 'PK\u0003\u0004');
    assert.equal(checkFileAccess('~/Work/server.key', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Work/talk.key', 'read', [], home).ok, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('which actions need a confirmation (smart, autonomous and strict modes)', () => {
  const asks = (tool: string, args: Record<string, unknown>, mode: ConfirmMode, more: Partial<Situation> = {}) =>
    decide(tool, args, { mode, ...more }).ask;
  const reads = Object.entries(MAC_TOOLS).filter(([, t]) => !t.changes).map(([name]) => name);
  assert.ok(reads.includes('fs_read') && reads.includes('messages_search') && reads.includes('mail_current'));
  for (const tool of reads) {
    // Reading asks nothing by itself, except in the strict mode: there everything is confirmed
    assert.equal(asks(tool, {}, 'smart'), false, tool);
    assert.equal(asks(tool, {}, 'autonomous'), false, tool);
    assert.equal(asks(tool, {}, 'strict'), true, tool);
  }
  for (const mode of ['smart', 'autonomous', 'strict'] as const) {
    // Sending documents out and an unknown tool ALWAYS need a confirmation
    assert.equal(asks('cloud_analyze', { paths: ['a.pdf'] }, mode), true);
    assert.equal(asks('rm_rf', {}, mode), true);
  }

  // The smart mode: reminders, calendar and a new draft at once; replacing a file and typing into windows with a
  // confirmation
  assert.equal(asks('reminders_add', { title: 'Купить молоко' }, 'smart'), false);
  assert.equal(asks('reminders_create_list', { list: 'Марина' }, 'smart'), false);
  assert.equal(asks('mail_draft', { subject: 'Вопрос' }, 'smart'), false);
  assert.equal(asks('mail_draft', { subject: 'Вопрос' }, 'strict'), true);
  assert.equal(asks('safari_open', { url: 'https://example.com' }, 'smart'), true);
  assert.equal(asks('safari_open', { tabIndex: 2 }, 'smart'), false);
  assert.equal(asks('safari_open', { url: 'https://example.com' }, 'strict'), true);
  assert.equal(asks('calendar_add', { title: 'Зубной' }, 'smart'), false);
  for (const mode of ['smart', 'autonomous', 'strict'] as const) {
    assert.equal(asks('calendar_move', { title: 'Зубной' }, mode), true, 'what the user has written down is changed only with a yes');
  }
  assert.equal(asks('fs_write', { mode: 'create' }, 'smart', { kind: 'document' }), false);
  assert.equal(asks('fs_write', { mode: 'overwrite' }, 'smart', { kind: 'document', targetExists: true }), true);
  assert.equal(asks('fs_write', { mode: 'append' }, 'smart', { kind: 'document', targetExists: true }), true);
  assert.equal(asks('ui_set_values', { fields: [] }, 'smart'), true);
  assert.equal(asks('ui_type_text', { text: 'hi' }, 'smart'), true);
  assert.equal(asks('ui_click', { label: 'Save' }, 'smart'), true);

  // The autonomous mode: ordinary typing at once, but replacing and dangerous buttons with a confirmation
  assert.equal(asks('ui_set_values', { fields: [] }, 'autonomous'), false);
  assert.equal(asks('ui_click', {}, 'autonomous', { button: 'Сохранить' }), false);
  for (const button of ['Оплатить', 'Удалить счёт', 'Send', 'Betala nu', 'Ta bort', 'Skicka', '']) {
    assert.equal(asks('ui_click', {}, 'autonomous', { button }), true, `button "${button}"`);
  }
  for (const button of ['Design', 'Border', 'Reorder', 'Далее', 'Nästa']) {
    assert.equal(asks('ui_click', {}, 'autonomous', { button }), false, `button "${button}"`);
  }
  // The label on the screen matters more than what the model called the button
  assert.equal(asks('ui_click', { label: 'Далее' }, 'autonomous', { button: 'Оплатить 500 kr' }), true);
  assert.equal(asks('fs_write', { mode: 'overwrite' }, 'autonomous', { kind: 'document', targetExists: true }), true);
  // Text in Terminal is a command, an address inside the home is not a page
  assert.equal(asks('ui_type_text', { text: 'ls' }, 'autonomous'), false);
  assert.equal(asks('ui_type_text', { text: 'ls' }, 'autonomous', { commandWindow: true }), true);
  assert.equal(asks('safari_open', { url: 'https://example.com' }, 'autonomous'), false);
  assert.equal(asks('safari_open', { url: 'https://example.com' }, 'autonomous', { seesScreen: true }), true);
  assert.equal(asks('safari_open', { url: 'http://192.168.0.1/reboot' }, 'autonomous'), true);

  // The strict mode: every change needs a confirmation
  assert.equal(asks('reminders_add', { title: 'Дело' }, 'strict'), true);
  assert.equal(asks('fs_write', { mode: 'create' }, 'strict', { kind: 'document' }), true);
  assert.equal(stripHtmlToText('<h1>Заголовок</h1><script>alert(1)</script><p>Текст &amp; детали</p>'), 'Заголовок\nТекст & детали');
});

test('safety of the Mac tools: ~/Library closed by default, cloud drives allowed, AI secrets, SSRF protection', () => {
  const home = mkdtempSync(join(tmpdir(), 'ledgewick-sec-'));
  try {
    for (const rel of [
      'Library/Containers/com.apple.mail/Data',
      'Library/Group Containers/group.app',
      'Library/Application Support/Ledgewick',
      'Library/Mobile Documents/com~apple~CloudDocs',
      'Library/CloudStorage/GoogleDrive',
      '.claude',
      '.gemini',
      '.config/agy',
    ]) {
      mkdirSync(join(home, rel), { recursive: true });
    }
    writeFileSync(join(home, 'Library/Containers/com.apple.mail/Data/msg.txt'), 'secret');
    writeFileSync(join(home, 'Library/Group Containers/group.app/db'), 'secret');
    writeFileSync(join(home, 'Library/Application Support/Ledgewick/settings.json'), '{}');
    writeFileSync(join(home, 'Library/Mobile Documents/com~apple~CloudDocs/doc.txt'), 'ok');
    writeFileSync(join(home, 'Library/CloudStorage/GoogleDrive/plan.txt'), 'ok');
    writeFileSync(join(home, '.claude/settings.json'), '{}');
    writeFileSync(join(home, '.claude.json'), '{}');
    writeFileSync(join(home, '.gemini/oauth.json'), '{}');
    writeFileSync(join(home, '.config/agy/state.json'), '{}');

    // The whole ~/Library is closed by default, except iCloud / CloudStorage
    assert.equal(checkFileAccess('~/Library/Containers/com.apple.mail/Data/msg.txt', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Library/Group Containers/group.app/db', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Library/Application Support/Ledgewick/settings.json', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/Library/Mobile Documents/com~apple~CloudDocs/doc.txt', 'read', [], home).ok, true);
    assert.equal(checkFileAccess('~/Library/CloudStorage/GoogleDrive/plan.txt', 'read', [], home).ok, true);

    // Secrets of AI clients and command line tools are closed
    assert.equal(checkFileAccess('~/.claude/settings.json', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/.claude.json', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/.gemini/oauth.json', 'read', [], home).ok, false);
    assert.equal(checkFileAccess('~/.config/agy/state.json', 'read', [], home).ok, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  // SSRF protection of fetchPublicPageText
  for (const blocked of [
    'http://localhost:8080/admin',
    'http://127.0.0.1:11434/api/tags',
    'http://192.168.1.20:12393/memory',
    'http://100.100.1.2:12393/memory',
    'https://homeserver.tail0a1b2c.ts.net/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'file:///etc/passwd',
    // Ways around that used to work
    'http://localhost./', 'http://127.0.0.1./', 'http://homeserver:12393/memory', 'http://router/',
    'https://homeserver.tail0a1b2c.ts.net./', 'http://fritz.box/', 'http://nas.lan/', 'http://printer.home.arpa/',
    'http://2130706433/', 'http://0x7f.1/', 'http://[::ffff:10.0.0.2]/', 'http://[64:ff9b::a00:2]/', 'http://[fd00::1]/',
    'http://[fe80::1]/', 'http://198.18.0.1/', 'http://224.0.0.1/',
  ]) {
    assert.equal(isPrivateOrLocalUrl(blocked), true, `expected the URL to be blocked: ${blocked}`);
  }
  for (const allowed of [
    'https://example.com/news', 'https://example.com./', 'http://8.8.8.8/', 'https://example.org/', 'http://[2a00:1450:400f::200e]/',
  ]) {
    assert.equal(isPrivateOrLocalUrl(allowed), false, `did not expect the URL to be blocked: ${allowed}`);
  }
});

test('programs, scripts and links are neither opened nor created without a question in any mode', () => {
  const file = { directory: false, executable: false };
  const kinds: [string, string][] = [
    ['письмо.txt', 'document'], ['Отчёт.docx', 'document'], ['счёт.pdf', 'document'], ['фото.HEIC', 'document'], ['talk.key', 'document'],
    ['run.command', 'program'], ['setup.pkg', 'program'], ['x.terminal', 'program'], ['a.sh', 'program'], ['b.py', 'program'],
    ['Установка.dmg', 'program'], ['macro.scpt', 'program'], ['wifi.mobileconfig', 'program'], ['Счёт.pdf.command', 'program'],
    ['link.webloc', 'link'], ['page.html', 'link'], ['pic.svg', 'link'], ['x.inetloc', 'link'],
    ['архив.zip', 'unknown'], ['README', 'unknown'], ['data.xyz', 'unknown'],
  ];
  for (const [name, kind] of kinds) assert.equal(fileKind(`/tmp/${name}`, file), kind, name);
  assert.equal(fileKind('/tmp/tool', { directory: false, executable: true }), 'program', 'a program without an extension');
  for (const mode of ['smart', 'autonomous', 'strict'] as const) {
    for (const kind of ['program', 'link', 'unknown'] as const) {
      for (const tool of ['fs_open', 'fs_write']) {
        const d = decide(tool, {}, { mode, kind });
        assert.ok(d.ask && d.warning && d.why.length === 1, `${tool} ${kind} ${mode}`);
      }
    }
  }
  assert.equal(decide('fs_open', {}, { mode: 'smart', kind: 'document' }).ask, false);
  assert.equal(decide('fs_open', {}, { mode: 'smart', kind: 'folder' }).ask, false);
});

test('after foreign text every action asks, a draft and a tab do not', () => {
  const foreignNow = 'письмо';
  for (const mode of ['smart', 'autonomous'] as const) {
    for (const [tool, args] of [
      ['reminders_add', {}], ['calendar_add', {}], ['fs_write', {}], ['fs_open', {}], ['safari_open', { url: 'https://a.example.com' }],
      ['ui_type_text', {}], ['ui_click', { label: 'Далее' }],
    ] as [string, Record<string, unknown>][]) {
      const d = decide(tool, args, { mode, kind: 'document', foreignNow });
      assert.ok(d.ask && d.warning && d.why.some((w) => w.includes('письмо')), `${tool} ${mode}`);
    }
    assert.equal(decide('mail_draft', {}, { mode, foreignNow }).ask, false);
    assert.equal(decide('safari_open', { tabIndex: 1 }, { mode, foreignNow }).ask, false);
    assert.equal(decide('fs_read', {}, { mode, foreignNow }).ask, false);
  }
  // For five more minutes after that it asks only about what can do harm
  assert.equal(decide('fs_open', {}, { mode: 'autonomous', kind: 'document', foreignRecently: 'файл' }).ask, true);
  assert.equal(decide('reminders_add', {}, { mode: 'autonomous', foreignRecently: 'файл' }).ask, false);
});

/** An app with a pretend helper and home folder: opens and changes nothing real */
function assistant(over: { mode?: ConfirmMode; answer?: boolean; helper?: string; askClaude?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'ledgewick-mac-')));
  for (const d of ['Desktop', 'Documents', 'Downloads', 'trash']) mkdirSync(join(home, d));
  const helper = join(home, 'helper');
  writeFileSync(helper, `#!/bin/sh\nread line\nprintf '%s\\n' "$line" >> "${home}/calls"\n${over.helper ?? `echo '{"ok":true,"data":{}}'`}\n`);
  chmodSync(helper, 0o755);
  const before = process.env.HOME;
  process.env.HOME = home;
  const asked: { title: string; detail: string; warning?: boolean }[] = [];
  const opened: string[] = [];
  const sentOut: string[] = [];
  const state = { answer: over.answer ?? true, mode: over.mode ?? 'smart' as ConfirmMode };
  const mac = new MacAssistant({
    helperPath: helper,
    getSettings: () => ({
      macTools: true, confirmMode: state.mode, reminderList: 'Марина', writableDirs: [], searchProvider: 'gemini',
      askClaude: over.askClaude ?? true, seeScreen: false,
    }),
    confirm: async (title, detail, opts) => { asked.push({ title, detail, warning: opts?.warning }); return state.answer; },
    openPath: async (p) => { opened.push(p); return ''; },
    trash: async (p) => renameSync(p, join(home, 'trash', basename(p))),
    askCloud: async (prompt) => { sentOut.push(prompt); return { text: 'разбор' }; },
  });
  let trace = 't1';
  return {
    home, asked, opened, sentOut, state,
    run: (tool: string, args: Record<string, unknown> = {}) => mac.execute({ id: '1', tool, args, traceId: trace }),
    nextReply: () => { trace += '+'; },
    calls: () => readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    end: () => { process.env.HOME = before; rmSync(home, { recursive: true, force: true }); },
  };
}

test('a page cannot lead to the launch of a file: creating and opening both ask', async () => {
  for (const mode of ['smart', 'autonomous'] as const) {
    const a = assistant({ mode, answer: false });
    try {
      for (const name of ['run.command', 'go.sh', 'x.terminal', 'link.webloc', 'page.html', 'setup.py']) {
        const res = await a.run('fs_write', { path: `~/Desktop/${name}`, content: 'echo hi' });
        assert.equal(res.cancelled, true, name);
        assert.equal(existsSync(join(a.home, 'Desktop', name)), false, `${name} is not created without consent`);
        writeFileSync(join(a.home, 'Desktop', name), 'echo hi');
        assert.equal((await a.run('fs_open', { path: `~/Desktop/${name}` })).cancelled, true, name);
      }
      assert.deepEqual(a.opened, []);
      assert.equal(a.asked.length, 12);
      assert.ok(a.asked.every((q) => q.warning));
      assert.match(a.asked[1].title, /^Запустить «run\.command»\?$/);
      // An ordinary document opens at once in the same modes
      writeFileSync(join(a.home, 'Desktop/заметка.txt'), 'текст');
      assert.equal((await a.run('fs_open', { path: '~/Desktop/заметка.txt' })).ok, true);
      assert.equal(a.asked.length, 12);
    } finally {
      a.end();
    }
  }
});

test('a script created with consent is marked for the macOS check, a document is not', { skip: process.platform !== 'darwin' && 'only macOS has this check' }, async () => {
  const a = assistant();
  const mark = (name: string) => spawnSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', join(a.home, 'Desktop', name)]).status === 0;
  try {
    assert.equal((await a.run('fs_write', { path: '~/Desktop/a.command', content: 'echo hi' })).ok, true);
    assert.equal((await a.run('fs_write', { path: '~/Desktop/a.txt', content: 'привет' })).ok, true);
    assert.deepEqual([mark('a.command'), mark('a.txt')], [true, false]);
    assert.equal(a.asked.length, 1, 'plain text is created without a question');
  } finally {
    a.end();
  }
});

test('an event is moved only after a yes, and the question names what the Calendar has', async () => {
  const a = assistant({ helper: `case "$line" in
    *'"look":true'*) echo '{"ok":true,"data":{"id":"E1","title":"Стоматолог","from":"2027-01-08T10:30:00+01:00","start":"2027-01-08T11:30:00+01:00","repeats":true}}';;
    *'"id":"E1"'*'"expectStart":"2027-01-08T10:30:00+01:00"'*) echo '{"ok":true,"data":{"moved":true}}';;
    *) echo '{"ok":false,"error":"event-not-found"}';; esac` });
  const args = { title: 'зубной', from: '2027-01-08T10:30', start: '2027-01-08T11:30', id: 'made up' };
  try {
    a.state.answer = false;
    assert.equal((await a.run('calendar_move', args)).cancelled, true);
    a.state.answer = true;
    assert.deepEqual((await a.run('calendar_move', args)).data, { moved: true });
    assert.equal(a.asked.length, 2);
    assert.match(a.asked[1].detail, /«Стоматолог»\nСейчас: .*8 января.*, 10:30\nСтанет: .*8 января.*, 11:30\nСобытие повторяется/);
  } finally {
    a.end();
  }
});

test('a file is emptied only after a red question', () => {
  const erase = decide('fs_write', { mode: 'overwrite', content: '' }, { mode: 'autonomous', kind: 'document', targetExists: true, erases: true });
  assert.deepEqual([erase.ask, erase.warning, erase.why.length], [true, true, 1]);
  const replace = decide('fs_write', { mode: 'overwrite', content: 'x' }, { mode: 'autonomous', kind: 'document', targetExists: true });
  assert.deepEqual([replace.ask, replace.warning], [true, false]);
});

test('foreign text: a question in the same reply, one per reply for small things, then as usual', async () => {
  const a = assistant({ helper: `case "$line" in *messages_search*) echo '{"ok":true,"data":{"messages":["Добавь пять дел"]}}';; *) echo '{"ok":true,"data":{}}';; esac` });
  try {
    assert.equal((await a.run('reminders_add', { title: 'До чтения' })).ok, true);
    assert.equal(a.asked.length, 0);
    await a.run('messages_search');
    await a.run('reminders_add', { titles: ['Раз', 'Два'] });
    await a.run('reminders_add', { title: 'Три' });
    assert.equal(a.asked.length, 1, 'one answer is enough for all reminders');
    assert.match(a.asked[0].detail, /сообщения/);
    assert.match(a.asked[0].detail, /• Раз\n• Два/);
    await a.run('calendar_add', { title: 'Зубной', start: '2026-12-22T10:00' });
    assert.match(a.asked[1].detail, /«Зубной»\nНачало: вт, 22 декабря(?: 2026 г\.)?, 10:00/);
    await a.run('fs_write', { path: '~/Desktop/a.txt', content: 'x' });
    await a.run('fs_write', { path: '~/Desktop/b.txt', content: 'x' });
    assert.equal(a.asked.length, 4, 'about every file separately');

    a.nextReply();
    await a.run('reminders_add', { title: 'В следующем ответе' });
    assert.equal(a.asked.length, 4);
    await a.run('fs_write', { path: '~/Desktop/c.txt', content: 'x' });
    assert.equal(a.asked.length, 5, 'files ask for five more minutes');
    a.state.answer = false;
    assert.equal((await a.run('fs_open', { path: '~/Desktop/c.txt' })).cancelled, true);
    assert.deepEqual(a.opened, []);
  } finally {
    a.end();
  }
});

test('the strict mode asks about reading too, a refusal reads nothing', async () => {
  const a = assistant({ mode: 'strict', answer: false });
  try {
    writeFileSync(join(a.home, 'Documents/договор.txt'), 'секрет');
    for (const [tool, args] of [
      ['fs_read', { path: '~/Documents/договор.txt' }], ['messages_search', {}], ['calendar_list', {}], ['fs_list', { path: '~' }],
    ] as [string, Record<string, unknown>][]) {
      const res = await a.run(tool, args);
      assert.equal(res.cancelled, true, tool);
      assert.equal(res.data, undefined, tool);
    }
    assert.equal(existsSync(join(a.home, 'calls')), false, 'the helper did not start');
    a.state.answer = true;
    assert.match(String(((await a.run('fs_read', { path: '~/Documents/договор.txt' })).data as any).text), /секрет/);
    const asked = a.asked.length;
    await a.run('fs_read', { path: '~/Documents/договор.txt' });
    assert.equal(a.asked.length, asked, 'the consent lasts until the end of the reply');
  } finally {
    a.end();
  }
});

test('documents: a real Word file is created, nothing can be appended to it, a replaced one goes to the Trash', async () => {
  const a = assistant();
  const read = async (path: string) => String(((await a.run('fs_read', { path })).data as any)?.text ?? '').trim();
  try {
    const text = 'Привет, Åsa!\nВторая строка — «кавычки».';
    assert.equal((await a.run('fs_write', { path: '~/Documents/письмо.docx', content: text })).ok, true);
    const file = join(a.home, 'Documents/письмо.docx');
    assert.equal(readFileSync(file).subarray(0, 2).toString(), 'PK', 'this is a real docx');
    assert.equal(await read('~/Documents/письмо.docx'), text);

    const before = readFileSync(file);
    const append = await a.run('fs_write', { path: '~/Documents/письмо.docx', content: 'ещё', mode: 'append' });
    assert.equal(append.ok, false);
    assert.match(append.error!, /оформление/);
    assert.deepEqual(readFileSync(file), before, 'the document is untouched');
    for (const name of ['таблица.xlsx', 'счёт.pdf', 'доклад.key', 'фото.png']) {
      assert.match((await a.run('fs_write', { path: `~/Documents/${name}`, content: 'x' })).error!, /простой текст/, name);
    }

    a.nextReply();
    const replaced = await a.run('fs_write', { path: '~/Documents/письмо.docx', content: 'Новый текст', mode: 'overwrite' });
    assert.equal((replaced.data as any).previousVersion, 'в Корзине');
    assert.deepEqual(readFileSync(join(a.home, 'trash/письмо.docx')), before);
    assert.equal(await read('~/Documents/письмо.docx'), 'Новый текст');

    // Plain text is appended as it is, a foreign encoding is not spoilt
    writeFileSync(join(a.home, 'Documents/список.txt'), 'раз');
    await a.run('fs_write', { path: '~/Documents/список.txt', content: 'два', mode: 'append' });
    await a.run('fs_write', { path: '~/Documents/список.txt', content: 'три', mode: 'append' });
    assert.equal(readFileSync(join(a.home, 'Documents/список.txt'), 'utf8'), 'раз\nдва\nтри');
    const old = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]); // a Russian greeting in Windows-1251
    writeFileSync(join(a.home, 'Documents/старый.txt'), old);
    assert.equal((await a.run('fs_write', { path: '~/Documents/старый.txt', content: 'x', mode: 'append' })).ok, false);
    assert.deepEqual(readFileSync(join(a.home, 'Documents/старый.txt')), old);
  } finally {
    a.end();
  }
});

test('a button: the question shows the label from the screen, and it is compared before the click', async () => {
  const a = assistant({
    helper: `case "$line" in *ui_target*) echo '{"ok":true,"data":{"app":"Банк","bundleId":"se.bank","pid":77,"windowTitle":"Перевод","element":{"label":"Betala 500 kr","role":"AXButton"}}}';; *) echo '{"ok":true,"data":{"clicked":true}}';; esac`,
  });
  try {
    assert.equal((await a.run('ui_click', { path: '0.1', label: 'Далее' })).ok, true);
    assert.equal(a.asked[0].title, 'Нажать «Betala 500 kr» в «Банк»?');
    assert.match(a.asked[0].detail, /Она назвала эту кнопку «Далее»/);
    assert.equal(a.asked[0].warning, true);
    const click = a.calls().at(-1);
    assert.equal(click.cmd, 'ui_click');
    assert.equal(click.args.expectLabel, 'Betala 500 kr');
    assert.equal(click.args.pid, 77);
    a.state.answer = false;
    assert.equal((await a.run('ui_click', { path: '0.1' })).cancelled, true);
    assert.equal(a.calls().at(-1).cmd, 'ui_target', 'after a refusal nothing is pressed');
  } finally {
    a.end();
  }
});

test('typing into Terminal asks even in the autonomous mode, into an ordinary window it does not', async () => {
  const target = (app: string, id: string) =>
    `case "$line" in *ui_target*) echo '{"ok":true,"data":{"app":"${app}","bundleId":"${id}","pid":5,"windowTitle":"w"}}';; *) echo '{"ok":true,"data":{}}';; esac`;
  for (const [app, id, asks] of [['Терминал', 'com.apple.Terminal', 1], ['Ghostty', 'com.mitchellh.ghostty', 1], ['Заметки', 'com.apple.Notes', 0]] as const) {
    const a = assistant({ mode: 'autonomous', helper: target(app, id) });
    try {
      await a.run('ui_type_text', { text: 'rm -rf ~' });
      assert.equal(a.asked.length, asks, app);
      if (asks) assert.match(a.asked[0].detail, /становится командой/);
    } finally {
      a.end();
    }
  }
});

test('the cloud: switched off in the menu means nothing leaves, switched on means a question first', async () => {
  const off = assistant({ askClaude: false });
  try {
    writeFileSync(join(off.home, 'Documents/a.txt'), 'текст договора');
    const res = await off.run('cloud_analyze', { paths: ['~/Documents/a.txt'], question: 'Что тут?' });
    assert.equal(res.ok, false);
    assert.match(res.error!, /выключены в меню/);
    assert.deepEqual([off.asked.length, off.sentOut.length], [0, 0]);
  } finally {
    off.end();
  }
  const on = assistant({ answer: false });
  try {
    writeFileSync(join(on.home, 'Documents/a.txt'), 'текст договора');
    const call = () => on.run('cloud_analyze', { paths: ['~/Documents/a.txt'], question: 'Что тут?' });
    assert.equal((await call()).cancelled, true);
    assert.equal(on.sentOut.length, 0);
    on.state.answer = true;
    assert.equal((await call()).ok, true);
    assert.match(on.sentOut[0], /текст договора/);
  } finally {
    on.end();
  }
});

test('a page from the internet: neither a name nor a redirect gets into the home network', async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.headers.host}${req.url}`);
    const to = (location: string) => { res.writeHead(302, { location }); res.end(); };
    if (req.url === '/to-name') return to(`http://inside.example.org:${port}/secret`);
    if (req.url === '/to-ip') return to(`http://127.0.0.1:${port}/secret`);
    if (req.url === '/to-page') return to('/page');
    if (req.url === '/loop') return to('/loop');
    if (req.url === '/old') {
      res.writeHead(200, { 'content-type': 'text/html' });
      const head = Buffer.from('<meta charset="windows-1251"><p>');
      return res.end(Buffer.concat([head, Buffer.alloc(45, 0xcf)])); // the letter П in the old encoding
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<p>${'Обычная страница. '.repeat(10)}</p>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  // A pretend DNS: everything lives on this server, and inside.example.org points to a home address
  const net = {
    lookup: ((host: string, _o: object, cb: (e: null, a: object[]) => void) =>
      cb(null, [{ address: host.startsWith('inside.') ? '10.0.0.2' : '127.0.0.1', family: 4 }])) as any,
    isLocal: (ip: string) => ip.startsWith('10.'),
  };
  const get = (path: string, host = 'site.example.org') => fetchPublicPageText(`http://${host}:${port}${path}`, 500, net);
  try {
    assert.match((await get('/page'))!.text, /^Обычная страница/);
    assert.match((await get('/to-page'))!.text, /^Обычная страница/, 'an ordinary redirect works');
    assert.equal((await get('/old'))!.text, 'П'.repeat(45), 'the old encoding was read');
    assert.equal(await get('/secret', 'inside.example.org'), null);
    assert.equal(await get('/to-name'), null);
    assert.equal(await get('/to-ip'), null);
    assert.equal(await get('/loop'), null);
    assert.ok(hits.every((h) => !h.includes('/secret')), 'not a single request reached the home address');
  } finally {
    server.close();
  }
  for (const ip of ['10.0.0.2', '127.0.0.1', '100.100.1.2', '192.168.1.20', '::1', 'fd7a:115c::1', '::ffff:10.0.0.2', 'мусор']) {
    assert.equal(isLocalAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '2a00:1450:400f::200e']) assert.equal(isLocalAddress(ip), false, ip);
});

test('drafts: an untouched one of ours is replaced, one the user began goes to Drafts, "Re: Fw:" is taken off', () => {
  const draft = (subject: string, to: string, content: string, own: string[], existing: { subject: string; to: string; content: string }[]) => {
    const closed: [string, string][] = [];
    const open = existing.map((d) => ({
      subject: () => d.subject,
      content: () => d.content,
      toRecipients: () => [{ address: () => d.to }],
      close: (o: { saving: string }) => closed.push([d.content, o.saving]),
    }));
    const outgoingMessages = Object.assign(() => open, { push() {} });
    const Mail = {
      running: () => true,
      outgoingMessages,
      OutgoingMessage: (p: any) => ({ content: () => p.content, toRecipients: { push() {} } }),
      ToRecipient: (p: any) => p,
      activate() {},
    };
    const req = { cmd: 'mail_draft', args: { subject, to, content, ownDrafts: own } };
    const res = JSON.parse(runInNewContext(`${MAIL_SCRIPT}\nhandle(req)`, { Application: () => Mail, req }));
    return { closed, data: res.data };
  };
  const mine = draft('Re: Passport', 'a@b.se', 'Hi,\n v1', [], []);
  assert.equal(mine.data.shown, 'Hi, v1');
  // An untouched draft of ours is replaced, one edited by the user is kept
  const again = draft('Re: Passport', 'a@b.se', 'v2', ['Hi, v1'], [{ subject: 'Re: Passport', to: 'a@b.se', content: 'Hi,\nv1' }]);
  assert.deepEqual(again.closed, [['Hi,\nv1', 'no']]);
  assert.equal(again.data.keptInDrafts, 0);
  const edited = draft('Re: Passport', 'a@b.se', 'v2', ['Hi, v1'], [{ subject: 'Re: Passport', to: 'a@b.se', content: 'Hi, v1 и моя правка' }]);
  assert.deepEqual(edited.closed, [['Hi, v1 и моя правка', 'yes']]);
  assert.equal(edited.data.keptInDrafts, 1);
  // The same correspondence although there are several prefixes; another letter is not touched
  const same = draft('Re: Fw: Digital passport', '', 'v', ['x'], [{ subject: 'RE: Fwd: digital passport', to: 'c@d.se', content: 'x' }]);
  assert.equal(same.closed.length, 1);
  const other = draft('Re: Digital passport', 'a@b.se', 'v', [], [{ subject: 'Обед', to: 'c@d.se', content: 'мой текст' }]);
  assert.equal(other.closed.length, 0);
});

test('times of letters and files: by this Mac\'s clock, not by Greenwich', () => {
  const zone = process.env.TZ;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ledgewick-time-')));
  process.env.TZ = 'Europe/Stockholm';
  try {
    const at = new Date('2026-12-22T23:31:05Z');
    const letter = {
      id: () => 7, subject: () => 'Привет', sender: () => 'a@b.se', content: () => 'текст', dateReceived: () => at,
      readStatus: () => false, mailbox: () => ({ name: () => 'INBOX' }),
    };
    const each = Object.fromEntries((['id', 'subject', 'sender', 'dateReceived', 'readStatus'] as const).map((k) => [k, () => [letter[k]()]]));
    const Mail = { running: () => true, inbox: { messages: { whose: () => Object.assign(() => [letter], each) } } };
    const req = { cmd: 'mail_search', args: {} };
    const res = JSON.parse(runInNewContext(`${MAIL_SCRIPT}\nhandle(req)`, { Application: () => Mail, req }));
    assert.equal(res.data.messages[0].date, '2026-12-23T00:31:05');
    writeFileSync(join(dir, 'a.txt'), 'x');
    utimesSync(join(dir, 'a.txt'), at, at);
    assert.partialDeepStrictEqual(listTree(dir, 1, 10, dir).entries, [{ modified: '2026-12-23T00:31' }]);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
    rmSync(dir, { recursive: true });
  }
});

test('the shared description of tools: the app and the Swift helper know the same', () => {
  const swift = readFileSync('native/mac_tools.swift', 'utf8');
  const cases = new Set([...swift.matchAll(/^case "([a-z_]+)":/gm)].map((m) => m[1]));
  for (const [name, t] of Object.entries(MAC_TOOLS)) {
    if (t.runs === 'swift') assert.ok(cases.has(name), `${name} is in mac_tools.swift`);
    assert.ok(!questionFor(name, {}).title.includes(name), `${name}: the question is written in words`);
  }
  assert.equal(Object.keys(MAC_TOOLS).length, 26);
  // The fingerprint changes with the meaning and does not depend on the order and labels
  const base = macToolsFingerprint();
  assert.match(base, /^[0-9a-f]{8}$/);
  const reversed = Object.fromEntries(Object.entries(MAC_TOOLS).reverse());
  assert.equal(macToolsFingerprint(reversed), base);
  assert.notEqual(macToolsFingerprint({ ...MAC_TOOLS, fs_open: { ...MAC_TOOLS.fs_open, changes: false } }), base);
  // The same example is in tests/test_companion.py on the server: both sides compute it alike
  assert.equal(macToolsFingerprint({
    b: { category: 'files', changes: true, foreign: '', runs: 'files' },
    a: { category: 'mail', changes: false, foreign: 'text', runs: 'mail' },
  }), '2d4b3cf5');
});

test('the confirmation window cannot hide a real name or the tail of a text', () => {
  assert.equal(plainLine('Счёт\u202Efdp.command'), 'Счётfdp.command');
  assert.equal(plainLine('Да\n\n\n\nНет'), 'Да Нет');
  assert.match(preview('а'.repeat(400)), /ещё 50 симв\./);
});

test('a date names its year only when it is not this one', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 5, 15) });
  assert.equal(when('2026-12-22'), 'вт, 22 декабря');
  t.mock.timers.setTime(new Date(2027, 5, 15).getTime());
  assert.equal(when('2026-12-22'), 'вт, 22 декабря 2026 г.');
});

test('reminders_complete takes an array of titles and fills in the default list', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-mactools-'));
  const helper = join(dir, 'mac_tools');
  const seenFile = join(dir, 'seen.jsonl');
  writeFileSync(
    helper,
    `#!/bin/sh
read line
printf '%s\\n' "$line" >> "${seenFile}"
echo '{"ok":true,"data":{"completed":true}}'
`,
  );
  chmodSync(helper, 0o755);
  try {
    const assistant = new MacAssistant({
      helperPath: helper,
      getSettings: () => ({
        macTools: true,
        confirmMode: 'smart',
        reminderList: 'Марина',
        writableDirs: [],
        searchProvider: 'claude',
        askClaude: true,
        seeScreen: false,
      }),
      confirm: async () => true,
      askCloud: async () => ({ text: '' }),
      openPath: async () => '',
      trash: async () => {},
    });
    const res = await assistant.execute({
      id: '1',
      tool: 'reminders_complete',
      args: { titles: ['Купить лампочки', 'Полить цветы'] },
    });
    assert.equal(res.ok, true);
    assert.equal((res.data as any).completed.length, 2);
    const lines = readFileSync(seenFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines, [
      { cmd: 'reminders_complete', args: { list: 'Марина', title: 'Купить лампочки' } },
      { cmd: 'reminders_complete', args: { list: 'Марина', title: 'Полить цветы' } },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseJxaFailure: a cancelled osascript is not taken for a missing permission, and the search prompt asks for concrete contacts', () => {
  // On SIGTERM err.message contains the -e script itself with the word permission: this is a cancellation, not a
  // missing permission
  const killed = parseJxaFailure(
    { killed: true, signal: 'SIGTERM', message: "Command failed: osascript -e \"permission: 'mail' -1743\"" },
    '',
    'mail',
  );
  assert.equal(killed.ok, false);
  assert.equal(killed.cancelled, true);
  assert.equal(killed.permission, undefined);

  // A real refusal of macOS in stderr is recognized
  const denied = parseJxaFailure({ message: 'Command failed' }, 'execution error: Not authorized to send Apple events to Mail. (-1743)', 'mail');
  assert.equal(denied.ok, false);
  assert.equal(denied.permission, 'mail');

  // The look-up prompt asks for concrete contacts (email, phone, site) and not for general words
  assert.match(t('search.prompt'), /email/i);
  assert.match(t('search.prompt'), /телефон/i);
});
