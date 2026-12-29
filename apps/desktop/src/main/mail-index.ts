/**
 * Letters from the files of Mail, read-only. Mail itself reads its whole list of letters again for every property of a letter it is asked
 * for through Apple Events, and its window stands still meanwhile. So what can be read without Mail is read without it.
 */
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import type { MacToolResult } from '../settings.ts';
import { type LetterFile, readLetterFile } from './mail-file.ts';

export type Native = (cmd: string, args: Record<string, unknown>) => Promise<MacToolResult>;

/** What the Swift helper gives for a letter */
interface Row {
  id: number; date: number; read: boolean; subject: string; name: string; address: string;
  /** The address of the mailbox: imap://<account>/INBOX */
  mailbox: string;
  summary: string;
}
/** closed: no access to the disk; unknown: another format; busy: try later; off: Mail is not running */
interface Answer { state: 'ok' | 'closed' | 'unknown' | 'busy' | 'off'; folder: string; letters: Row[] }

type Args = Record<string, unknown>;

/** An Exchange server names the inbox in its own language */
export const INBOXES = [
  'inbox', 'входящие', 'вхідні', 'inkorgen', 'inkorg', 'posteingang', 'boîte de réception', 'bandeja de entrada', 'posta in arrivo', 'caixa de entrada',
  'postvak in', 'innboks', 'indbakke', 'saapuneet', 'skrzynka odbiorcza',
];

/** A letter appears in the list before its text is loaded */
const LOADING_MS = 5 * 60_000;
const DAY = 86_400;

const between = (value: unknown, usual: number, least: number, most: number) => Math.max(least, Math.min(Number(value || usual), most));
/** By this Mac's clock: from Greenwich time the model named the wrong hour */
const iso = (seconds: number) => new Date(seconds * 1000).toLocaleString('sv-SE').replace(' ', 'T');
const sender = (r: Row) => (r.name && r.address ? `${r.name} <${r.address}>` : r.name || r.address);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

function mailboxPath(url: string): string[] {
  try {
    return url.replace(/^[a-z-]+:\/\//i, '').split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return [];
  }
}

/** V10/<account>/<mailbox>.mbox/<id>/Data/3/2/1/Messages/123456.emlx: the thousands of the number backwards are the folders */
async function letterFile(folder: string, row: Row): Promise<LetterFile | undefined> {
  const [account, ...boxes] = mailboxPath(row.mailbox);
  if (!account || !boxes.length || [account, ...boxes].some((p) => p === '..' || p.includes('/'))) return undefined;
  const box = join(folder, account, ...boxes.map((b) => `${b}.mbox`));
  const thousands = Math.floor(row.id / 1000);
  const digits = thousands ? [...String(thousands)].reverse() : [];
  for (const store of await readdir(box).catch(() => [] as string[])) {
    for (const name of [`${row.id}.emlx`, `${row.id}.partial.emlx`]) {
      try {
        return readLetterFile(await readFile(join(box, store, 'Data', ...digits, 'Messages', name)));
      } catch { /* not in this one */ }
    }
  }
  return undefined;
}

/** Undefined: the files cannot tell, ask Mail. "root" is for the tests: a made-up folder of Mail */
export async function mailFromFiles(native: Native, cmd: string, args: Args, root = join(homedir(), 'Library/Mail')): Promise<MacToolResult | undefined> {
  const ask = async (more: Args): Promise<Answer | MacToolResult | undefined> => {
    const res = await native('mail_index', { root, inboxes: INBOXES, ...more });
    if (!res.ok) return res.cancelled ? res : undefined;
    const answer = res.data as Answer;
    if (answer.state === 'busy') return { ok: false, cancelled: true, error: t('error.cancelled') };
    return answer.state === 'closed' || answer.state === 'unknown' ? undefined : answer;
  };
  const off: MacToolResult = { ok: false, error: t('error.mail-not-running') };

  if (cmd === 'mail_new') {
    const days = between(args.days, 3, 1, 30);
    const got = await ask({ since: Math.floor(Date.now() / 1000) - days * DAY });
    if (!got || 'ok' in got) return got;
    if (got.state === 'off') return { ok: true, data: { running: false, messages: [] } };
    const after = args.afterInFiles === undefined ? undefined : Number(args.afterInFiles);
    let last = got.letters.reduce((a, r) => Math.max(a, r.id), after ?? 0);
    const fresh = after === undefined ? [] : got.letters.filter((r) => r.id > after && !r.read).sort((a, b) => a.id - b.id);
    const most = between(args.limit, 20, 1, 50);
    const messages = [];
    for (const row of fresh.slice(-most)) {
      const file = await letterFile(got.folder, row);
      if (!file && Date.now() - row.date * 1000 < LOADING_MS) {
        last = row.id - 1; // the rest next time
        break;
      }
      if (file?.junk) continue;
      messages.push({
        id: row.id, from: sender(row), subject: row.subject, at: iso(row.date), text: (file?.text || row.summary).slice(0, 4000),
        bulk: /^(?:list-unsubscribe|list-id):|^precedence:\s*(?:bulk|list|junk)/im.test(file?.headers ?? ''),
      });
    }
    return { ok: true, data: { running: true, files: true, last, messages, more: Math.max(0, fresh.length - most) } };
  }

  if (cmd === 'mail_search') {
    const days = between(args.days, 30, 1, 365);
    const limit = between(args.limit, 12, 1, 30);
    const got = await ask({ since: Math.floor(Date.now() / 1000) - days * DAY, unreadOnly: Boolean(args.unreadOnly) });
    if (!got || 'ok' in got) return got;
    if (got.state === 'off') return off;
    const from = String(args.sender || '').trim().toLowerCase();
    const terms = String(args.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    const has = (text: string) => terms.every((term) => text.toLowerCase().includes(term));
    const rows = got.letters.filter((r) => sender(r).toLowerCase().includes(from));
    const head = (r: Row) => `${r.subject} ${sender(r)}`;
    const found = rows.filter((r) => has(head(r))).slice(0, limit);
    const texts = new Map<Row, string>();
    const text = async (r: Row) => {
      if (!texts.has(r)) texts.set(r, (await letterFile(got.folder, r))?.text || r.summary);
      return texts.get(r)!;
    };
    for (const row of rows.filter((r) => !has(head(r))).slice(0, 15)) {
      if (found.length >= limit) break;
      if (has(`${head(row)} ${await text(row)}`)) found.push(row);
    }
    const messages = [];
    for (const r of found.sort((a, b) => b.date - a.date)) {
      messages.push({
        id: r.id, subject: r.subject, sender: sender(r), date: iso(r.date), read: r.read,
        mailbox: mailboxPath(r.mailbox).at(-1) ?? '', preview: oneLine(await text(r)).slice(0, 220),
      });
    }
    return { ok: true, data: { count: messages.length, days, messages } };
  }

  // mail_read, and the selected letters: "subjects" are what Mail calls them, the numbers must mean the same letters
  const ids = cmd === 'mail_read' ? [Number(args.id || 0)] : args.ids as number[];
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0)) return undefined;
  const got = await ask({ ids });
  if (!got || 'ok' in got) return got;
  if (got.state === 'off') return off;
  const subjects = args.subjects as string[] | undefined;
  const cap = Math.floor(between(args.maxChars, 16_000, 500, 40_000) / ids.length);
  const messages = [];
  for (const [i, id] of ids.entries()) {
    const row = got.letters.find((r) => r.id === id);
    const file = row && await letterFile(got.folder, row);
    if (!row || !file || (subjects && oneLine(subjects[i]) !== oneLine(row.subject))) return undefined;
    messages.push({
      id, subject: row.subject, sender: sender(row), to: file.to, date: iso(row.date), read: row.read,
      mailbox: mailboxPath(row.mailbox).at(-1) ?? '', attachments: file.attachments,
      truncated: file.text.length > cap, content: file.text.slice(0, cap),
    });
  }
  return { ok: true, data: cmd === 'mail_read' ? messages[0] : { count: messages.length, messages } };
}
