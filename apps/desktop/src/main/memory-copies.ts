/** Copies of the memory of the server on this Mac: the server makes one every night, but on the same disk as the memory. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { debugLog } from './debug-log.ts';

const KEEP = 7;
const NAME = /^ledgewick-(\d{4}-\d\d-\d\d)\.tar\.gz$/;
const DOWNLOAD_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

interface Options {
  folder: string;
  /** From the server in use now */
  get(path: string, signal: AbortSignal): Promise<Response>;
  onChange(): void;
}

export class MemoryCopies {
  private options: Options;
  private taking?: Promise<void>;

  constructor(options: Options) {
    this.options = options;
  }

  /** The days there is a copy of, the last one at the end */
  days(): string[] {
    if (!existsSync(this.options.folder)) return [];
    return readdirSync(this.options.folder).flatMap((name) => NAME.exec(name)?.[1] ?? []).sort();
  }

  /** Brings the newest copy if it is not here yet. A failure is no trouble for the person: the next connection tries again */
  take(): Promise<void> {
    this.taking ??= this.bring()
      .catch((e) => { debugLog.log('system', 'memory_copy_failed', { level: 'warn', msg: String(e) }); })
      .finally(() => { this.taking = undefined; });
    return this.taking;
  }

  private async bring() {
    const signal = AbortSignal.timeout(DOWNLOAD_MS);
    const about = await this.options.get('/copies', signal);
    if (about.status === 404) return; // an older server
    if (!about.ok) throw new Error(`The server says ${about.status}`);
    const { name, sha256 } = await about.json() as { name?: string; sha256?: string };
    if (!name) return;
    if (!NAME.test(name)) throw new Error('The server names no copy'); // nothing may lead out of the folder
    const path = join(this.options.folder, name);
    if (!existsSync(path)) {
      const res = await this.options.get(`/copies/${name}`, signal);
      if (!res.ok) throw new Error(`The server says ${res.status}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) throw new Error('The copy has not come whole');
      mkdirSync(this.options.folder, { recursive: true, mode: 0o700 });
      const part = `${path}.part`;
      rmSync(part, { force: true });
      writeFileSync(part, bytes, { mode: 0o600 });
      renameSync(part, path);
      debugLog.log('system', 'memory_copied', { msg: `${name}, ${(bytes.length / 1e6).toFixed(1)} MB` });
    }
    this.tidy();
    this.options.onChange();
  }

  /** As on the server, a copy never outlives "forget it" for more than a week. Only after a newer one has come: if the server is
   *  gone, the last copies are all there is */
  private tidy() {
    const days = this.days();
    const newest = Date.parse(days.at(-1)!);
    days.forEach((day, n) => {
      if (n < days.length - KEEP || newest - Date.parse(day) >= KEEP * DAY_MS) rmSync(join(this.options.folder, `ledgewick-${day}.tar.gz`));
    });
  }
}

/** Whether the server runs on this very Mac: then a copy here is on the same disk again */
export const isThisMac = (url: string): boolean =>
  URL.canParse(url) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
