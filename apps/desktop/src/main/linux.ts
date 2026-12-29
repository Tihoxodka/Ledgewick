/** What a Mac does with programs of its own (mdfind, textutil, Apple Mail, Safari), done on Linux. The windows, the letters, the calendar
 *  and the pages are read by native/linux. */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { t } from '../i18n/index.ts';
import type { MacToolResult } from '../settings.ts';

type Args = Record<string, unknown>;
type Native = (cmd: string, args: Args) => Promise<MacToolResult>;
type OpenLink = (url: string) => Promise<unknown>;

const SEARCH_MS = 6000;
const MOST_FOUND = 300;
const OFFICE_MS = 60_000;
const SKIPPED = new Set(['node_modules', '__pycache__', 'venv', 'snap']);

/** Files and folders by a part of the name, the nearest first. There is no index that every desktop has */
export async function findByName(root: string, query: string): Promise<string[]> {
  const wanted = query.normalize('NFC').toLowerCase();
  const until = Date.now() + SEARCH_MS;
  const found: string[] = [];
  let folders = [root];
  while (folders.length && found.length < MOST_FOUND && Date.now() < until) {
    const inside = await Promise.all(folders.splice(0, 50).map(async (dir) => ({ dir, items: await readdir(dir, { withFileTypes: true }).catch(() => []) })));
    for (const { dir, items } of inside) {
      for (const item of items) {
        if (item.name.startsWith('.')) continue;
        const path = join(dir, item.name);
        if (item.name.normalize('NFC').toLowerCase().includes(wanted)) found.push(path);
        if (item.isDirectory() && !SKIPPED.has(item.name)) folders.push(path);
      }
    }
  }
  return found;
}

/** LibreOffice with a profile of its own: it works beside the one the person has open, and without macros and add-ons */
async function office<T>(work: (folder: string, convert: (from: string, to: string) => Promise<void>) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'ledgewick-'));
  const convert = (from: string, to: string) => new Promise<void>((done, fail) => {
    execFile('soffice', [
      `-env:UserInstallation=${pathToFileURL(join(folder, 'profile')).href}`, '--headless', '--norestore',
      ...(extname(from) === '.txt' ? ['--infilter=Text (encoded):UTF8,LF,,,'] : []), '--convert-to', to, '--outdir', folder, from,
    ], { timeout: OFFICE_MS }, (e, _out, errors) => {
      if (!e) done();
      else fail(new Error((e as NodeJS.ErrnoException).code === 'ENOENT' ? t('error.not-installed', { what: 'LibreOffice' }) : errors.trim() || e.message));
    });
  });
  try {
    return await work(folder, convert);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export const textOfDocument = (path: string): Promise<string> => office(async (folder, convert) => {
  await convert(path, 'txt:Text (encoded):UTF8');
  return (await readFile(join(folder, `${basename(path, extname(path))}.txt`), 'utf8')).replace(/^\ufeff/, '');
});

export const makeDocument = (path: string, format: string, text: string): Promise<void> => office(async (folder, convert) => {
  const source = join(folder, 'text.txt');
  await writeFile(source, text);
  await convert(source, format);
  await writeFile(path, await readFile(join(folder, `text.${format}`)));
});

/** A new letter opens in the mail program of the person. By a link and not by the command line of a program: a link can attach no file */
async function draft(args: Args, open: OpenLink): Promise<MacToolResult> {
  const [subject, content, to] = [args.subject, args.content, args.to].map((one) => String(one ?? ''));
  if (!subject.trim() && !content) return { ok: false, error: t('error.no-draft-text') };
  const people = to.split(/[,;]+/).map((one) => encodeURIComponent(one.trim()).replaceAll('%40', '@')).filter(Boolean);
  const values = Object.entries({ subject: subject.trim(), body: content.replace(/\r?\n/g, '\r\n') }).filter(([, value]) => value);
  await open(`mailto:${people.join(',')}?${values.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join('&')}`);
  return { ok: true, data: { created: true, replaced: false, sent: false, to: to.trim(), subject: subject.trim(), chars: content.length } };
}

export const mail = (cmd: string, args: Args, native: Native, open: OpenLink): Promise<MacToolResult> =>
  (cmd === 'mail_draft' ? draft(args, open) : native(cmd, args));

export async function browser(cmd: string, args: Args, native: Native, open: OpenLink): Promise<MacToolResult> {
  const url = String(args.url ?? '').trim();
  if (cmd !== 'safari_open' || !url) return native(cmd, args);
  if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return { ok: false, error: t('error.safari-only-links') };
  await open(new URL(url).href);
  return { ok: true, data: { opened: url } };
}
