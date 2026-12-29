/**
 * New messages and letters, for her to tell about. They are fetched only when she may speak, so what the person has read
 * meanwhile never comes. Kept on the disk are two numbers: the last row of Messages and the last letter that were seen.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { MacToolResult, NewsBatch, NewsItem } from '../settings.ts';

type Source = NewsItem['source'];
/** mailFiles: the last letter by the files of Mail. Its numbers may differ from those Mail itself gives, so there is only one of the two */
type Mark = Source | 'mailFiles';
type Marks = Partial<Record<Mark, number>>;
const MARKS: Mark[] = ['messages', 'mail', 'mailFiles'];
const sourceOf = (mark: string) => (mark === 'mailFiles' ? 'mail' : mark) as Source;

interface Deps {
  file: string;
  /** What the person has turned on */
  wanted(): Record<Source, boolean>;
  /** Our Swift helper */
  native(cmd: string, args: Record<string, unknown>): Promise<MacToolResult>;
  mail(cmd: string, args: Record<string, unknown>): Promise<MacToolResult>;
  /** Changes when the database of Messages does. Undefined: it cannot be seen */
  stamp(): string | undefined;
  /** Something became closed or open: draw the menu again */
  onChange?(): void;
}

/** Asking about letters costs more than looking whether the database of Messages has changed */
export const MAIL_EVERY_MS = 30_000;
/** Only for Mail itself, when its files are closed. It stands still while it answers: so rest this many times longer, and longer still after a failure */
const REST = 20;
const MAIL_REST_MS = 30 * 60_000;
/** One letter read and one come leave the number of unread ones as it was: so look properly now and then */
export const MAIL_SEARCH_MS = 5 * 60_000;
/** What is older is not news, though it is unread */
const DAYS = 3;

interface Found { last?: number; mark?: Mark; items: NewsItem[]; more: number }
const NOTHING: Found = { items: [], more: 0 };

export class News {
  /** macOS does not let us read it */
  readonly closed = new Set<Source>();
  private deps: Deps;
  private marks: Marks;
  private busy = false;
  private batches = 0;
  /** Given out, but not told yet */
  private given?: { id: number; marks: Marks };
  /** The database of Messages when there was nothing new in it */
  private quietStamp?: string;
  private mailAt = -Infinity;
  private mailPause = MAIL_EVERY_MS;
  /** How many letters were unread when there was nothing new, and when Mail was searched */
  private unread?: number;
  private searchedAt = -Infinity;

  constructor(deps: Deps) {
    this.deps = deps;
    this.marks = this.load();
  }

  /** What has come since the last batch that was told. The same comes again until done() */
  async check(now = Date.now()): Promise<NewsBatch | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const wanted = this.deps.wanted();
      const marks: Marks = {};
      const items: NewsItem[] = [];
      let more = 0;
      for (const source of ['messages', 'mail'] as const) {
        if (!wanted[source]) continue;
        const found = await (source === 'messages' ? this.messages() : this.mail(now));
        if (!this.deps.wanted()[source]) continue; // turned off meanwhile
        if (found.last === undefined) continue;
        const mark = found.mark ?? source;
        if (!found.items.length) this.keep({ [mark]: found.last });
        else marks[mark] = found.last;
        items.push(...found.items);
        more += found.more;
      }
      if (!items.length) return null;
      this.given = { id: ++this.batches, marks };
      return { id: this.given.id, items, more };
    } finally {
      this.busy = false;
    }
  }

  /** She has told about this batch, or there was nothing in it to tell */
  done(id: number) {
    if (this.given?.id !== id) return;
    const wanted = this.deps.wanted();
    this.keep(Object.fromEntries(Object.entries(this.given.marks).filter(([mark]) => wanted[sourceOf(mark)])));
    this.given = undefined;
  }

  /** Turned off: when it is on again, what came meanwhile is not news */
  forget(source: Source) {
    const known = MARKS.filter((mark) => sourceOf(mark) === source && this.marks[mark] !== undefined);
    if (!known.length) return;
    for (const mark of known) delete this.marks[mark];
    if (source === 'messages') this.quietStamp = undefined;
    else Object.assign(this, { mailAt: -Infinity, mailPause: MAIL_EVERY_MS, unread: undefined });
    this.save();
  }

  private async messages(): Promise<Found> {
    const stamp = this.deps.stamp();
    if (stamp !== undefined && stamp === this.quietStamp) return NOTHING;
    const after = this.marks.messages;
    const data = this.read('messages', await this.deps.native('messages_new', { after, days: DAYS }));
    if (!data) return NOTHING;
    if (after !== undefined && data.last < after) return { ...NOTHING, last: data.last }; // another database: begin anew
    if (!data.messages.length) this.quietStamp = stamp;
    return { last: data.last, more: 0, items: data.messages.map((m) => ({ ...m, source: 'messages' })) };
  }

  private async mail(now: number): Promise<Found> {
    if (now - this.mailAt < this.mailPause) return NOTHING;
    const unread = now - this.searchedAt < MAIL_SEARCH_MS ? this.unread : undefined;
    const began = performance.now();
    const res = await this.deps.mail('mail_new', { after: this.marks.mail, afterInFiles: this.marks.mailFiles, days: DAYS, unread });
    const data = this.read('mail', res);
    const fromFiles = Boolean(data?.files);
    if (fromFiles) this.mailPause = MAIL_EVERY_MS;
    else if (!data || data.running) {
      this.mailAt = now;
      const rest = data || res.permission ? (performance.now() - began) * REST : this.mailPause * 2;
      this.mailPause = Math.min(MAIL_REST_MS, Math.max(MAIL_EVERY_MS, rest));
    }
    if (!data) return NOTHING;
    if (!data.messages.length) Object.assign(this, { mailAt: now, unread: data.unread });
    if (!data.running || data.same) return NOTHING;
    this.searchedAt = now;
    // Read in the other way for the first time: it begins anew, else it could tell the same letters again
    return { last: data.last, mark: fromFiles ? 'mailFiles' : 'mail', more: data.more ?? 0, items: data.messages.map((m) => ({ ...m, source: 'mail' })) };
  }

  private read(source: Source, res: MacToolResult) {
    // A cancelled helper says nothing about the access: an interruption stops all of them at once
    const closed = res.ok ? false : res.permission ? true : this.closed.has(source);
    if (closed !== this.closed.has(source)) {
      if (closed) this.closed.add(source);
      else this.closed.delete(source);
      this.deps.onChange?.();
    }
    return res.ok ? res.data as { last: number; messages: Omit<NewsItem, 'source'>[]; running?: boolean; more?: number; unread?: number; same?: boolean; files?: boolean } : undefined;
  }

  private keep(marks: Marks) {
    if (Object.entries(marks).every(([name, mark]) => this.marks[name as Mark] === mark)) return;
    if (marks.mail !== undefined) delete this.marks.mailFiles;
    if (marks.mailFiles !== undefined) delete this.marks.mail;
    Object.assign(this.marks, marks);
    this.save();
  }

  private load(): Marks {
    try {
      const raw = JSON.parse(readFileSync(this.deps.file, 'utf8')) as Record<string, unknown>;
      return Object.fromEntries(MARKS.filter((m) => Number.isSafeInteger(raw[m])).map((m) => [m, raw[m]]));
    } catch {
      return {}; // the first start: everything that is there now is old
    }
  }

  private save() {
    writeFileSync(`${this.deps.file}.tmp`, JSON.stringify(this.marks), { mode: 0o600 });
    renameSync(`${this.deps.file}.tmp`, this.deps.file);
  }
}
