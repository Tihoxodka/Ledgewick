/** The window of the first start: who the character is, who the person is and how they talk. Also in the menu later. */
import { BrowserWindow, dialog, ipcMain, net, screen, shell } from 'electron';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Gender, isLanguage, type Language, t } from '../i18n/index.ts';
import { type FoundServer, isOlder, type KnownComputer, type OldServer, type Problem, spaceFor, targetOf } from '../servers.ts';
import {
  type AlbumState, type AppChoices, type Looked, type Model, modelId, serverAddress, type ServerAnswers, type ServerSetup, type SetupResult, type SetupStart, type VoiceBusy,
  type VoiceMode, type VoiceSource, type VoicesNow, type VoiceWishes,
} from '../setup';
import { debugLog } from './debug-log';
import { isThisMac } from './memory-copies';
import { ServerInstaller } from './server-installer';
import { LINUX } from './system';
import type { VoiceSamples } from './voice-samples';

const WIDTH = 920;
const HEIGHT = 700;
const ANSWER_MS = 6000;
/** Writing the answers reads the memory and closes the talks */
const SAVE_MS = 30_000;
/** A drawing with the talking model before and after it */
const DRAW_MS = 240_000;
const VOICE_FILES = ['wav', 'mp3', 'm4a', 'aac', 'aif', 'aiff', 'flac', 'caf', 'mp4', 'mov', 'm4v'];
/** Where a person gets the program for a model of their own */
const VROID_SITE = 'https://vroid.com/en/studio';
const MAX_TEXT_BYTES = 200_000;
/** A new server takes a moment to be seen from here */
const NEW_SERVER_TRIES = 5;

export interface SetupWindowDeps {
  /** The person has been through this window: the server from the settings is their choice */
  welcomed(): boolean;
  findServers(): Promise<FoundServer[]>;
  computers(): Promise<KnownComputer[]>;
  /** The way to a file the build has put beside the app */
  helper(name: string): string;
  /** The address of the server that answers now, ws://.../client-ws */
  serverUrl(): Promise<string>;
  /** false: the code after the address does not fit */
  setServerUrl(url: string): Promise<boolean>;
  language(): Language;
  setLanguage(language: Language): void;
  usualUrl(): string;
  /** What stands after the # in the address of an encrypted server */
  serverCode(): string;
  /** Of the app */
  version: string;
  choices(): AppChoices;
  models(): Model[];
  localVoice(): Record<Gender, boolean>;
  samples: VoiceSamples;
  voices(gender: Gender): VoicesNow;
  /** A phrase in the voice of this sample, WAV in base64 */
  tryVoice(sample: string, mode: VoiceMode, onBusy: (what: VoiceBusy) => void): Promise<string | null>;
  installVoice(): Promise<string>;
  /** The samples are other ones now */
  onVoices(): void;
  chooseModel(): Promise<void>;
  chooseReadyModel(): Promise<void>;
  picture(): Promise<string | null>;
  shots(): Promise<string[] | null>;
  dressMenu(window: BrowserWindow): void;
  /** Where the character stands: the window opens beside it */
  character(): Electron.Rectangle | undefined;
  /** The server has taken the answers */
  onSaved(answers: ServerAnswers, app: AppChoices): Promise<void>;
  onVisibilityChange(open: boolean): void;
  /** The server is as new as the app again */
  onUpdated(): void;
}

export class SetupWindow {
  private deps: SetupWindowDeps;
  private win?: BrowserWindow;
  private installer: ServerInstaller;
  private chosen = false;
  /** A portrait is being drawn for this window and for nothing else */
  private drafting = false;

  constructor(deps: SetupWindowDeps) {
    this.deps = deps;
    this.installer = new ServerInstaller({
      bundle: deps.helper('server.tar.gz'),
      probe: deps.helper('probe.sh'),
      catalog: deps.helper('catalog.json'),
      language: () => deps.language(),
      onChange: (now) => { if (this.visible) this.win!.webContents.send('setup:installation', now); },
      connect: (address) => this.meetNew(address),
      updated: () => this.meetUpdated(),
    });
    ipcMain.handle('setup:find', () => this.deps.findServers());
    ipcMain.handle('setup:computers', () => this.deps.computers());
    ipcMain.handle('setup:look-at', (_e, address = '', user = '', password = '') => this.lookAt(address, user, password));
    ipcMain.on('setup:install', (_e, talk: string) => {
      void this.installer.install(this.installer.models().find(({ id }) => id === talk)?.id);
    });
    ipcMain.handle('setup:look-to-update', (_e, address = '', user = '', password = '') => this.lookToUpdate(address, user, password));
    ipcMain.on('setup:update', () => void this.installer.update());
    ipcMain.on('setup:stop', () => this.installer.stop());
    ipcMain.on('setup:forget', () => this.installer.forget());
    ipcMain.handle('setup:start', () => this.start());
    ipcMain.handle('setup:connect', (_e, address: string) => this.connect(address));
    ipcMain.on('setup:speak', (_e, language: unknown) => { if (isLanguage(language)) this.deps.setLanguage(language); });
    ipcMain.handle('setup:server-language', (_e, wish?: unknown) => this.ask('/setup/language', wish).catch(() => null));
    ipcMain.handle('setup:suggest', (_e, question: unknown) => this.ask('/setup/suggest', question)
      .catch(() => ({ forms: {}, latin: '', in_country: '' })));
    ipcMain.handle('setup:picture', () => this.deps.picture());
    ipcMain.handle('setup:shots', () => this.deps.shots());
    ipcMain.handle('setup:album', (_e, method: string, path: string, body?: unknown) => this.album(method, path, body));
    ipcMain.handle('setup:album-picture', async (_e, id: string) => {
      const res = /^\w+$/.test(id) && await this.request(`/pictures/${id}.png`, 'GET').catch(() => null);
      return res && res.ok ? `data:image/png;base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}` : '';
    });
    ipcMain.on('setup:dress', () => { if (this.win) this.deps.dressMenu(this.win); });
    ipcMain.on('setup:vroid-site', () => void shell.openExternal(VROID_SITE));
    ipcMain.handle('setup:choose-model', async () => {
      await this.deps.chooseModel();
      return this.deps.models();
    });
    ipcMain.handle('setup:ready-model', async () => {
      await this.deps.chooseReadyModel();
      return this.deps.models();
    });
    ipcMain.handle('setup:pick-text', () => this.pickText());
    const { samples } = deps;
    ipcMain.handle('setup:voices', (_e, gender: Gender) => deps.voices(gender));
    ipcMain.handle('setup:pick-voice', (_e, mode: VoiceMode) => this.pickVoice(mode));
    ipcMain.handle('setup:cut-voice', (_e, mode: VoiceMode, from: number) => samples.cut(mode, from));
    ipcMain.handle('setup:recording', (_e, mode: VoiceMode) => samples.sound(mode));
    ipcMain.handle('setup:try-voice', (_e, { mode, gender, from, words }: { mode: VoiceMode; gender: Gender; from: VoiceSource; words?: string }) => {
      const sample = samples.find(mode, from, deps.language(), gender);
      if (!sample) return null;
      if (from === 'recording') samples.write(mode, words ?? '');
      return deps.tryVoice(sample, mode, (what) => { if (this.visible) this.win!.webContents.send('setup:voice-busy', what); });
    });
    ipcMain.handle('setup:install-voice', () => deps.installVoice());
    ipcMain.handle('setup:save', (_e, answers: { server: ServerAnswers; app: AppChoices; voices: VoiceWishes }) => this.save(answers));
    ipcMain.on('setup:close', () => this.close());
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed());
  }

  /** Forms of a name, for the voice on the Mac */
  async forms(name: string): Promise<string[]> {
    const { forms } = await this.ask('/setup/suggest', { name }) as { forms: Record<string, string> };
    return Object.values(forms);
  }

  /** The server can draw her, but not as she looks now */
  async needsPortrait(): Promise<boolean> {
    const [model] = this.deps.models();
    if (this.visible || !model || !this.deps.welcomed()) return false;
    const album = await this.ask('/pictures').catch(() => null) as AlbumState | null;
    return Boolean(album?.installed && album.model !== modelId(model));
  }

  /** The descriptions are of the person's character: they are not written into the log */
  private async album(method: string, path: string, body?: unknown): Promise<{ status: number; data: object }> {
    if (!/^(?:|describe|again|accept|forget|cancel|outfits(?:\/\d+)?)$/.test(path) || !['GET', 'POST', 'DELETE'].includes(method)) return { status: 0, data: {} };
    this.drafting = path === 'again' || (this.drafting && path !== 'cancel');
    try {
      const res = await this.request(path ? `/pictures/${path}` : '/pictures', method, body, method === 'GET' ? ANSWER_MS : DRAW_MS);
      return { status: res.status, data: res.ok ? await res.json() as object : {} };
    } catch {
      return { status: 0, data: {} };
    } finally {
      if (path === 'again') this.drafting = false;
    }
  }

  /** step: opens at once at this step if everything is set up already */
  show(step = '') {
    if (this.win && !this.win.isDestroyed()) {
      this.win.show();
      this.win.focus();
      return;
    }
    const win = new BrowserWindow({
      ...this.place(),
      minWidth: 780,
      minHeight: 560,
      title: t('setup.window'),
      ...(LINUX ? {} : { titleBarStyle: 'hiddenInset' as const }),
      backgroundColor: '#0c1017',
      fullscreenable: false,
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/setup.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.once('ready-to-show', () => {
      win.show();
      win.focus();
    });
    win.on('closed', () => {
      if (this.win === win) this.win = undefined;
      this.deps.samples.drop();
      if (this.drafting) void this.album('POST', 'cancel');
      this.deps.onVisibilityChange(false);
    });
    this.win = win;
    void win.loadFile(join(__dirname, '../renderer/setup.html'), step ? { hash: step } : {});
    this.deps.onVisibilityChange(true);
  }

  close() {
    this.win?.close();
  }

  quit() {
    this.installer.close();
  }

  private async connect(address: string): Promise<SetupStart | null> {
    if (!await this.deps.setServerUrl(address)) return null;
    this.chosen = true;
    return this.start();
  }

  /** The address as the server itself names it */
  private async meet(said: string): Promise<SetupStart | null> {
    const address = serverAddress(said);
    const start = address ? await this.connect(address) : null;
    return start?.server ? start : null;
  }

  private async meetNew(said: string): Promise<boolean> {
    for (let left = NEW_SERVER_TRIES; left > 0; left--) {
      if (await this.meet(said)) return true;
      await new Promise((later) => { setTimeout(later, 2000); });
    }
    return false;
  }

  private async meetUpdated(): Promise<boolean> {
    for (let left = NEW_SERVER_TRIES; left > 0; left--) {
      const server = await this.ask('/setup').catch(() => null) as ServerSetup | null;
      if (server && !this.age(server)) {
        this.deps.onUpdated();
        return true;
      }
      await new Promise((later) => { setTimeout(later, 2000); });
    }
    return false;
  }

  private age({ version = '', installed = 'app' }: ServerSetup, url = this.deps.usualUrl()): OldServer | null {
    if (!isOlder(version, this.deps.version)) return null;
    return { from: version, to: this.deps.version, by: installed, host: isThisMac(url) ? '' : new URL(url).hostname };
  }

  /** The server in use, if it is older than this app. undefined: it does not answer */
  async oldServer(): Promise<OldServer | null | undefined> {
    const server = await this.ask('/setup').catch(() => undefined) as ServerSetup | undefined;
    return server && this.age(server);
  }

  /** Nothing is changed there, and the app stays with the server it has */
  private async lookToUpdate(address: string, user: string, password: string): Promise<{ problem: Problem } | { needsPassword: boolean }> {
    const target = address ? targetOf(address, user, password) : undefined;
    if (address && !target) return { problem: 'no-host' };
    const computer = await this.installer.lookAt(target, password);
    const problem = typeof computer === 'string' ? computer : this.installer.whyNotUpdate(this.deps.serverCode());
    return problem ? { problem } : { needsPassword: this.installer.needsPassword };
  }

  private async lookAt(address: string, user: string, password: string): Promise<Looked> {
    const target = address ? targetOf(address, user, password) : undefined;
    if (address && !target) return { problem: 'no-host' };
    const computer = await this.installer.lookAt(target, password);
    if (typeof computer === 'string') return { problem: computer };
    const start = computer.address ? await this.meet(computer.address) : null;
    if (!start && !this.installer.own) return { problem: 'silent' };
    const models = this.installer.models();
    if (!start && !computer.problem && !models.some((model) => spaceFor(model, computer) <= computer.freeGb)) computer.problem = 'no-space';
    return { computer: { ...computer, address: '' }, models, start };
  }

  /** In the middle, but not behind the character: she stands above all windows */
  private place(): Electron.Rectangle {
    const her = this.deps.character();
    const area = (her ? screen.getDisplayMatching(her) : screen.getPrimaryDisplay()).workArea;
    const width = Math.min(WIDTH, area.width - 40);
    const height = Math.min(HEIGHT, area.height - 40);
    const y = Math.round(area.y + (area.height - height) / 2);
    let x = Math.round(area.x + (area.width - width) / 2);
    if (her && x < her.x + her.width && her.x < x + width) {
      const left = her.x - width - 16;
      const right = her.x + her.width + 16;
      if (left >= area.x) x = left;
      else if (right + width <= area.x + area.width) x = right;
    }
    return { x, y, width, height };
  }

  private async start(): Promise<SetupStart> {
    const known = this.chosen || this.deps.welcomed();
    const server = !known ? null : await this.ask('/setup').catch((e) => {
      debugLog.log('system', 'setup_no_server', { level: 'warn', msg: e instanceof Error ? e.message : String(e) });
      return null;
    }) as ServerSetup | null;
    return {
      server,
      address: known ? this.deps.usualUrl() : '',
      old: server && this.age(server),
      installation: this.installer.now ?? null,
      app: this.deps.choices(),
      models: this.deps.models(),
      localVoice: this.deps.localVoice(),
    };
  }

  private async save({ server, app, voices }: { server: ServerAnswers; app: AppChoices; voices: VoiceWishes }): Promise<SetupResult> {
    try {
      await this.ask('/setup', server, SAVE_MS);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      debugLog.log('system', 'setup_not_saved', { level: 'error', msg: error });
      return { ok: false, error };
    }
    try { // before the window closes: that throws the recordings away
      if (this.deps.samples.keep(voices, this.deps.language(), server.character.gender || 'female')) this.deps.onVoices();
    } catch (e) {
      debugLog.log('tts', 'voices_not_saved', { level: 'error', msg: String(e) });
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    this.close(); // first: while it is open the character is silent
    await this.deps.onSaved(server, app);
    return { ok: true };
  }

  /** The answers of the person are not written into the log, whatever happens */
  private async ask(path: string, body?: unknown, limitMs = ANSWER_MS): Promise<unknown> {
    const res = await this.request(path, body ? 'POST' : 'GET', body, limitMs);
    if (!res.ok) throw new Error(`${res.status}`);
    return res.json();
  }

  private async request(path: string, method: string, body?: unknown, limitMs = ANSWER_MS): Promise<Response> {
    const url = new URL(path, (await this.deps.serverUrl()).replace(/^ws/, 'http'));
    return net.fetch(url.href, { // not the one of Node: only this one knows the certificate of the server
      method,
      headers: { 'X-Ledgewick-App': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(limitMs),
    });
  }

  private async pickVoice(mode: VoiceMode) {
    const { filePaths } = await dialog.showOpenDialog(this.win!, {
      title: t('setup.voice.pick'),
      filters: [{ name: t('setup.voice.files'), extensions: VOICE_FILES }],
      properties: ['openFile'],
    });
    return filePaths[0] ? this.deps.samples.take(mode, filePaths[0]) : null;
  }

  private async pickText(): Promise<string | null> {
    const { filePaths } = await dialog.showOpenDialog(this.win!, {
      title: t('setup.character.file'),
      filters: [{ name: 'Markdown', extensions: ['md', 'txt'] }],
      properties: ['openFile'],
    });
    if (!filePaths[0]) return null;
    const bytes = await readFile(filePaths[0]);
    return bytes.length > MAX_TEXT_BYTES ? null : bytes.toString('utf8').trim();
  }
}
