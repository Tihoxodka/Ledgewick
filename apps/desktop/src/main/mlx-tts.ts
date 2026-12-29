/** The local voice on the Mac: a queue of phrases for the worker native/tts_worker.py (MLX, Apple Silicon). */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { t } from '../i18n/index.ts';
import type { Mode } from '../settings.ts';
import { debugLog } from './debug-log.ts';

export interface MlxTtsChunk {
  pcm16: string;
  sampleRate: number;
}

export interface MlxTtsResult {
  audio: string | null;
  streamed?: boolean;
  cancelled?: boolean;
  firstChunkMs?: number;
  /** Did not stop after the phrase and mumbled up to the length limit */
  runaway?: boolean;
}

export interface Phrase {
  text: string;
  mode: Mode;
  emotion?: string;
  darkProfile?: boolean;
  /** Speak like this sample and not like the one in use: a voice is being tried */
  sample?: string;
  onBusy?(what: 'load' | 'download' | 'work'): void;
}

interface Request {
  id: number;
  gen: number;
  op: 'prepare' | 'synth' | 'unload';
  payload: Record<string, unknown>;
  onChunk?: (chunk: MlxTtsChunk) => void;
  onBusy?: Phrase['onBusy'];
  resolve: (result: MlxTtsResult) => void;
}

/** A line from the worker */
interface Message {
  ready?: boolean;
  id?: number;
  /** Still working: one more line will come. download: the model is not on disk, it is being downloaded */
  busy?: 'load' | 'download' | 'work';
  ok?: boolean;
  audio?: string | null;
  chunk?: string;
  sr?: number;
  streamed?: boolean;
  cancelled?: boolean;
  first_chunk_s?: number;
  runaway?: boolean;
  error?: string;
}

const IDLE_UNLOAD_MS = 15 * 60_000;
/** How long the worker may be silent before it counts as hung */
const SILENCE_MS = { load: 120_000, download: 30 * 60_000, work: 60_000 };
/** After this many failures in a row the server speaks */
const FAILURES_LIMIT = 2;

interface Options {
  python: string;
  script: string;
  dataDir: string;
  /** The name of the voice sample in dataDir, without .wav: ref_ru, ref_ru_male */
  sample(): string;
  /** The voice fails time after time: move to the server's one */
  onBroken(): void;
  silenceMs?: typeof SILENCE_MS;
}

export class MlxTts {
  private options: Options;
  private silenceMs: typeof SILENCE_MS;
  private isInstalled?: boolean;
  private failures = 0;
  private child?: ChildProcess;
  private ready = false;
  private nextId = 1;
  private generation = 0;
  private active?: Request;
  private queue: Request[] = [];
  private preparedMode?: Mode;
  private idleTimer?: NodeJS.Timeout;
  private silenceTimer?: NodeJS.Timeout;

  constructor(options: Options) {
    this.options = options;
    this.silenceMs = options.silenceMs ?? SILENCE_MS;
  }

  /** Whether Application Support/Ledgewick/tts has the mlx-audio environment and a sample of the voice the character needs */
  get installed(): boolean {
    this.isInstalled ??= this.has(this.options.sample());
    return this.isInstalled;
  }

  /** Whether the program that speaks is here, with or without a sample */
  get engine(): boolean {
    return existsSync(this.options.python) && existsSync(this.options.script);
  }

  /** Whether it could speak like this sample */
  has(sample: string): boolean {
    return this.engine && existsSync(join(this.options.dataDir, `${sample}.wav`));
  }

  /** A voice is being tried in the window of the first start */
  get trying(): boolean {
    return [this.active, ...this.queue].some((q) => q?.payload.sample);
  }

  get available(): boolean {
    return this.installed && this.failures < FAILURES_LIMIT;
  }

  /** The user chose this voice again: forget earlier failures and check the installation anew */
  retry() {
    this.isInstalled = undefined;
    this.failures = 0;
  }

  /** The character is another one: its sample is read when the worker starts */
  changeSample() {
    this.stop();
    this.retry();
  }

  /** Loads the needed model in advance (Qwen3 for Russian, Fish S2-Pro for the lesson) */
  prepare(mode: Mode) {
    clearTimeout(this.idleTimer);
    if (this.preparedMode === mode && this.child) {
      this.scheduleUnload();
      return;
    }
    if (!this.start()) return;
    this.preparedMode = mode;
    this.queue = this.queue.filter((q) => q.op === 'synth'); // an earlier warm-up or unloading is not needed any more
    this.push('prepare', { mode });
  }

  /**
   * Speaks a phrase. With onChunk the sound comes in pieces as they are ready, without it in one piece (WAV in base64)
   */
  synthesize({ text, mode, emotion = '', darkProfile = false, sample, onBusy }: Phrase, onChunk?: (chunk: MlxTtsChunk) => void): Promise<MlxTtsResult> {
    if (!/[\p{L}\p{N}]/u.test(text)) return Promise.resolve({ audio: null });
    clearTimeout(this.idleTimer);
    if (!this.start(sample)) return Promise.resolve({ audio: null });
    this.preparedMode = mode;
    this.queue = this.queue.filter((q) => q.op !== 'unload');
    return new Promise((resolve) => {
      this.push('synth', { text, mode, emotion, profile: darkProfile ? 'dark' : 'normal', stream: Boolean(onChunk), sample }, resolve, onChunk, onBusy);
    });
  }

  /** Unloads the model from memory later, if nothing was said for long */
  scheduleUnload(ms = IDLE_UNLOAD_MS) {
    clearTimeout(this.idleTimer);
    if (!this.child) return;
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0) this.unload();
    }, ms);
  }

  /** Unloads the model and keeps the light process ready */
  unload() {
    clearTimeout(this.idleTimer);
    this.preparedMode = undefined;
    this.queue = this.queue.filter((q) => q.op === 'synth');
    if (this.child) this.push('unload', {});
  }

  /** Cancels the active phrase and the waiting ones (an interruption or Quiet) */
  cancel() {
    this.generation++;
    for (const item of this.queue) if (item.op === 'synth') item.resolve({ audio: null, cancelled: true });
    this.queue = this.queue.filter((q) => q.op !== 'synth');
    if (this.active?.op === 'synth') this.write({ op: 'cancel', id: this.active.id });
  }

  /** Stops the worker and frees the memory */
  stop() {
    this.generation++;
    const proc = this.child;
    this.forget();
    if (!proc) return;
    proc.stdin?.end(`${JSON.stringify({ id: this.nextId++, op: 'quit' })}\n`);
    const timer = setTimeout(() => proc.kill(), 1500);
    proc.once('exit', () => clearTimeout(timer));
  }

  private push(op: Request['op'], payload: Request['payload'], resolve: Request['resolve'] = () => {}, onChunk?: Request['onChunk'], onBusy?: Request['onBusy']) {
    this.queue.push({ id: this.nextId++, gen: this.generation, op, payload, onChunk, onBusy, resolve });
    this.flush();
  }

  private write(message: object) {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private start(tried?: string): boolean {
    if (this.child) return true;
    if (tried ? !this.has(tried) : !this.available) return false;
    const { python, script, dataDir, sample } = this.options;
    const proc = spawn(python, [script, dataDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PYTHONUTF8: '1',
        LEDGEWICK_VOICE_REF: sample(),
        LEDGEWICK_VOICE_SAMPLE: t('voice.sample'),
        LEDGEWICK_VOICE_WARM_UP: t('voice.warm-up'),
        LEDGEWICK_VOICE_LANGUAGE: t('voice.language'),
      },
    });
    this.child = proc;
    this.expect('load');
    proc.stdin.on('error', () => {}); // exit will tell
    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      const harmless = text.includes('[transformers] You are using a model of type');
      const failed = !harmless && /\b(traceback|exception|fatal|error:)\b/i.test(text);
      debugLog.log('tts', 'worker_stderr', { level: failed ? 'error' : 'debug', msg: text });
    });
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (this.child !== proc) return;
      let message: Message;
      try { message = JSON.parse(line); } catch { return; }
      this.receive(message);
    });
    proc.on('error', (e) => {
      if (this.child === proc) this.fail('worker_spawn_error', String(e));
    });
    proc.on('exit', (code, signal) => {
      if (this.child === proc) this.fail('worker_exit', `The voice closed by itself: ${signal ?? `code ${code}`}`);
    });
    return true;
  }

  private receive(message: Message) {
    if (message.ready) {
      clearTimeout(this.silenceTimer);
      this.ready = true;
      debugLog.log('tts', 'worker_ready', { msg: 'The voice is ready' });
      this.flush();
      return;
    }
    const { active } = this;
    if (!active || message.id !== active.id) return;
    const current = active.gen === this.generation;
    if (typeof message.chunk === 'string') {
      this.expect('work');
      if (current) active.onChunk?.({ pcm16: message.chunk, sampleRate: message.sr ?? 24_000 });
      return;
    }
    if (message.busy) {
      this.expect(message.busy);
      active.onBusy?.(message.busy);
      return;
    }
    clearTimeout(this.silenceTimer);
    this.active = undefined;
    if (message.error) this.countFailure(`${active.op}_error`, message.error, active);
    else if (active.op === 'synth' && (message.audio || message.streamed)) this.failures = 0;
    const cancelled = active.op === 'synth' && (!current || Boolean(message.cancelled));
    active.resolve({
      audio: !cancelled && message.ok ? (message.audio ?? null) : null,
      streamed: Boolean(message.streamed),
      cancelled,
      firstChunkMs: message.first_chunk_s === undefined ? undefined : Math.round(message.first_chunk_s * 1000),
      runaway: Boolean(message.runaway),
    });
    if (active.op !== 'unload' && this.queue.length === 0) this.scheduleUnload();
    this.flush();
  }

  private flush() {
    if (!this.ready || this.active) return;
    const next = this.queue.shift();
    if (!next) return;
    this.active = next;
    this.expect('load'); // the model may need loading; the worker says when it is at work
    this.write({ id: next.id, op: next.op, ...next.payload });
  }

  /** Wait for the next line of the worker. None came: it hung, the next phrase starts a new one */
  private expect(what: keyof typeof SILENCE_MS) {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(() => {
      this.fail('worker_hung', `The voice has been silent for ${Math.round(this.silenceMs[what] / 1000)} s (${this.active?.op ?? 'start'}, ${what})`);
    }, this.silenceMs[what]);
  }

  private fail(event: string, msg: string) {
    const { active } = this;
    this.child?.kill('SIGKILL');
    this.forget();
    this.countFailure(event, msg, active);
  }

  private countFailure(event: string, msg: string, during?: Request) {
    debugLog.log('tts', event, { level: 'error', msg });
    if (during?.payload.sample) return; // a bad recording says nothing about the voice in use
    if (++this.failures === FAILURES_LIMIT) this.options.onBroken();
  }

  /** The process is gone: everyone waiting for sound gets the answer "no sound" */
  private forget() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.silenceTimer);
    const waiting = this.active ? [this.active, ...this.queue] : this.queue;
    this.child = undefined;
    this.ready = false;
    this.active = undefined;
    this.preparedMode = undefined;
    this.queue = [];
    for (const item of waiting) item.resolve({ audio: null });
  }
}
