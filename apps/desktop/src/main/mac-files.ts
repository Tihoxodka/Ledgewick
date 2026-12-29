/** Files for the Mac tools: listing a folder, reading documents, writing text. mac-policy.ts checks access to paths. */
import {
  appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync,
  statSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, relative } from 'node:path';
import { t } from '../i18n/index.ts';
import type { MacToolResult } from '../settings.ts';
import { checkFileAccess, isBlockedSecretPath, safeRealpath, writeKind } from './mac-policy.ts';
import { quarantine, readWithTextutil, runNativeHelper, writeWithTextutil } from './mac-run.ts';
import { stripHtmlToText } from './mac-safari.ts';
import { extractXlsxText } from './mac-xlsx.ts';
import { LINUX } from './system.ts';

const TEXTUTIL_EXTS = new Set(['.docx', '.doc', '.rtf', '.odt', '.webarchive', '.html', '.htm']);
const IGNORED_DIRS = new Set(['node_modules', '__pycache__', 'venv', 'dist', 'build', 'out']);
const MAX_READ_BYTES = 30 * 1024 * 1024;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function listTree(
  root: string,
  maxDepth: number,
  maxEntries: number,
  home: string,
): { entries: unknown[]; truncated: boolean } {
  const entries: unknown[] = [];
  let truncated = false;

  const walk = (dir: string, depth: number) => {
    if (entries.length >= maxEntries) { truncated = true; return; }
    let items;
    try { items = readdirSync(dir, { withFileTypes: true }); } catch { return; }

    // Folders first, then files by name
    items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, t('locale')));

    for (const item of items) {
      if (entries.length >= maxEntries) { truncated = true; return; }
      if (item.name.startsWith('.')) continue;
      if (item.isDirectory() && IGNORED_DIRS.has(item.name)) continue;

      const full = join(dir, item.name);
      if (isBlockedSecretPath(safeRealpath(full), home)) continue;

      let size = 0;
      let mtime = '';
      try {
        const st = lstatSync(full);
        size = st.size;
        mtime = st.mtime.toLocaleString('sv-SE').slice(0, 16).replace(' ', 'T'); // by this Mac's clock
      } catch { continue; }

      entries.push({
        path: relative(root, full),
        kind: item.isDirectory() ? 'dir' : 'file',
        ...(item.isDirectory() ? {} : { size }),
        modified: mtime,
      });

      if (item.isDirectory() && depth < maxDepth) walk(full, depth + 1);
    }
  };

  walk(root, 1);
  return { entries, truncated };
}

const looksBinary = (buf: Buffer) => buf.subarray(0, 4096).includes(0);

export async function readDocument(
  helperPath: string,
  args: Record<string, unknown>,
  writableDirs: string[],
  home: string,
): Promise<MacToolResult> {
  const rawPath = String(args.path ?? '');
  const check = checkFileAccess(rawPath, 'read', writableDirs, home);
  if (!check.ok || !check.resolved) return { ok: false, error: check.error };
  const path = check.resolved;
  if (!existsSync(path)) return { ok: false, error: t('error.file-not-found', { path: rawPath }) };
  const st = statSync(path);
  if (st.isDirectory()) return { ok: false, error: t('error.folder-not-file') };
  if (!st.isFile()) return { ok: false, error: t('error.not-a-file') };
  if (st.size > MAX_READ_BYTES) return { ok: false, error: t('error.file-too-big') };

  const maxChars = Math.max(500, Math.min(Number(args.maxChars ?? 16_000), 40_000));
  const ext = extname(path).toLowerCase();
  const cut = (text: string): MacToolResult =>
    ({ ok: true, data: { path, truncated: text.length > maxChars, text: text.slice(0, maxChars) } });

  if (ext === '.pdf') {
    return runNativeHelper(helperPath, 'pdf_read', {
      path, pageStart: args.pageStart, pageEnd: args.pageEnd, maxChars, pageHeader: t('file.page-header'),
    });
  }
  if (LINUX && ['.html', '.htm'].includes(ext)) return cut(stripHtmlToText(readFileSync(path, 'utf8')));
  if (TEXTUTIL_EXTS.has(ext)) {
    try {
      return cut(await readWithTextutil(path));
    } catch (e) {
      return { ok: false, error: t('error.document', { error: message(e) }) };
    }
  }
  if (ext === '.xlsx') {
    try {
      const text = extractXlsxText(readFileSync(path), maxChars);
      return { ok: true, data: { path, truncated: text.length >= maxChars, text } };
    } catch (e) {
      return { ok: false, error: t('error.table', { error: message(e) }) };
    }
  }
  try {
    const buf = readFileSync(path);
    if (looksBinary(buf)) {
      return { ok: false, error: t('error.binary', { name: basename(path) }) };
    }
    return cut(buf.toString('utf8'));
  } catch (e) {
    return { ok: false, error: t('error.file', { error: message(e) }) };
  }
}

export type WriteMode = 'create' | 'overwrite' | 'append';

/** Why text cannot be written to this file, or undefined if it can. Checked before the user is asked */
export function writeRefusal(path: string, mode: WriteMode, exists: boolean): string | undefined {
  const name = basename(path);
  if (exists && !statSync(path).isFile()) return t('error.is-folder', { name });
  const kind = writeKind(path);
  if (kind === 'never') {
    return t('error.no-plain-text', { extension: extname(path) });
  }
  if (mode !== 'append' || !exists) return undefined;
  if (kind === 'rich') {
    return t('error.no-append-document', { name });
  }
  return isUtf8Text(path) ? undefined : t('error.no-append-text', { name });
}

/** Whether it is plain text: judged by the start and end of the file, large logs are not read whole */
function isUtf8Text(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    const part = Buffer.alloc(Math.min(size, 65_536));
    readSync(fd, part, 0, part.length, 0);
    if (looksBinary(part)) return false;
    // stream: the last letter may lie on the border of the chunk, that is no error
    new TextDecoder('utf-8', { fatal: true }).decode(part, { stream: size > part.length });
    return true;
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function endsWithNewline(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size === 0) return true;
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] === 0x0a;
  } finally {
    closeSync(fd);
  }
}

/** Writes the text. The previous version goes to the Trash first: if it did not, the file is not touched either */
export async function writeDocument(
  path: string,
  content: string,
  mode: WriteMode,
  exists: boolean,
  trash: (path: string) => Promise<void>,
): Promise<MacToolResult> {
  let trashed = false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    if (mode === 'append' && exists) {
      appendFileSync(path, `${endsWithNewline(path) ? '' : '\n'}${content}`, 'utf8');
    } else {
      if (exists) {
        await trash(path);
        trashed = true;
      }
      const kind = writeKind(path);
      if (kind === 'rich') await writeWithTextutil(path, extname(path).slice(1).toLowerCase(), content);
      else writeFileSync(path, content, 'utf8');
      if (kind === 'other') await quarantine(path);
    }
    return {
      ok: true,
      data: { path, mode, chars: content.length, ...(trashed ? { previousVersion: t('error.in-trash') } : {}) },
    };
  } catch (e) {
    const where = trashed ? t('error.old-version-in-trash') : '';
    return { ok: false, error: t('error.not-written', { error: message(e), where }) };
  }
}
