/**
 * "Watch together": the system sound and frames without windows of call apps, through the audio_capture helper
 * (ScreenCaptureKit).
 */
import type { Display, NativeImage } from 'electron';
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { sanitizeWatchAppContext, type WatchChunk } from '../settings.ts';
import { debugLog } from './debug-log.ts';

const SHOT_WAIT_MS = 1500;
/** How long the last frame is still good if a new one failed */
const SHOT_FRESH_MS = 15_000;
const FRAME_WIDTH = 1152;

interface Deps {
  program: string;
  /** The screen the character stands on */
  display(): Display;
  frontTitle(): Promise<{ app: string; title: string }>;
  capture(display: Display, width: number): Promise<NativeImage | null>;
  onChunk(chunk: WatchChunk): void;
  onNoPermission(): void;
}

const dataUrl = (jpegBase64: string) => (jpegBase64.startsWith('data:') ? jpegBase64 : `data:image/jpeg;base64,${jpegBase64}`);
const filled = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const tenths = (v: number) => Math.round(v * 10) / 10;

export class WatchCapture {
  private deps: Deps;
  private child?: ChildProcess;
  private lastApp?: { app: string; title: string };
  private lastShot?: { jpeg: Buffer; at: number };
  private shotId = 0;
  private waiting = new Map<string, (jpeg: Buffer | null) => void>();

  constructor(deps: Deps) {
    this.deps = deps;
  }

  get running() {
    return this.child !== undefined;
  }

  start() {
    if (this.child) return;
    const child = spawn(this.deps.program, ['--display-id', String(this.deps.display().id)], { stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    child.stdin.on('error', () => {}); // exit will tell
    child.on('error', (e) => {
      console.error('Capturing the system sound did not start:', e);
      debugLog.log('watch', 'audio_capture_error', { level: 'error', msg: String(e) });
    });
    child.on('exit', (code) => {
      if (this.child !== child) return;
      if (code) debugLog.log('watch', 'audio_capture_exit', { level: 'warn', msg: `code=${code}` });
      this.child = undefined;
      this.forgetShots();
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      let message: any;
      try { message = JSON.parse(line); } catch { return; }
      void this.handle(message, child);
    });
  }

  stop() {
    this.forgetShots();
    this.lastApp = undefined;
    this.lastShot = undefined;
    this.child?.stdin?.end();
    this.child = undefined;
  }

  /** A frame right now; if it failed, a recent one */
  async shot(width: number, quality: number): Promise<Buffer | null> {
    const { child } = this;
    if (!child?.stdin?.writable) return null;
    const id = String(++this.shotId);
    const fresh = await new Promise<Buffer | null>((resolve) => {
      const timer = setTimeout(() => done(null), SHOT_WAIT_MS);
      const done = (jpeg: Buffer | null) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(jpeg);
      };
      this.waiting.set(id, done);
      child.stdin!.write(`shot ${id} ${width} ${quality}\n`);
    });
    if (fresh) return fresh;
    return this.lastShot && Date.now() - this.lastShot.at < SHOT_FRESH_MS ? this.lastShot.jpeg : null;
  }

  private forgetShots() {
    for (const done of [...this.waiting.values()]) done(null);
  }

  private remember(jpeg: Buffer) {
    this.lastShot = { jpeg, at: Date.now() };
  }

  private async handle(m: any, child: ChildProcess) {
    if (typeof m.shotId === 'string') {
      const jpeg = filled(m.image) ? Buffer.from(m.image, 'base64') : null;
      if (jpeg && this.waiting.has(m.shotId)) this.remember(jpeg);
      this.waiting.get(m.shotId)?.(jpeg);
    } else if (m.ready || m.format) {
      debugLog.log('watch', 'audio_capture_ready', { level: 'debug', data: m });
    } else if (Array.isArray(m.excluded)) {
      debugLog.log('watch', 'audio_capture_excluded', {
        level: 'debug',
        msg: m.excluded.length ? `left out: ${m.excluded.join(', ')}` : 'no call apps to leave out',
        data: m,
      });
    } else if (m.error) {
      console.error('audio_capture:', m.error, m.detail);
      debugLog.log('watch', 'audio_capture_msg_error', { level: 'error', msg: `${m.error}: ${m.detail ?? ''}`, data: m });
      if (m.error === 'permission') this.deps.onNoPermission();
    } else if (m.silent) {
      this.deps.onChunk({ silent: true });
    } else if (typeof m.pcm16 === 'string') {
      await this.chunk(m, child);
    }
  }

  private async chunk(m: any, child: ChildProcess) {
    const front = await this.deps.frontTitle();
    if (this.child !== child) return;
    const context = sanitizeWatchAppContext(front, this.lastApp);
    this.lastApp = context.nextAllowed;
    let image: string | undefined;
    if (filled(m.image)) {
      image = dataUrl(m.image);
      this.remember(Buffer.from(m.image, 'base64'));
    } else if (!context.ignored) {
      const picture = await this.deps.capture(this.deps.display(), FRAME_WIDTH).catch(() => null);
      if (this.child !== child) return;
      if (picture) image = dataUrl(picture.toJPEG(68).toBase64());
    }
    const frames = (Array.isArray(m.frames) ? m.frames : [])
      .filter((f: any) => filled(f?.image))
      .slice(-3)
      .map((f: any) => ({ dtSec: typeof f.dtSec === 'number' ? Math.max(0, tenths(f.dtSec)) : 0, image: dataUrl(f.image) }));
    this.deps.onChunk({
      pcm16: m.pcm16,
      durationSec: typeof m.durationSec === 'number' ? tenths(m.durationSec) : 8,
      image,
      frames: frames.length ? frames : undefined,
      app: context.app,
      title: context.title,
    });
  }
}
