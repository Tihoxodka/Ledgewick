/** Questions to Gemini on a Google AI subscription through the official Antigravity CLI (agy). */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import type { ClaudeAnswer, ClaudeError } from '../settings.ts';
import { SAVE_FROM, type Window } from './claude.ts';

const TIMEOUT_MS = 45_000;
const STATUS_TIMEOUT_MS = 10_000;
const MODEL = 'gemini-4-hydrogen-low';

const FORBIDDEN = ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)', 'execute_url(*)'];
const PAGES = 'read_url(*)';

/** Rules for one request: files, commands, MCP and the browser are always closed, web pages when needed */
const rules = (pages: boolean) => JSON.stringify({
  agentMode: '',
  toolPermission: 'request-review',
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true,
  disableSlashCommands: true,
  useG1Credits: false,
  modelProvider: '',
  permissions: pages ? { deny: FORBIDDEN, allow: [PAGES] } : { deny: [...FORBIDDEN, PAGES], allow: [] },
});

const CONVERSATION_ID = /^[0-9a-f-]{8,}$/i;

let windows: Window[] = [];

export const agySaving = (now = Date.now()) =>
  windows.some((w) => w.utilization >= SAVE_FROM && w.resetsAt * 1000 > now);

export const agyProgram = () =>
  [
    join(homedir(), '.local/bin/agy'),
    join(homedir(), '.gemini/antigravity/bin/agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ].find(existsSync);

const running = new Set<ChildProcess>();
export function cancelAgy() {
  for (const child of running) child.kill();
}

/** A base environment without GEMINI_API_KEY / GOOGLE_API_KEY: requests use only the subscription. */
function cleanEnv(extraEnv: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {
    HOME: process.env.HOME ?? homedir(),
    TMPDIR: tmpdir(),
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
  };
  if (process.env.USER) env.USER = process.env.USER;
  if (process.env.LOGNAME) env.LOGNAME = process.env.LOGNAME;
  return { ...env, ...extraEnv };
}

function errorOf(text: string): ClaudeError {
  if (/429|quota|limit|exhausted|rate/i.test(text)) return 'limit';
  if (/401|403|auth|login|sign\s*in|credential|not signed in/i.test(text)) return 'login';
  if (/timeout|deadline|timed out/i.test(text)) return 'timeout';
  return 'network';
}

/**
 * Parses the output of `agy --output-format stream-json`. The conversation id is known from the first line, even
 * without an answer
 */
export function parseAgy(output: string, stderr = ''): { answer: ClaudeAnswer; conversationId?: string } {
  let conversationId: string | undefined;
  let answer: ClaudeAnswer = { error: stderr ? errorOf(stderr) : 'network' };
  for (const line of output.split('\n')) {
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    const result = m?.event === 'result' && m.result ? m.result : m;
    const id = String(m?.conversation_id ?? result?.conversation_id ?? '');
    if (CONVERSATION_ID.test(id)) conversationId = id;
    if (!result || typeof result !== 'object' || !('status' in result)) continue;
    const text = String(result.response ?? '').trim();
    answer = result.status === 'SUCCESS' && text
      ? { text }
      : { error: errorOf(`${result.error ?? ''} ${stderr}`.trim() || String(result.status)) };
  }
  return { answer, conversationId };
}

/** Parses the output of `agy usage --json` and takes the limit windows of the Gemini group */
export function parseAgyUsage(output: string): { windows?: Window[]; summary?: string } {
  let parsed: any;
  try { parsed = JSON.parse(output.trim()); } catch { return {}; }
  const groups: any[] = parsed?.command?.data?.groups ?? [];
  const gemini = groups.find((g) => /gemini/i.test(String(g?.name ?? '')));
  const buckets: any[] = gemini?.buckets ?? [];
  const found: Window[] = [];
  const parts: string[] = [];
  for (const b of buckets) {
    const remaining = Number(b?.remaining_fraction);
    if (!Number.isFinite(remaining)) continue;
    const utilization = Math.max(0, Math.min(1, 1 - remaining));
    const resetMs = typeof b?.reset_time === 'string' && b.reset_time ? Date.parse(b.reset_time) : NaN;
    const resetsAt = Number.isFinite(resetMs) && resetMs > 0
      ? Math.round(resetMs / 1000)
      : Math.round(Date.now() / 1000) + 3600;
    found.push({ utilization, resetsAt });
    const label = b.window === '5h' ? t('search.agy.5-hours') : b.window === 'weekly' ? t('search.agy.week') : String(b.name ?? b.window ?? '');
    parts.push(t('search.agy.left', { label, percent: Math.round(remaining * 100) }));
  }
  return {
    windows: found.length ? found : undefined,
    summary: parts.length ? parts.join(', ') : undefined,
  };
}

/** Deletes the one-off conversation from the Antigravity history, so that search questions do not pile up on disk */
export function cleanAgyConversation(conversationId: string, command = agyProgram(), extraEnv: Record<string, string> = {}) {
  if (!command || !CONVERSATION_ID.test(conversationId)) return;
  try {
    const child = spawn(command, ['conversations', 'clean', '--yes', conversationId], {
      stdio: 'ignore',
      env: cleanEnv(extraEnv),
      detached: true,
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignored: the cleanup must not get in the way of the answer */ }
}

/** Checks whether agy is signed in (`agy login --status`) */
export function checkAgyLogin(command = agyProgram(), extraEnv: Record<string, string> = {}): Promise<{ ok: boolean; detail: string }> {
  if (!command) return Promise.resolve({ ok: false, detail: t('search.agy.not-found') });
  return new Promise((resolve) => {
    const child = spawn(command, ['login', '--status'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cleanEnv(extraEnv),
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, detail: t('search.agy.timeout') }); }, STATUS_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (t) => { out += t; });
    child.stderr.setEncoding('utf8').on('data', (t) => { err += t; });
    child.on('error', () => { clearTimeout(timer); resolve({ ok: false, detail: t('search.agy.not-started') }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const detail = (out || err).trim();
      resolve({ ok: code === 0, detail });
    });
  });
}

/** Refreshes the cached limits from `agy usage --json` */
export function refreshAgyUsage(command = agyProgram(), extraEnv: Record<string, string> = {}): Promise<{ windows?: Window[]; summary?: string }> {
  if (!command) return Promise.resolve({});
  return new Promise((resolve) => {
    const child = spawn(command, ['usage', '--json'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env: cleanEnv(extraEnv),
    });
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve({}); }, STATUS_TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (t) => { out += t; });
    child.on('error', () => { clearTimeout(timer); resolve({}); });
    child.on('close', () => {
      clearTimeout(timer);
      const parsed = parseAgyUsage(out);
      if (parsed.windows) windows = parsed.windows;
      resolve(parsed);
    });
  });
}

export function askAgy(
  question: string, prompt: string = t('search.prompt'), command = agyProgram(), extraEnv: Record<string, string> = {},
): Promise<ClaudeAnswer> {
  return runAgyPrompt(t('search.prompt.question', { prompt, question }), { timeoutMs: TIMEOUT_MS, pages: true }, command, extraEnv);
}

/**
 * Deep analysis of documents through Gemini (agy), only after the user has explicitly agreed.
 * Web pages are closed: a request inside the document could carry its text away in a page address.
 */
export function askAgyDocument(prompt: string, command = agyProgram(), extraEnv: Record<string, string> = {}): Promise<ClaudeAnswer> {
  return runAgyPrompt(prompt, { timeoutMs: 90_000, pages: false }, command, extraEnv);
}

function runAgyPrompt(
  prompt: string,
  { timeoutMs, pages }: { timeoutMs: number; pages: boolean },
  command = agyProgram(),
  extraEnv: Record<string, string> = {},
): Promise<ClaudeAnswer> {
  if (!command) return Promise.resolve({ error: 'login' });
  const folder = mkdtempSync(join(tmpdir(), 'ask-agy-'));
  return new Promise<ClaudeAnswer>((resolve) => {
    // The text itself goes through stdin: any program can see launch parameters in the process list
    const child = spawn(command, [
      '--print=',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--model', MODEL,
      '--disable-slash-commands',
      '--print-timeout', `${Math.round(timeoutMs / 1000)}s`,
      '--settings', rules(pages),
    ], {
      cwd: folder,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanEnv(extraEnv),
    });
    running.add(child);
    let output = '';
    let stderr = '';
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill(); }, timeoutMs);
    const finish = (answer: ClaudeAnswer) => {
      clearTimeout(timer);
      running.delete(child);
      resolve(answer);
    };
    child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });
    child.stdin.on('error', () => {}); // the process closed earlier: its output will tell
    child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
    child.on('error', () => finish({ error: 'login' }));
    child.on('close', () => {
      const result = parseAgy(output, stderr);
      if (result.conversationId) cleanAgyConversation(result.conversationId, command, extraEnv);
      finish(late ? { error: 'timeout' } : result.answer);
    });
  }).finally(() => rmSync(folder, { recursive: true, force: true }));
}
