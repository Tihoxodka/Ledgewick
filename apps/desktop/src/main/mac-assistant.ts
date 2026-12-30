/**
 * Mac tools on the server's request. The order is the same for each: check access, find out the facts (which file,
 * which button on the screen), ask the user if the rules in mac-policy.ts say so, and only then act.
 */
import { existsSync, lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { type Key, t } from '../i18n/index.ts';
import { macTool } from '../mac-tools.ts';
import type {
  ConfirmMode, MacActionCategory, MacPermissions, MacToolCall, MacToolResult, SearchProvider,
} from '../settings.ts';
import { checkExpense, leaveExpense, readFlowly } from './flowly.ts';
import { listTree, readDocument, type WriteMode, writeDocument, writeRefusal } from './mac-files.ts';
import { runMail } from './mac-mail.ts';
import { checkFileAccess, decide, fileKind, plainLine, runsCommands, type Situation } from './mac-policy.ts';
import { type CalendarMove, type QuestionFacts, questionFor, type UiTarget } from './mac-questions.ts';
import { findByName, runNativeHelper } from './mac-run.ts';
import { fetchPublicPageText, runSafari } from './mac-safari.ts';
import { browser, mail } from './linux.ts';
import { LINUX } from './system.ts';

export { cancelRunningMacHelpers } from './mac-run.ts';

interface MacConfig {
  macTools: boolean;
  reminderList: string;
  writableDirs: string[];
  confirmMode: ConfirmMode;
  searchProvider: SearchProvider;
  /** Questions to Gemini / Claude are allowed: without this nothing leaves the computer */
  askClaude: boolean;
  seeScreen: boolean;
}

export interface MacAssistantDeps {
  helperPath: string;
  getSettings: () => MacConfig;
  confirm: (title: string, detail: string, opts?: { confirmLabel?: string; warning?: boolean }) => Promise<boolean>;
  openPath: (targetPath: string) => Promise<string>;
  /** Opens a link of the internet or of a new letter. Only Linux needs it */
  openLink?: (url: string) => Promise<unknown>;
  /** Moves a file to the Trash */
  trash: (targetPath: string) => Promise<void>;
  askCloud?: (prompt: string) => Promise<{ text: string } | { error: string }>;
}

/** For this long after foreign text the model may still act under its influence: it stays in the conversation */
const FOREIGN_RECENT_MS = 5 * 60_000;
/** If the server did not name the reply, two minutes count as one */
const SAME_REPLY_MS = 2 * 60_000;

const FOREIGN_NAMES: Partial<Record<MacActionCategory, Key>> = {
  messages: 'foreign.messages',
  mail: 'foreign.mail',
  safari: 'foreign.safari',
  files: 'foreign.files',
  cloud: 'foreign.cloud',
};

type Args = Record<string, unknown>;
type Facts = QuestionFacts & Pick<Situation, 'targetExists' | 'erases' | 'button' | 'commandWindow'>;

export class MacAssistant {
  private deps: MacAssistantDeps;
  private foreign?: { source: string; trace?: string; at: number };
  /** What was already answered "yes" until the end of this reply */
  private allowed = { trace: '', tools: new Set<string>() };

  constructor(deps: MacAssistantDeps) {
    this.deps = deps;
  }

  async permissions(): Promise<MacPermissions | undefined> {
    const res = await this.native('permissions_status', {}, 8_000);
    return res.ok ? (res.data as MacPermissions) : undefined;
  }

  async requestPermission(target: 'reminders' | 'calendar' | 'contacts' | 'accessibility' | 'mail' | 'safari'): Promise<MacToolResult> {
    if (target === 'mail') return LINUX ? this.native('mail_ping', {}) : runMail('mail_ping', {}, undefined, 20_000);
    if (target === 'safari') return LINUX ? this.native('safari_ping', {}) : runSafari('safari_ping', {});
    return this.native('request_permission', { target }, 35_000);
  }

  async execute(call: MacToolCall): Promise<MacToolResult> {
    const cfg = this.deps.getSettings();
    if (!cfg.macTools) {
      return { ok: false, error: t('error.tools-off') };
    }
    const spec = macTool(call.tool);
    if (!spec) {
      return { ok: false, error: t('error.unknown-tool', { tool: plainLine(call.tool, 40) }) };
    }
    const args = { ...(call.args ?? {}) };
    const res = await this.run(spec.runs, call, args, cfg);
    if (res.ok && spec.foreign === 'text') {
      this.foreign = { source: t(FOREIGN_NAMES[spec.category] ?? 'foreign.text'), trace: call.traceId, at: Date.now() };
    }
    return res;
  }

  /** She has told the person what is in new messages or letters: their text stays in the talk like any other foreign one */
  heardNews() {
    this.foreign = { source: t('foreign.news'), trace: 'news', at: Date.now() };
  }

  private run(runs: string, call: MacToolCall, args: Args, cfg: MacConfig): Promise<MacToolResult> {
    if (runs === 'mail') return this.mail(call, args);
    if (runs === 'safari') return this.safari(call, args);
    if (runs === 'files') return this.files(call, args, cfg);
    if (runs === 'cloud') return this.cloud(call, args, cfg);
    if (runs === 'flowly') return this.expense(call, args);
    if (call.tool.startsWith('reminders_')) return this.reminders(call, args, cfg);
    if (call.tool.startsWith('ui_') && call.tool !== 'ui_inspect') return this.ui(call, args);
    if (call.tool === 'calendar_move') return this.moveEvent(call, args);
    return this.simple(call, args);
  }

  private native(cmd: string, args: Args, timeoutMs?: number): Promise<MacToolResult> {
    return runNativeHelper(this.deps.helperPath, cmd, args, timeoutMs);
  }

  private openLink = async (url: string) => this.deps.openLink?.(url);

  /** Asks if needed. Returns a refusal, or undefined to go on */
  private async refused(call: MacToolCall, args: Args, facts: Facts = {}): Promise<MacToolResult | undefined> {
    const cfg = this.deps.getSettings();
    const trace = call.traceId ?? '';
    const age = this.foreign ? Date.now() - this.foreign.at : Infinity;
    const sameReply = trace && this.foreign?.trace ? trace === this.foreign.trace : age < SAME_REPLY_MS;
    const decision = decide(call.tool, args, {
      mode: cfg.confirmMode,
      seesScreen: cfg.seeScreen,
      targetExists: facts.targetExists,
      erases: facts.erases,
      kind: facts.kind,
      button: facts.button,
      commandWindow: facts.commandWindow,
      foreignNow: this.foreign && sameReply ? this.foreign.source : undefined,
      foreignRecently: this.foreign && age < FOREIGN_RECENT_MS ? this.foreign.source : undefined,
    });
    if (!decision.ask) return undefined;

    if (trace !== this.allowed.trace) this.allowed = { trace, tools: new Set() };
    const once = decision.once && Boolean(trace);
    if (once && this.allowed.tools.has(call.tool)) return undefined;

    const question = questionFor(call.tool, args, facts);
    const detail = [
      ...decision.why.map((w) => `⚠️ ${w}`),
      question.detail,
      once ? t('ask.once') : '',
    ].filter(Boolean).join('\n\n');
    const approved = await this.deps.confirm(question.title, detail, {
      confirmLabel: question.confirmLabel,
      warning: decision.warning,
    });
    if (!approved) return { ok: false, cancelled: true, error: t('error.declined') };
    if (once) this.allowed.tools.add(call.tool);
    return undefined;
  }

  private async simple(call: MacToolCall, args: Args): Promise<MacToolResult> {
    return await this.refused(call, args) ?? this.native(call.tool, args);
  }

  /** The question names the event found in the Calendar, not what the model said, and only that one is moved */
  private async moveEvent(call: MacToolCall, args: Args): Promise<MacToolResult> {
    delete args.id;
    const found = await this.native('calendar_move', { ...args, look: true });
    if (!found.ok) return found;
    const event = found.data as CalendarMove;
    const refused = await this.refused(call, args, { event });
    return refused ?? this.native('calendar_move', { ...args, id: event.id, expectStart: event.from });
  }

  // --- Reminders ---

  private async reminders(call: MacToolCall, args: Args, cfg: MacConfig): Promise<MacToolResult> {
    if (call.tool !== 'reminders_list' && !args.list) args.list = cfg.reminderList;
    const refused = await this.refused(call, args);
    if (refused) return refused;

    // The planner may pass several items at once: tick them one by one
    if (call.tool !== 'reminders_complete' || args.id || args.title || !Array.isArray(args.titles)) {
      return this.native(call.tool, args);
    }
    const titles = args.titles.map((t) => String(t ?? '').trim()).filter(Boolean);
    if (titles.length === 0) return { ok: false, error: t('error.no-reminder') };
    const completed: unknown[] = [];
    const failed: { title: string; error: string }[] = [];
    let permission: string | undefined;
    for (const title of titles) {
      const one: Args = { ...args, title };
      delete one.titles;
      const res = await this.native('reminders_complete', one);
      if (res.ok) completed.push(res.data ?? { title, completed: true });
      else {
        permission ??= res.permission;
        failed.push({ title, error: res.error ?? t('error.reminder-not-ticked') });
      }
    }
    if (completed.length > 0) return { ok: true, data: failed.length ? { completed, failed } : { completed } };
    return { ok: false, permission, error: failed[0]?.error ?? t('error.reminders-not-ticked'), data: { failed } };
  }

  // --- Mail and Safari ---

  private async mail(call: MacToolCall, args: Args): Promise<MacToolResult> {
    const native = (cmd: string, more: Args) => this.native(cmd, more);
    return await this.refused(call, args) ?? (LINUX ? mail(call.tool, args, native, this.openLink) : runMail(call.tool, args, native));
  }

  private async safari(call: MacToolCall, args: Args): Promise<MacToolResult> {
    const refused = await this.refused(call, args);
    if (refused) return refused;
    const res = await (LINUX ? browser(call.tool, args, (cmd, more) => this.native(cmd, more), this.openLink) : runSafari(call.tool, args));
    const page = res.data as { jsBlocked?: boolean; url?: string; title?: string } | undefined;
    if (call.tool !== 'safari_page' || !res.ok || !page?.jsBlocked) return res;

    // Safari did not let us read the page: a public one can be fetched from the internet, without the user's login
    const maxChars = Math.max(500, Math.min(Number(args.maxChars ?? 16_000), 40_000));
    const fetched = page.url ? await fetchPublicPageText(String(page.url), maxChars) : null;
    if (fetched) {
      return {
        ok: true,
        data: {
          title: page.title,
          url: page.url,
          source: 'public_fetch_fallback',
          truncated: fetched.truncated,
          text: fetched.text,
          note: t('error.page-was-public'),
        },
      };
    }
    return {
      ok: false,
      permission: 'safari_js',
      error: t('error.safari-js'),
    };
  }

  // --- Windows of programs ---

  private async ui(call: MacToolCall, args: Args): Promise<MacToolResult> {
    // Facts from the screen first: which program it is and what the button really says
    const found = await this.native('ui_target', args, 8_000);
    if (!found.ok) return found;
    const target = found.data as UiTarget;
    args.pid = target.pid; // after the question another window may be in front
    if (call.tool === 'ui_click') args.expectLabel = target.element?.label ?? '';
    if (Array.isArray(args.fields)) {
      args.fields = args.fields.map((f: Args, i) => ({ ...f, expectLabel: target.fields?.[i]?.label }));
      args.yesWords = t('words.yes').split('|'); // the model may write "yes" for a checkbox in the person's language
    }
    const refused = await this.refused(call, args, {
      target,
      button: target.element?.label,
      commandWindow: runsCommands(target),
    });
    return refused ?? this.native(call.tool, args);
  }

  // --- Files ---

  private async files(call: MacToolCall, args: Args, cfg: MacConfig): Promise<MacToolResult> {
    const home = homedir();
    const { tool } = call;
    const rawPath = String((tool === 'fs_find' ? args.dir : args.path) ?? (tool === 'fs_list' || tool === 'fs_find' ? '~' : ''));
    const check = checkFileAccess(rawPath, tool === 'fs_write' ? 'write' : 'read', cfg.writableDirs, home);
    if (!check.ok || !check.resolved) return { ok: false, error: check.error };
    const path = check.resolved;
    const exists = existsSync(path);

    if (tool === 'fs_write') return this.writeFile(call, args, path, exists);
    if (!exists) return { ok: false, error: t('error.no-file', { path: rawPath }) };
    const st = statSync(path);

    if (tool === 'fs_open') {
      const kind = fileKind(path, { directory: st.isDirectory(), executable: (st.mode & 0o111) !== 0 });
      const refused = await this.refused(call, args, { path, kind });
      if (refused) return refused;
      const err = await this.deps.openPath(path);
      return err ? { ok: false, error: err } : { ok: true, data: { opened: path } };
    }

    const refused = await this.refused(call, args, { path });
    if (refused) return refused;
    if (tool === 'fs_read') return readDocument(this.deps.helperPath, args, cfg.writableDirs, home);

    if (tool === 'fs_list') {
      if (!st.isDirectory()) return { ok: false, error: t('error.file-not-folder', { path: rawPath }) };
      const depth = Math.max(1, Math.min(Number(args.depth ?? 2), 4));
      const maxEntries = Math.max(10, Math.min(Number(args.maxEntries ?? 120), 250));
      return { ok: true, data: { path, ...listTree(path, depth, maxEntries, home) } };
    }

    const query = String(args.query ?? '').trim();
    if (!query) return { ok: false, error: t('error.no-query') };
    const limit = Math.max(1, Math.min(Number(args.limit ?? 25), 60));
    const matches: { path: string; kind: string }[] = [];
    for (const p of await findByName(path, query)) {
      if (matches.length >= limit) break;
      const c = checkFileAccess(p, 'read', cfg.writableDirs, home);
      if (!c.ok || !c.resolved || !existsSync(c.resolved)) continue;
      try {
        matches.push({ path: c.resolved, kind: lstatSync(c.resolved).isDirectory() ? 'dir' : 'file' });
      } catch { /* already deleted */ }
    }
    return { ok: true, data: { dir: path, query, matches } };
  }

  private async writeFile(call: MacToolCall, args: Args, path: string, exists: boolean): Promise<MacToolResult> {
    const content = String(args.content ?? '');
    const asked = String(args.mode ?? 'create').toLowerCase();
    const append = asked === 'append' && exists;
    const mode: WriteMode = append ? 'append' : exists ? 'overwrite' : 'create';
    args.mode = mode;

    const refusal = writeRefusal(path, mode, exists);
    if (refusal) return { ok: false, error: refusal };
    const refused = await this.refused(call, args, {
      path, targetExists: exists, erases: !content.trim(), kind: fileKind(path),
    });
    if (refused) return refused;
    if (existsSync(path) !== exists) {
      return { ok: false, error: t('error.file-changed') };
    }
    return writeDocument(path, content, mode, exists, this.deps.trash);
  }

  // --- Flowly ---

  private async expense(call: MacToolCall, args: Args): Promise<MacToolResult> {
    const plan = readFlowly();
    if (!plan) return { ok: false, error: t('error.no-flowly') };
    const expense = checkExpense(args, plan);
    if ('error' in expense) return { ok: false, error: expense.error };
    return await this.refused(call, args, { expense }) ?? leaveExpense(expense);
  }

  // --- Outside service: only on a direct request and always with a question ---

  private async cloud(call: MacToolCall, args: Args, cfg: MacConfig): Promise<MacToolResult> {
    if (!this.deps.askCloud || !cfg.askClaude) {
      return { ok: false, error: t('error.cloud-off') };
    }
    const paths = Array.isArray(args.paths) ? args.paths.map(String).slice(0, 5) : [];
    const question = String(args.question ?? '').trim();
    if (!paths.length || !question) {
      return { ok: false, error: t('error.cloud-arguments') };
    }
    const docs: string[] = [];
    let chars = 0;
    const maxChars = Math.floor(36_000 / paths.length);
    for (const p of paths) {
      const res = await readDocument(this.deps.helperPath, { path: p, maxChars }, cfg.writableDirs, homedir());
      if (!res.ok) return { ok: false, error: t('error.not-read', { path: plainLine(p, 200), error: res.error }) };
      const text = String((res.data as { text?: string })?.text ?? '');
      chars += text.length;
      docs.push(t('file.for-cloud', { name: basename(p), text }));
    }
    const provider = cfg.searchProvider === 'gemini' ? 'Gemini (agy)' : 'Claude';
    const refused = await this.refused(call, args, { provider, chars, files: paths.map((p) => basename(p)) });
    if (refused) return refused;

    const prompt = t('cloud.prompt', { question, documents: docs.join('\n\n') });
    const answer = await this.deps.askCloud(prompt);
    if ('error' in answer) return { ok: false, error: t('error.cloud', { error: answer.error }) };
    return { ok: true, data: { provider, analysis: answer.text } };
  }
}
