/** Speech recognition on this Mac instead of the server. The model is the one the server uses, and it comes from there;
 *  until it is here, and whenever something fails, the server hears. */
import { createWriteStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { debugLog } from './debug-log.ts';

type Kind = 'nemo-ctc' | 'nemo-transducer';
export type EarsRequest = { id: number } & ({ op: 'load'; folder: string; kind: Kind } | { op: 'hear'; samples: Float32Array });
export interface EarsAnswer { id: number; text?: string; error?: string }

/** What GET /hearing of the server says */
interface Model { id: string; kind: Kind; files: Record<string, number> }

/** The process of ears-worker.ts */
export interface EarsProcess {
  postMessage(message: EarsRequest): void;
  on(event: 'message', listener: (answer: EarsAnswer) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  kill(): unknown;
}

interface Options {
  folder: string;
  start(): EarsProcess;
  /** From the server in use now */
  get(path: string, signal: AbortSignal): Promise<Response>;
  /** The menu shows how far it is */
  onChange(): void;
  limitMs?: number;
}

/** A long phrase takes half a second; more than that means that it hangs, and the person is waiting */
const LIMIT_MS = 4000;
const IDLE_UNLOAD_MS = 15 * 60_000;
/** After so many failures in a row the server hears until the next start */
const FAILURES_LIMIT = 2;
/** The names come from the server: nothing may lead out of the folder */
const SAFE_ID = /^\w[\w.-]*$/;
const SAFE_FILE = /^[a-z]+\.(onnx|txt)$/;

function modelFrom(raw: unknown): Model {
  const { id, kind, files } = (raw ?? {}) as Partial<Model>;
  const good = typeof id === 'string' && SAFE_ID.test(id) && (kind === 'nemo-ctc' || kind === 'nemo-transducer')
    && files && Object.entries(files).every(([name, size]) => SAFE_FILE.test(name) && Number.isSafeInteger(size));
  if (!good) throw new Error('The server names no model for this Mac');
  return { id, kind, files };
}

export class Ears {
  private options: Options;
  private model?: Model;
  private getting?: AbortController;
  private using: Promise<boolean> = Promise.resolve(false);
  private child?: EarsProcess;
  private nextId = 1;
  private waiting = new Map<number, (answer: EarsAnswer) => void>();
  private failures = 0;
  private idleTimer?: NodeJS.Timeout;
  /** From 0 to 100 while the model is on its way here */
  progress?: number;

  constructor(options: Options) {
    this.options = options;
  }

  get ready(): boolean {
    return Boolean(this.model) && this.failures < FAILURES_LIMIT;
  }

  /** Asks the server which model it uses and brings it here if needed. Again after every connection: the language may be another one */
  use(): Promise<boolean> {
    this.getting?.abort();
    this.getting = new AbortController();
    this.using = this.fetchModel(this.getting);
    return this.using;
  }

  private async fetchModel(getting: AbortController): Promise<boolean> {
    try {
      const res = await this.options.get('/hearing', AbortSignal.any([getting.signal, AbortSignal.timeout(10_000)]));
      if (!res.ok) throw new Error(`The server says ${res.status}`);
      const model = modelFrom(await res.json());
      if (model.id !== this.model?.id) {
        this.close();
        this.model = undefined;
        await this.bring(model, getting.signal);
        this.model = model;
      }
      this.failures = 0;
      this.prepare();
      return true;
    } catch (e) {
      if (getting.signal.aborted) return this.getting ? this.using : false; // asked once more meanwhile
      debugLog.log('turn', 'ears_not_ready', { level: 'warn', msg: String(e) });
      return false;
    } finally {
      if (this.getting === getting) {
        this.getting = undefined;
        this.progress = undefined;
        this.options.onChange();
      }
    }
  }

  /** The person has begun to speak: the model is loaded by the end of the phrase */
  prepare() {
    if (this.ready) this.start();
  }

  /** The words, or null: then the server has to hear */
  async hear(samples: Float32Array): Promise<string | null> {
    if (!this.ready) return null;
    this.start();
    const began = Date.now();
    const { text, error } = await this.ask({ op: 'hear', samples });
    if (text === undefined) {
      this.fail(error ?? 'no answer');
      return null;
    }
    this.failures = 0;
    debugLog.log('turn', 'heard_here', { level: 'debug', ms: Date.now() - began, msg: `Sound ${(samples.length / 16_000).toFixed(1)}s, ${text.length} characters` });
    return text;
  }

  /** The server hears from now on */
  stop() {
    this.getting?.abort();
    this.getting = undefined;
    this.progress = undefined;
    this.model = undefined;
    this.close();
  }

  private folder = (id: string) => join(this.options.folder, id);

  private async bring({ id, files }: Model, signal: AbortSignal) {
    const folder = this.folder(id);
    mkdirSync(folder, { recursive: true });
    const missing = Object.entries(files).filter(([name, size]) => !existsSync(join(folder, name)) || statSync(join(folder, name)).size !== size);
    const total = missing.reduce((sum, [, size]) => sum + size, 0);
    let have = 0;
    for (const [name, size] of missing) {
      const res = await this.options.get(`/hearing/${name}`, signal);
      if (!res.ok || !res.body) throw new Error(`The server says ${res.status} for ${name}`);
      const part = join(folder, `${name}.part`);
      const count = new Transform({
        transform: (piece: Buffer, _encoding, done) => {
          have += piece.length;
          const progress = Math.floor(have / total * 100);
          if (progress !== this.progress && !signal.aborted) {
            this.progress = progress;
            this.options.onChange();
          }
          done(null, piece);
        },
      });
      await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), count, createWriteStream(part), { signal });
      if (statSync(part).size !== size) throw new Error(`${name} has not come whole`);
      await rename(part, join(folder, name));
    }
  }

  private start() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close(), IDLE_UNLOAD_MS);
    this.idleTimer.unref();
    if (this.child) return;
    const child = this.options.start();
    this.child = child;
    child.on('message', (answer) => {
      this.waiting.get(answer.id)?.(answer);
      this.waiting.delete(answer.id);
    });
    child.on('exit', () => {
      if (this.child === child) this.close();
    });
    void this.ask({ op: 'load', folder: this.folder(this.model!.id), kind: this.model!.kind }).then(({ error }) => {
      if (error && this.child === child) this.fail(error);
    });
  }

  private ask(request: { op: 'load'; folder: string; kind: Kind } | { op: 'hear'; samples: Float32Array }): Promise<EarsAnswer> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      // Loading is waited for by the phrase that follows it
      const timer = request.op === 'hear' ? setTimeout(() => answer({ id }), this.options.limitMs ?? LIMIT_MS) : undefined;
      const answer = (given: EarsAnswer) => {
        clearTimeout(timer);
        this.waiting.delete(id);
        resolve(given);
      };
      this.waiting.set(id, answer);
      this.child?.postMessage({ id, ...request });
    });
  }

  private fail(msg: string) {
    this.failures++;
    debugLog.log('turn', 'ears_failed', { level: 'error', msg });
    this.close();
  }

  /** The process is gone: everybody waiting is told that nothing was heard */
  private close() {
    clearTimeout(this.idleTimer);
    const { child } = this;
    this.child = undefined;
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const [id, answer] of waiting) answer({ id });
    child?.kill();
  }
}
