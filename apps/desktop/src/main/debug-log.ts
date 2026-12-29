/**
 * The client's journal: JSONL on disk and a shared buffer of events for the Live Inspector.
 * Contents of letters, pages, messages and files never reach the disk: they travel in the `live` field and are seen
 * only in the window.
 */

import { appendFileSync, chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { newTraceId, sanitizeDebugString, sanitizeDebugValue } from '../debug-sanitize.ts';
import type { DebugCategory, DebugEvent, DebugEventInput, DebugLevel } from '../settings.ts';

const KEEP_MS = 7 * 86_400_000;
const MAX_RING = 1000;

type Listener = (ev: DebugEvent) => void;

const today = () => new Date().toISOString().slice(0, 10);

class DebugLogger {
  logsDir = '';
  private enabled = false;
  private muted = false;
  private ring: DebugEvent[] = [];
  private listeners = new Set<Listener>();
  private prunedOn = '';

  /** Before this call events stay only in memory */
  open(logsDir: string) {
    this.logsDir = logsDir;
    this.prune();
  }

  get currentLogFile(): string {
    return join(this.logsDir, `client-${today()}.jsonl`);
  }

  setEnabled(enabled: boolean) {
    this.enabled = enabled;
  }

  /** Silences the disk and the buffer completely during an incognito session */
  setMuted(muted: boolean) {
    this.muted = muted;
  }

  getEvents(): DebugEvent[] {
    return [...this.ring];
  }

  clearBuffer() {
    this.ring = [];
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Takes an event of the client or the server (the server writes its own ones itself, here they are only buffered) */
  record(input: DebugEventInput): DebugEvent | null {
    if (this.muted) return null;
    const level: DebugLevel = input.level ?? 'info';
    // Without detailed logs only errors and bug markers are kept
    if (!this.enabled && level !== 'error' && input.cat !== 'bug') return null;

    const written: DebugEvent = {
      ts: input.ts || new Date().toISOString(),
      side: input.side ?? 'client',
      cat: input.cat,
      event: input.event,
      level,
      ...(input.traceId ? { traceId: input.traceId } : {}),
      ...(typeof input.ms === 'number' && Number.isFinite(input.ms) ? { ms: Math.round(input.ms * 10) / 10 } : {}),
      ...(input.msg ? { msg: sanitizeDebugString(input.msg, 500) } : {}),
      ...(input.data !== undefined ? { data: sanitizeDebugValue(input.data) } : {}),
    };
    const shown = input.live
      ? { ...written, data: { ...(written.data as object | undefined), ...(sanitizeDebugValue(input.live) as object) } }
      : written;

    this.ring.push(shown);
    if (this.ring.length > MAX_RING) this.ring.splice(0, this.ring.length - MAX_RING);
    for (const listener of this.listeners) {
      try {
        listener(shown);
      } catch {
        // the inspector window must not get in the way
      }
    }
    if (written.side === 'client') this.write(written);
    return shown;
  }

  log(cat: DebugCategory, event: string, rest: Omit<DebugEventInput, 'cat' | 'event' | 'side' | 'ts'> = {}): DebugEvent | null {
    return this.record({ side: 'client', cat, event, ...rest });
  }

  markBug(note: string, stateSnapshot: Record<string, unknown>): { traceId: string; event: DebugEvent | null } {
    const traceId = newTraceId('bug');
    const event = this.log('bug', 'bug_mark', {
      level: 'warn',
      traceId,
      msg: note ? `BUG MARK: ${note}` : 'BUG MARK (client snapshot)',
      data: { note, ...stateSnapshot },
    });
    return { traceId, event };
  }

  recentLines(minutes: number): DebugEvent[] {
    const cutoff = Date.now() - Math.max(1, minutes) * 60_000;
    return this.ring.filter((ev) => Date.parse(ev.ts) >= cutoff);
  }

  /** Once a day removes old journals and snapshots, even if detailed logs were switched off long ago */
  private prune() {
    if (this.prunedOn === today()) return;
    this.prunedOn = today();
    try {
      mkdirSync(this.logsDir, { recursive: true });
      chmodSync(this.logsDir, 0o700);
      for (const name of readdirSync(this.logsDir)) {
        if (!/^(client|snapshot)-.*\.jsonl?$/.test(name)) continue;
        const file = join(this.logsDir, name);
        if (Date.now() - statSync(file).mtimeMs > KEEP_MS) unlinkSync(file);
        else chmodSync(file, 0o600);
      }
    } catch {
      // we can live without the cleanup
    }
  }

  private write(ev: DebugEvent) {
    if (!this.logsDir) return;
    this.prune();
    try {
      appendFileSync(this.currentLogFile, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
    } catch {
      // the journal must not crash the app
    }
  }
}

export const debugLog = new DebugLogger();
