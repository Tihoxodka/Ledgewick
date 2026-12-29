/** The screen of Linux with Wayland: a program there sees neither the picture nor the pointer over other windows, native/linux/screen asks
 *  the desktop itself. On X11 Electron can do both. */
import { BrowserWindow, dialog, type Display, type NativeImage, nativeImage, screen } from 'electron';
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { ScreenHelper } from './screen-helper';
import { LINUX } from './system';

export const SCREEN_BY_HELPER = LINUX && (process.env.XDG_SESSION_TYPE === 'wayland' || Boolean(process.env.WAYLAND_DISPLAY));

export async function pictureOfScreen(helper: ScreenHelper, { bounds }: Display, width: number): Promise<NativeImage | null> {
  const all = screen.getAllDisplays().map((one) => one.bounds);
  const [x, y] = [Math.min(...all.map((b) => b.x)), Math.min(...all.map((b) => b.y))];
  const whole = [x, y, Math.max(...all.map((b) => b.x + b.width)) - x, Math.max(...all.map((b) => b.y + b.height)) - y];
  process.env.LEDGEWICK_DESKTOP = JSON.stringify(whole); // tells the scale of the picture
  const jpeg = await helper.run(['shot', JSON.stringify([bounds.x, bounds.y, bounds.width, bounds.height]), String(Math.round(width))]);
  const image = nativeImage.createFromBuffer(Buffer.from(jpeg, 'base64'));
  return image.isEmpty() ? null : image;
}

/** A question of the system would open under her and the chat, which stand above everything. Until it is answered the chat steps back and she
 *  is hidden: no desktop manages the place of a window that takes no keyboard, so hers cannot go lower */
export function dialogsOnTop() {
  let open = 0;
  let back: (() => void)[] = [];
  const stepBack = (one: BrowserWindow): (() => void)[] => {
    if (!one.isFocusable()) {
      if (!one.isVisible()) return [];
      one.hide();
      return [() => one.showInactive()];
    }
    if (!one.isAlwaysOnTop()) return [];
    one.setAlwaysOnTop(false);
    return [() => one.setAlwaysOnTop(true, 'floating')];
  };
  const inFront = <A extends unknown[], R>(show: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    if (!open++) back = BrowserWindow.getAllWindows().flatMap((one) => stepBack(one).map((undo) => () => { if (!one.isDestroyed()) undo(); }));
    try {
      return await show(...args);
    } finally {
      if (!--open) for (const undo of back) undo();
    }
  };
  dialog.showMessageBox = inFront(dialog.showMessageBox.bind(dialog)) as typeof dialog.showMessageBox;
  dialog.showOpenDialog = inFront(dialog.showOpenDialog.bind(dialog)) as typeof dialog.showOpenDialog;
}

export class Pointer {
  at?: { x: number; y: number };
  /** This desktop does not tell where the pointer is: Electron knows it only over our own windows */
  unknown = false;
  private movedAt = Date.now();
  private child: ChildProcess;

  constructor(program: string, onUnknown: () => void) {
    this.child = spawn(program, ['cursor'], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child.stdin!.on('error', () => {}); // exit will tell
    const lost = () => {
      if (this.unknown) return;
      this.unknown = true;
      this.at = undefined;
      onUnknown();
    };
    this.child.on('error', lost);
    this.child.on('exit', lost);
    createInterface({ input: this.child.stdout! }).on('line', (line) => {
      const [x, y] = line.split(' ').map(Number);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return lost();
      this.at = { x, y };
      this.movedAt = Date.now();
    });
  }

  /** XWayland knows only what happens in its own windows, so the person would seem to be away */
  get idleSeconds(): number {
    return this.unknown ? Infinity : (Date.now() - this.movedAt) / 1000;
  }

  stop() {
    this.child.removeAllListeners('exit');
    this.child.stdin!.end();
  }
}
