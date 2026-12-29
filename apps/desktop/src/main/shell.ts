/** Runs a shell script here or on another computer through the ssh of the Mac, with the keys and the settings the person has there. */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, createReadStream, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Target } from '../servers.ts';

const CONNECT_SECONDS = 12;
const STOP_AGAIN_MS = 300;

export interface Run {
  /** The whole input: a text or the path of a file */
  text?: string;
  file?: string;
  /** Without it the output is only returned */
  onLine?(line: string): void;
  signal?: AbortSignal;
}

export interface Result { code: number; out: string; errors: string }

export const quoted = (text: string) => `'${text.replaceAll('\'', '\'\\\'\'')}'`;

/** folder: where the common connection lies. Every next script goes through it without a new login */
export function sshArguments({ host, user, port, password }: Target, folder: string, script: string): string[] {
  const options = {
    ControlMaster: 'auto', ControlPath: `${folder}/%C`, ControlPersist: '60', ConnectTimeout: CONNECT_SECONDS, ServerAliveInterval: 15,
    ServerAliveCountMax: 8, AddressFamily: 'inet', // the server does not listen on IPv6
    StrictHostKeyChecking: 'accept-new', // a new computer is remembered, a changed one is refused
    ...(password ? { NumberOfPasswordPrompts: 1 } : { BatchMode: 'yes' }),
  };
  return [
    '-T', ...Object.entries(options).flatMap(([name, value]) => ['-o', `${name}=${value}`]),
    ...(user ? ['-l', user] : []), ...(port ? ['-p', port] : []), '--', host, `sh -c ${quoted(script)}`, // whatever shell the person has there
  ];
}

export class Shell {
  readonly target?: Target;
  private folder = '';

  constructor(target?: Target) {
    this.target = target;
  }

  run(script: string, { text, file, onLine, signal }: Run = {}): Promise<Result> {
    const [program, args, env] = this.command(script);
    return new Promise((done, fail) => {
      // Its own group: a stop reaches everything it has started
      const child = spawn(program, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let again: NodeJS.Timeout | undefined;
      const stop = () => {
        try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* it has ended by itself */ }
        again = setTimeout(stop, STOP_AGAIN_MS); // a program that was just starting does not hear the first one
      };
      if (signal?.aborted) stop();
      signal?.addEventListener('abort', stop, { once: true });
      let [out, errors] = ['', ''];
      child.stderr.on('data', (piece) => { errors = (errors + piece).slice(-20_000); });
      if (onLine) createInterface({ input: child.stdout }).on('line', onLine);
      else child.stdout.on('data', (piece) => { out += piece; });
      child.stdin.on('error', () => {}); // it ended before it has read everything: the exit code will tell
      if (file) createReadStream(file).on('error', fail).pipe(child.stdin);
      else child.stdin.end(text ?? '');
      child.on('error', fail);
      child.on('close', (code) => {
        clearTimeout(again);
        signal?.removeEventListener('abort', stop);
        done({ code: code ?? -1, out, errors });
      });
    });
  }

  /** The connection is closed, the password is forgotten */
  close() {
    if (!this.folder) return;
    const { folder, target } = this;
    this.folder = '';
    spawnSync('/usr/bin/ssh', ['-o', `ControlPath=${folder}/%C`, ...(target!.user ? ['-l', target!.user] : []), ...(target!.port ? ['-p', target!.port] : []),
      '-O', 'exit', '--', target!.host], { stdio: 'ignore', timeout: 2000 });
    rmSync(folder, { recursive: true, force: true });
  }

  private command(script: string): [string, string[], NodeJS.ProcessEnv] {
    if (!this.target) return ['/bin/sh', ['-c', script], process.env];
    if (!this.folder) {
      this.folder = mkdtempSync('/tmp/ledgewick-'); // not the folder of the user: its path is too long for a socket
      const ask = join(this.folder, 'ask');
      writeFileSync(ask, '#!/bin/sh\nprintf \'%s\\n\' "$LEDGEWICK_LOGIN"\n');
      chmodSync(ask, 0o700);
    }
    const { password } = this.target;
    // ssh takes a password only from a person or from such a program
    const env = password ? { ...process.env, LEDGEWICK_LOGIN: password, SSH_ASKPASS: join(this.folder, 'ask'), SSH_ASKPASS_REQUIRE: 'force' } : process.env;
    return ['/usr/bin/ssh', sshArguments(this.target, this.folder, script), env];
  }
}
