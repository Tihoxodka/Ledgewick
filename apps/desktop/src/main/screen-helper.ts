/**
 * The screen helper: other programs' windows and the front program (a permanent process), text recognition (a separate
 * run).
 */
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

type Query = 'list' | 'front' | 'front-title';
interface Request { query: Query; resolve(line: string): void; reject(error: unknown): void }

/** An answer usually takes milliseconds. If it takes longer, the helper hung and a new one replaces it */
const ANSWER_MS = 4000;
/** After every build macOS prepares text recognition for about half a minute */
const READ_MS = 90_000;

export class ScreenHelper {
  private program: string;
  private answerMs: number;
  private child?: ChildProcess;
  private queue: Request[] = [];
  private current?: Request;
  private timer?: NodeJS.Timeout;

  constructor(program: string, answerMs = ANSWER_MS) {
    this.program = program;
    this.answerMs = answerMs;
  }

  /** A quick request: no new process every few seconds */
  query(query: Query): Promise<string> {
    return new Promise((resolve, reject) => {
      this.queue.push({ query, resolve, reject });
      this.next();
    });
  }

  /** A separate run of the helper; returns what it printed */
  run(args: string[], input?: Buffer): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(this.program, args, { maxBuffer: 10 * 1024 * 1024, timeout: READ_MS }, (e, out) => (e ? reject(e) : resolve(out)));
      child.stdin?.on('error', () => {}); // the helper closed earlier: its exit code will tell
      child.stdin?.end(input);
    });
  }

  stop() {
    this.child?.stdin?.end();
    this.child = undefined;
  }

  private next() {
    if (this.current) return;
    const request = this.queue.shift();
    if (!request) return;
    this.current = request;
    this.child ??= this.start();
    this.timer = setTimeout(() => this.fail(new Error('the screen helper did not answer')), this.answerMs);
    this.child.stdin!.write(`${request.query}\n`);
  }

  private start(): ChildProcess {
    const child = spawn(this.program, ['daemon'], { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {}); // exit will tell
    child.on('error', (e) => this.child === child && this.fail(e));
    child.on('exit', () => this.child === child && this.fail(new Error('the screen helper closed')));
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child !== child) return;
      this.done()?.resolve(line);
      this.next();
    });
    return child;
  }

  private done(): Request | undefined {
    clearTimeout(this.timer);
    const request = this.current;
    this.current = undefined;
    return request;
  }

  /** The process closed or hung. Only the current request gets the error, a new process answers the rest */
  private fail(error: unknown) {
    this.child?.kill();
    this.child = undefined;
    this.done()?.reject(error);
    this.next();
  }
}
