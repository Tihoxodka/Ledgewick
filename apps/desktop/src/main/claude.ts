/**
 * Questions to Claude on a subscription: the official claude -p without files, commands and the user's own settings.
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import type { ClaudeAnswer, ClaudeError } from '../settings.ts';

const TIMEOUT_MS = 45_000;
/** An alias: always the newest Sonnet, so no version number in the code gets old */
const MODEL = 'sonnet';
/** From this share of any limit window on, only a direct request is sent */
export const SAVE_FROM = 0.7;

/** How full the limit windows are, from the last answer */
export interface Window { utilization: number; resetsAt: number }
let windows: Window[] = [];

export const saving = (now = Date.now()) =>
  windows.some((w) => w.utilization >= SAVE_FROM && w.resetsAt * 1000 > now);

const program = () =>
  [join(homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'].find(existsSync);

const running = new Set<ChildProcess>();
export function cancelClaude() {
  for (const child of running) child.kill();
}

/** Parses the output of --output-format stream-json */
export function parse(output: string): { answer: ClaudeAnswer; windows?: Window[] } {
  let limits: Window[] | undefined;
  let rejected = false;
  let answer: ClaudeAnswer = { error: 'network' };
  for (const line of output.split('\n')) {
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'rate_limit_event') {
      rejected = m.rate_limit_info?.status === 'rejected';
      const found = Object.values(m.rate_limit_info?.unifiedWindows ?? {}) as Window[];
      if (found.length) limits = found;
    } else if (m.type === 'result') {
      const text = String(m.result ?? '').trim();
      if (!m.is_error && text) answer = { text };
      else answer = { error: errorOf(m.api_error_status, text, rejected) };
    }
  }
  return { answer, windows: limits };
}

function errorOf(status: number | null, text: string, rejected: boolean): ClaudeError {
  if (rejected || status === 429 || /limit/i.test(text)) return 'limit';
  if (status === 401 || status === 403 || /login|token|authenticat/i.test(text)) return 'login';
  return 'network';
}

export function askClaude(question: string, token: string, prompt: string = t('search.prompt'), command = program(), extraEnv = {}): Promise<ClaudeAnswer> {
  return runClaudePrompt(question, token, prompt, TIMEOUT_MS, command, extraEnv);
}

/** Deep analysis of documents through Claude, only after the user has explicitly agreed */
export function askClaudeDocument(prompt: string, token: string, command = program(), extraEnv = {}): Promise<ClaudeAnswer> {
  const docSystem = t('search.prompt.documents');
  return runClaudePrompt(prompt, token, docSystem, 90_000, command, extraEnv);
}

function runClaudePrompt(
  question: string,
  token: string,
  systemPrompt: string,
  timeoutMs: number,
  command = program(),
  extraEnv = {},
): Promise<ClaudeAnswer> {
  if (!command) return Promise.resolve({ error: 'login' });
  // A new empty folder for every question: a saved Claude Code profile adds the account's email to the request
  const folder = mkdtempSync(join(tmpdir(), 'ask-'));
  return new Promise<ClaudeAnswer>((resolve) => {
    const child = spawn(command, [
      '-p', '--model', MODEL, '--effort', 'low', '--tools', 'WebSearch', '--allowedTools', 'WebSearch',
      '--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands',
      '--no-session-persistence', '--system-prompt', systemPrompt, '--output-format', 'stream-json', '--verbose',
    ], {
      cwd: folder,
      stdio: ['pipe', 'pipe', 'ignore'],
      // An environment of its own: a foreign ANTHROPIC_API_KEY would mean paying for the API
      env: {
        HOME: folder, CLAUDE_CONFIG_DIR: join(folder, 'config'), TMPDIR: tmpdir(), PATH: '/usr/bin:/bin',
        CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
        ...extraEnv,
      },
    });
    running.add(child);
    let output = '';
    let late = false;
    const timer = setTimeout(() => { late = true; child.kill(); }, timeoutMs);
    const finish = (answer: ClaudeAnswer) => {
      clearTimeout(timer);
      running.delete(child);
      resolve(answer);
    };
    child.stdout.setEncoding('utf8').on('data', (text) => { output += text; });
    child.stdin.on('error', () => {}); // the process closed earlier: its output will tell
    child.stdin.end(question);
    child.on('error', () => finish({ error: 'login' }));
    child.on('close', () => {
      const result = parse(output);
      if (result.windows) windows = result.windows;
      finish(late ? { error: 'timeout' } : result.answer);
    });
  }).finally(() => rmSync(folder, { recursive: true, force: true }));
}
