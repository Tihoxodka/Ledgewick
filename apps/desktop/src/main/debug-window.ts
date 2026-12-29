/** The Live Inspector window: the joint stream of client and server events in real time. */

import { BrowserWindow, clipboard, ipcMain, screen, shell } from 'electron';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import type { ChatBounds, DebugEvent, DebugStateSnapshot, MacToolResult } from '../settings';
import { debugLog } from './debug-log';
import { LINUX } from './system';

const DEFAULT_WIDTH = 860;
const DEFAULT_HEIGHT = 600;
const MIN_WIDTH = 560;
const MIN_HEIGHT = 380;

export interface DebugWindowDeps {
  getState(): Omit<DebugStateSnapshot, 'events'>;
  getBounds(): ChatBounds | null;
  onBoundsChange(bounds: ChatBounds): void;
  onSetDebugMode(enabled: boolean): void;
  onMarkBug(note: string): string;
  onRunTool(tool: string, args: Record<string, unknown>): Promise<MacToolResult>;
  onVisibilityChange(): void;
}

function clampBounds(bounds: ChatBounds): ChatBounds {
  const width = Math.round(Math.max(MIN_WIDTH, Math.min(1600, bounds.width)));
  const height = Math.round(Math.max(MIN_HEIGHT, Math.min(1200, bounds.height)));
  const area = screen.getDisplayNearestPoint({
    x: bounds.x + width / 2,
    y: bounds.y + height / 2,
  }).workArea;
  const x = Math.round(Math.max(area.x + 8, Math.min(bounds.x, area.x + area.width - width - 8)));
  const y = Math.round(Math.max(area.y + 8, Math.min(bounds.y, area.y + area.height - height - 8)));
  return { x, y, width, height };
}

function defaultBounds(): ChatBounds {
  const area = screen.getPrimaryDisplay().workArea;
  return clampBounds({
    x: area.x + Math.round((area.width - DEFAULT_WIDTH) / 2),
    y: area.y + Math.round((area.height - DEFAULT_HEIGHT) / 2),
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
  });
}

export class DebugWindow {
  private deps: DebugWindowDeps;
  private win?: BrowserWindow;
  private quitting = false;
  private saveTimer?: NodeJS.Timeout;
  private unsub?: () => void;

  constructor(deps: DebugWindowDeps) {
    this.deps = deps;
    this.registerIpc();
    this.unsub = debugLog.subscribe((ev) => this.pushEvent(ev));
  }

  private registerIpc() {
    ipcMain.handle('debug:snapshot', (): DebugStateSnapshot => ({
      ...this.deps.getState(),
      events: debugLog.getEvents(),
    }));
    ipcMain.on('debug:set-mode', (_e, enabled: unknown) => {
      this.deps.onSetDebugMode(Boolean(enabled));
    });
    ipcMain.handle('debug:mark-bug', (_e, note: unknown) => {
      const clean = typeof note === 'string' ? note.trim() : '';
      return this.deps.onMarkBug(clean);
    });
    ipcMain.on('debug:clear', () => {
      debugLog.clearBuffer();
    });
    ipcMain.handle('debug:copy-recent', (_e, minutes: unknown) => {
      const mins = typeof minutes === 'number' && Number.isFinite(minutes) ? minutes : 5;
      const lines = debugLog.recentLines(mins);
      const text = lines.map((ev) => JSON.stringify(ev)).join('\n');
      clipboard.writeText(text);
      return lines.length;
    });
    ipcMain.on('debug:open-logs', () => {
      void shell.openPath(debugLog.logsDir);
    });
    ipcMain.handle('debug:run-tool', (_e, tool: unknown, args: unknown) => {
      if (typeof tool !== 'string' || !tool.trim()) {
        return { ok: false, error: t('error.no-tool-name') };
      }
      const safeArgs = (args && typeof args === 'object' && !Array.isArray(args))
        ? (args as Record<string, unknown>)
        : {};
      return this.deps.onRunTool(tool.trim(), safeArgs);
    });
    ipcMain.on('debug:hide', () => this.hide());
  }

  get visible(): boolean {
    return Boolean(this.win && !this.win.isDestroyed() && this.win.isVisible());
  }

  private pushEvent(ev: DebugEvent) {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('debug:event', ev);
    }
  }

  notifyState() {
    if (this.win && !this.win.isDestroyed()) {
      this.win.webContents.send('debug:state', this.deps.getState());
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win;
    const saved = this.deps.getBounds();
    const bounds = saved ? clampBounds(saved) : defaultBounds();
    const win = new BrowserWindow({
      ...bounds,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      title: 'Ledgewick — Live Inspector',
      ...(LINUX ? {} : { titleBarStyle: 'hiddenInset' as const }),
      backgroundColor: '#0c1017',
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/debug.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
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
    void win.loadFile(join(__dirname, '../renderer/debug.html'));
    return win;
  }

  show() {
    const win = this.ensureWindow();
    const reveal = () => {
      if (win.isDestroyed()) return;
      win.show();
      win.focus();
      this.notifyState();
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
    if (this.visible && this.win?.isFocused()) this.hide();
    else this.show();
  }

  prepareQuit() {
    this.quitting = true;
  }

  destroy() {
    this.quitting = true;
    clearTimeout(this.saveTimer);
    this.unsub?.();
    this.unsub = undefined;
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = undefined;
  }
}
