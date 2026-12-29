/** A small floating chat window with the history and a switch of the talk modes. */
import { BrowserWindow, ipcMain, screen } from 'electron';
import { join } from 'node:path';
import { ChatHistory } from '../chat-history';
import type { Pictures } from './pictures';
import type { CharacterName, ChatBounds, ChatEvent, ChatSnapshot, Mode, TalkMode } from '../settings';

const DEFAULT_WIDTH = 400;
const DEFAULT_HEIGHT = 580;
const MIN_WIDTH = 310;
const MIN_HEIGHT = 280;
const MAX_WIDTH = 680;
const MAX_HEIGHT = 860;

export interface ChatWindowDeps {
  getSettings(): { talkMode: TalkMode; quiet: boolean; mode: Mode; character: CharacterName; chatBounds: ChatBounds | null };
  getAnchor(): { x: number; y: number; width: number; height: number } | undefined;
  onSend(text: string): void;
  onInterrupt(): void;
  onTalkMode(mode: TalkMode): void;
  onQuiet(quiet: boolean): void;
  onBoundsChange(bounds: ChatBounds): void;
  onVisibilityChange(): void;
  pictures: Pictures;
}

function clampBounds(bounds: ChatBounds): ChatBounds {
  const width = Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, bounds.width)));
  const height = Math.round(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, bounds.height)));
  const area = screen.getDisplayNearestPoint({
    x: bounds.x + width / 2,
    y: bounds.y + height / 2,
  }).workArea;
  const x = Math.round(Math.max(area.x + 8, Math.min(bounds.x, area.x + area.width - width - 8)));
  const y = Math.round(Math.max(area.y + 8, Math.min(bounds.y, area.y + area.height - height - 8)));
  return { x, y, width, height };
}

function defaultBounds(anchor?: { x: number; y: number; width: number; height: number }): ChatBounds {
  const area = anchor
    ? screen.getDisplayNearestPoint({ x: anchor.x + anchor.width / 2, y: anchor.y + anchor.height / 2 }).workArea
    : screen.getPrimaryDisplay().workArea;
  let x = area.x + area.width - DEFAULT_WIDTH - 24;
  let y = area.y + area.height - DEFAULT_HEIGHT - 24;
  if (anchor) {
    const leftX = anchor.x - DEFAULT_WIDTH - 14;
    const rightX = anchor.x + anchor.width + 14;
    x = leftX >= area.x + 12 ? leftX : rightX;
    y = anchor.y + anchor.height - DEFAULT_HEIGHT - 16;
  }
  return clampBounds({ x, y, width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT });
}

export class ChatWindow {
  private deps: ChatWindowDeps;
  private history = new ChatHistory();
  private win?: BrowserWindow;
  private state = 'offline';
  private working = '';
  private incognito = false;
  private face = '';
  private quitting = false;
  private saveTimer?: NodeJS.Timeout;

  constructor(deps: ChatWindowDeps) {
    this.deps = deps;
    this.registerIpc();
  }

  private registerIpc() {
    ipcMain.handle('chat:snapshot', () => this.snapshot());
    ipcMain.handle('chat:face', () => this.face);
    ipcMain.handle('chat:picture', (_e, id: string) => {
      const picture = this.history.picture(id);
      return picture ? `data:image/png;base64,${picture.png}` : '';
    });
    const { pictures } = this.deps;
    ipcMain.on('chat:picture-open', (_e, id: string) => {
      const picture = this.history.picture(id);
      if (picture) pictures.open(id, picture, this.win);
    });
    ipcMain.on('chat:picture-save', (_e, id: string) => {
      const picture = this.history.picture(id);
      if (picture) void pictures.save(picture, this.win);
    });
    ipcMain.on('chat:picture-copy', (_e, id: string) => {
      const picture = this.history.picture(id);
      if (picture) pictures.copy(picture);
    });
    ipcMain.on('chat:send', (_e, raw: unknown) => {
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (!text) return;
      const { quiet } = this.deps.getSettings();
      if (quiet || this.state === 'offline') return;
      this.history.addUser(text);
      this.broadcast();
      this.deps.onSend(text);
    });
    ipcMain.on('chat:interrupt', () => this.deps.onInterrupt());
    ipcMain.on('chat:talk-mode', (_e, mode: TalkMode) => {
      if (mode === 'voice' || mode === 'text_voice' || mode === 'text') {
        this.deps.onTalkMode(mode);
      }
    });
    ipcMain.on('chat:quiet', (_e, quiet: boolean) => this.deps.onQuiet(Boolean(quiet)));
    ipcMain.on('chat:clear', () => {
      this.history.clear();
      this.broadcast();
    });
    ipcMain.on('chat:hide', () => this.hide());
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  snapshot(): ChatSnapshot {
    const { talkMode, quiet, mode, character } = this.deps.getSettings();
    return {
      character,
      messages: this.history.messages,
      talkMode,
      quiet,
      mode,
      state: this.state,
      working: this.working,
      incognito: this.incognito,
    };
  }

  handleEvent(event: ChatEvent) {
    switch (event.type) {
      case 'user':
        this.history.addUser(event.text);
        break;
      case 'assistant-chunk':
        this.history.appendAssistantChunk(event.text, event.emotion);
        break;
      case 'assistant-done':
        this.history.finishAssistant();
        break;
      case 'system':
        this.history.addSystem(event.text);
        break;
      case 'picture':
        if (event.incognito && !this.incognito) return; // drawn for a talk that is over
        this.history.addPicture(event.picture);
        if (!event.incognito && !this.incognito) this.deps.pictures.keep(event.picture);
        this.show(false); // the person may be talking with the window closed
        break;
      case 'state':
        this.state = event.state;
        if (event.working !== undefined) this.working = event.working;
        if (event.state === 'offline') this.working = '';
        break;
    }
    this.broadcast();
  }

  notifySettings() {
    this.broadcast();
  }

  /** Apart from the snapshot, which goes to the window with every word */
  setFace(picture: unknown) {
    this.face = typeof picture === 'string' && picture.startsWith('data:image/png;base64,') ? picture : '';
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('chat:face', this.face);
  }

  setIncognito(on: boolean) {
    if (on !== this.incognito) this.deps.pictures.close();
    this.incognito = on;
    if (on) this.history.beginIncognito();
    else this.history.endIncognito();
    this.broadcast();
  }

  private broadcast() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('chat:snapshot', this.snapshot());
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const saved = this.deps.getSettings().chatBounds;
    const bounds = saved ? clampBounds(saved) : defaultBounds(this.deps.getAnchor());
    const win = new BrowserWindow({
      ...bounds,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      maxWidth: MAX_WIDTH,
      maxHeight: MAX_HEIGHT,
      frame: false,
      transparent: true,
      hasShadow: true,
      resizable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/chat.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());

    const scheduleSave = () => {
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => {
        if (!win.isDestroyed()) this.deps.onBoundsChange(win.getBounds());
      }, 250);
    };
    win.on('move', scheduleSave);
    win.on('resize', scheduleSave);
    win.on('close', (e) => {
      if (this.quitting) return;
      e.preventDefault();
      this.hide();
    });
    win.on('show', () => this.deps.onVisibilityChange());
    win.on('hide', () => this.deps.onVisibilityChange());
    win.on('closed', () => {
      clearTimeout(this.saveTimer);
      if (this.win === win) this.win = undefined;
      this.deps.onVisibilityChange();
    });

    this.win = win;
    void win.loadFile(join(__dirname, '../renderer/chat.html'));
    return win;
  }

  show(focus = true) {
    const win = this.ensureWindow();
    const reveal = () => {
      if (win.isDestroyed()) return;
      if (focus) {
        win.show();
        win.focus();
        win.webContents.send('chat:focus');
      } else {
        win.showInactive();
      }
      this.broadcast();
    };
    if (win.webContents.isLoading()) {
      win.once('ready-to-show', reveal);
    } else {
      reveal();
    }
  }

  hide() {
    if (this.win && !this.win.isDestroyed() && this.win.isVisible()) {
      this.win.hide();
    }
  }

  toggle() {
    if (this.visible && this.win?.isFocused()) {
      this.hide();
    } else {
      this.show(true);
    }
  }

  prepareQuit() {
    this.quitting = true;
  }

  destroy() {
    this.quitting = true;
    clearTimeout(this.saveTimer);
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = undefined;
  }
}
