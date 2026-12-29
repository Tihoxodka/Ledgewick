/** Runs the helpers of the Mac tools: our mac_tools in Swift and the system's osascript, textutil, mdfind, xattr. */
import { type ChildProcess, execFile } from 'node:child_process';
import { type Key, t } from '../i18n/index.ts';
import type { MacToolResult } from '../settings.ts';
import { findByName as findOnLinux, makeDocument, textOfDocument } from './linux.ts';
import { LINUX } from './system.ts';

const running = new Set<ChildProcess>();

export function cancelRunningMacHelpers() {
  for (const child of running) child.kill();
  running.clear();
}

export interface RunFailure { killed?: boolean; signal?: NodeJS.Signals | null; message?: string }

/**
 * Runs a program, gives it input and waits for the output. Data goes through stdin: every program can see the command
 * line
 */
function run(
  file: string,
  args: string[],
  opts: { input?: string; timeoutMs: number; maxBuffer?: number },
): Promise<{ err: RunFailure | null; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = execFile(
      file,
      args,
      { maxBuffer: opts.maxBuffer ?? 12 * 1024 * 1024, timeout: opts.timeoutMs },
      (err, stdout, stderr) => {
        running.delete(child);
        done({ err, stdout, stderr });
      },
    );
    running.add(child);
    child.stdin?.on('error', () => {}); // the helper closed earlier: its exit code will tell
    child.stdin?.end(opts.input ?? '');
  });
}

/** What a helper prints. It names an error by a code, the words for it are in the language pack */
interface Printed extends MacToolResult { code?: string; values?: Record<string, unknown> }

const inWords = ({ code, values, ...rest }: Printed): MacToolResult =>
  (code ? { ...rest, error: t(`error.${code}` as Key, values) } : rest);

export function parseResult(stdout: string): MacToolResult | undefined {
  const raw = stdout.trim();
  if (!raw) return undefined;
  try {
    const result = inWords(JSON.parse(raw));
    // Several fields were filled in: each has its own result
    const data = result.data as { results?: Printed[] } | undefined;
    if (Array.isArray(data?.results)) data.results = data.results.map(inWords);
    return result;
  } catch {
    return undefined;
  }
}

/** A command of our Swift helper: Reminders, Calendar, Messages, PDF, windows */
export async function runNativeHelper(
  helperPath: string,
  cmd: string,
  args: Record<string, unknown>,
  timeoutMs = 25_000,
): Promise<MacToolResult> {
  const { err, stdout, stderr } = await run(helperPath, [], { input: JSON.stringify({ cmd, args }), timeoutMs });
  const parsed = parseResult(stdout);
  if (parsed) return parsed;
  if (err?.killed || err?.signal) return { ok: false, cancelled: true, error: t('error.cancelled') };
  return { ok: false, error: (stderr || err?.message || t('error.helper-silent')).trim() };
}

export function parseJxaFailure(err: RunFailure | null, stderr: string, app: 'mail' | 'safari'): MacToolResult {
  if (err?.killed || err?.signal) {
    return { ok: false, cancelled: true, error: t('error.cancelled') };
  }
  const label = app === 'mail' ? 'Apple Mail' : 'Safari';
  const stderrText = (stderr || '').trim();
  if (/-1743|not authorized|permission/i.test(stderrText)) {
    return {
      ok: false,
      permission: app,
      error: t('error.no-automation', { app: label }),
    };
  }
  return { ok: false, error: stderrText || t('error.osascript', { app: label }) };
}

/** Reads the request from stdin and not from the command line: there may be the text of a letter in it */
const JXA_READ_REQUEST = `
ObjC.import('Foundation');
function readRequest() {
  var data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  return ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)) || '{}';
}
`;

/** A JXA script with a function handle(req): controls a program through Apple Events */
export async function runJxa(
  app: 'mail' | 'safari',
  script: string,
  request: { cmd: string; args: Record<string, unknown> },
  timeoutMs: number,
): Promise<MacToolResult> {
  const { err, stdout, stderr } = await run(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', `${JXA_READ_REQUEST}\n${script}\nfunction run() { return handle(JSON.parse(readRequest())); }`],
    { input: JSON.stringify(request), timeoutMs },
  );
  return parseResult(stdout) ?? parseJxaFailure(err, stderr, app);
}

/** The text of a Word, RTF or HTML document. noload: the document loads nothing from the internet meanwhile */
export async function readWithTextutil(filePath: string): Promise<string> {
  if (LINUX) return textOfDocument(filePath);
  const { err, stdout } = await run('/usr/bin/textutil', ['-convert', 'txt', '-noload', '-stdout', filePath], {
    timeoutMs: 15_000,
  });
  if (err) throw new Error(err.message || t('error.textutil-read'));
  return stdout;
}

/** Makes a real document from plain text: docx, doc, rtf or odt */
export async function writeWithTextutil(filePath: string, format: string, text: string): Promise<void> {
  if (LINUX) return makeDocument(filePath, format, text);
  const { err, stderr } = await run('/usr/bin/textutil', [
    '-convert', format, '-format', 'txt', '-inputencoding', 'UTF-8', '-font', 'Helvetica', '-fontsize', '12',
    '-stdin', '-output', filePath,
  ], { input: text, timeoutMs: 15_000 });
  if (err) throw new Error((stderr || err.message || t('error.textutil-write')).trim());
}

/** Marks the file as one from outside: before its first launch macOS asks once more and checks it */
export async function quarantine(filePath: string): Promise<void> {
  if (LINUX) return; // a new file cannot be started there until the person allows it
  const seconds = Math.floor(Date.now() / 1000).toString(16);
  await run('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${seconds};Ledgewick;`, filePath], { timeoutMs: 5_000 });
}

/** Search by name through Spotlight */
export async function findByName(dir: string, query: string): Promise<string[]> {
  if (LINUX) return findOnLinux(dir, query);
  const safe = query.replace(/["\\]/g, '');
  const { err, stdout } = await run('/usr/bin/mdfind', ['-onlyin', dir, `kMDItemDisplayName == "*${safe}*"cd`], {
    timeoutMs: 6_000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return err ? [] : stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}
