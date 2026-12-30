/**
 * Looking things up with Gemini (agy) or Claude on the user's subscription: questions, sign-in, token and menu items.
 */
import { clipboard, dialog, type MenuItemConstructorOptions, safeStorage } from 'electron';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { t } from '../i18n/index.ts';
import type { ClaudeAnswer, ClaudeStatus, SearchProvider, Settings } from '../settings';
import { agyProgram, agySaving, askAgy, askAgyDocument, cancelAgy, checkAgyLogin, refreshAgyUsage } from './agy';
import { askClaude, askClaudeDocument, cancelClaude, saving } from './claude';
import { debugLog } from './debug-log';

interface Deps {
  /** Claude's token is stored here encrypted, macOS Keychain holds the key */
  tokenFile: string;
  settings(): Settings;
  update(patch: Partial<Settings>): void;
}

export class Search {
  private deps: Deps;
  /** null: not checked yet; checked asynchronously at the start and when switching */
  private agySignedIn: boolean | null = null;

  constructor(deps: Deps) {
    this.deps = deps;
  }

  status(): ClaudeStatus {
    const { askClaude: allowed, searchProvider } = this.deps.settings();
    if (!allowed) return 'off';
    if (searchProvider === 'gemini') {
      if (!agyProgram() || this.agySignedIn === false) return 'off';
      return agySaving() ? 'saving' : 'on';
    }
    if (!this.hasToken()) return 'off';
    return saving() ? 'saving' : 'on';
  }

  async ask(question: unknown, about?: unknown): Promise<ClaudeAnswer> {
    if (this.status() === 'off' || typeof question !== 'string' || question.length > 300) return { error: 'login' };
    const t0 = Date.now();
    const prompt = about === 'recipe' ? t('search.prompt.recipe') : t('search.prompt');
    const provider = this.deps.settings().searchProvider;
    debugLog.log('search', 'ask_start', { msg: `${provider}: ${question}`, data: { provider, question } });
    const answer = provider === 'gemini'
      ? this.noteAgy(await askAgy(question, prompt))
      : await this.withToken((token) => askClaude(question, token, prompt));
    const ms = Date.now() - t0;
    if ('error' in answer) {
      debugLog.log('search', 'ask_error', { level: 'warn', ms, msg: `${provider}: ${answer.error}`, data: { provider, error: answer.error } });
    } else {
      debugLog.log('search', 'ask_done', { ms, msg: answer.text.slice(0, 180), data: { provider, text: answer.text } });
    }
    return answer;
  }

  async askDocument(prompt: string): Promise<ClaudeAnswer> {
    if (this.deps.settings().searchProvider === 'gemini') return this.noteAgy(await askAgyDocument(prompt));
    return this.withToken((token) => askClaudeDocument(prompt, token));
  }

  cancel() {
    cancelClaude();
    cancelAgy();
  }

  /** The agy sign-in and what is left of the limit: check again */
  async refreshAgy(): Promise<{ ok: boolean; detail: string; summary?: string }> {
    const login = await checkAgyLogin();
    this.agySignedIn = login.ok;
    const usage = login.ok ? await refreshAgyUsage() : {};
    return { ...login, summary: usage.summary };
  }

  menu(): MenuItemConstructorOptions[] {
    const { askClaude: allowed, searchProvider } = this.deps.settings();
    const provider = (label: string, value: SearchProvider): MenuItemConstructorOptions => ({
      label,
      type: 'radio',
      checked: searchProvider === value,
      click: () => void this.setProvider(value),
    });
    return [
      {
        label: searchProvider === 'gemini' ? t('search.ask-gemini') : t('search.ask-claude'),
        type: 'checkbox',
        checked: allowed,
        click: (i) => void this.toggle(i.checked),
      },
      {
        label: t('search.source'),
        submenu: [
          provider('Gemini (agy)', 'gemini'),
          provider('Claude', 'claude'),
          { type: 'separator' },
          { label: t('search.agy.check'), click: () => void this.showAgyState().then(() => this.deps.update({})) },
          { label: t('search.token'), click: () => void this.pasteToken().then((saved) => { if (saved) this.deps.update({}); }) },
        ],
      },
    ];
  }

  /** The choice from the window of the first start, with the same questions as in the menu */
  async use(choice: SearchProvider | '') {
    const { askClaude: allowed, searchProvider } = this.deps.settings();
    if (choice && choice !== searchProvider) await this.setProvider(choice);
    if (Boolean(choice) !== allowed && (!choice || this.deps.settings().searchProvider === choice)) await this.toggle(Boolean(choice));
  }

  private noteAgy(answer: ClaudeAnswer): ClaudeAnswer {
    this.agySignedIn = !('error' in answer && answer.error === 'login');
    if (this.agySignedIn) void refreshAgyUsage();
    return answer;
  }

  private hasToken = () => existsSync(this.deps.tokenFile);

  private async withToken(ask: (token: string) => Promise<ClaudeAnswer>): Promise<ClaudeAnswer> {
    let token: string;
    try {
      token = (await safeStorage.decryptStringAsync(readFileSync(this.deps.tokenFile))).result;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('The Claude token could not be read');
      return { error: 'login' };
    }
    return ask(token);
  }

  /** Shows whether the Antigravity CLI (agy) is installed and signed in */
  private async showAgyState(): Promise<boolean> {
    const state = await this.refreshAgy();
    if (state.ok) {
      const lines = [state.detail || t('search.agy.signed-in')];
      if (state.summary) lines.push(t('search.agy.limit', { summary: state.summary }));
      await dialog.showMessageBox({ message: 'Gemini (Antigravity CLI)', detail: lines.join('\n\n') });
      return true;
    }
    await dialog.showMessageBox({
      type: 'warning',
      message: t('search.agy.signed-out'),
      detail: t('search.agy.signed-out.detail', { detail: state.detail }),
    });
    return false;
  }

  /** Takes the token from the clipboard. Returns whether it was saved. */
  private async pasteToken(): Promise<boolean> {
    const { response } = await dialog.showMessageBox({
      message: t('search.token.title'),
      detail: t('search.token.detail'),
      buttons: [t('search.token.paste'), t('button.cancel')],
      cancelId: 1,
    });
    if (response === 1) return false;
    const token = (await clipboard.readText()).replace(/\s/g, ''); // Terminal wraps a long line
    if (!/^sk-ant-oat[\w-]{20,}$/.test(token)) {
      await dialog.showMessageBox({ type: 'warning', message: t('search.token.none'), detail: t('search.token.none.detail') });
      return false;
    }
    writeFileSync(this.deps.tokenFile, await safeStorage.encryptStringAsync(token), { mode: 0o600 });
    clipboard.clear();
    return true;
  }

  /** Whether questions are possible right now; if not, helps to sign in */
  private async ready(provider: SearchProvider): Promise<boolean> {
    if (provider === 'claude') return this.hasToken() || this.pasteToken();
    return (await this.refreshAgy()).ok || this.showAgyState();
  }

  private async setProvider(provider: SearchProvider) {
    const { searchProvider, askClaude: allowed } = this.deps.settings();
    if (searchProvider === provider) return;
    this.cancel();
    if ((provider === 'gemini' || allowed) && !await this.ready(provider)) return this.deps.update({});
    this.deps.update({ searchProvider: provider });
  }

  private async toggle(on: boolean) {
    if (!on) {
      this.cancel();
      return this.deps.update({ askClaude: false });
    }
    const provider = this.deps.settings().searchProvider;
    const name = provider === 'gemini' ? 'Gemini (agy)' : 'Claude';
    const { response } = await dialog.showMessageBox({
      message: t('search.allow', { name }),
      detail: t('search.allow.detail', { name }),
      buttons: [t('button.allow'), t('button.cancel')],
      cancelId: 1,
    });
    if (response === 1 || !await this.ready(provider)) return this.deps.update({});
    this.deps.update({ askClaude: true });
  }
}
