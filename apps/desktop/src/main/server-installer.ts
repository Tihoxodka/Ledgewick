/** Puts the server on this Mac or on another computer: sends the files, runs server/install.sh there and tells how far it is. */
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Language } from '../i18n/index.ts';
import {
  type Computer, computerFrom, hear, type Installation, type Problem, sshProblem, type TalkModel, type Target,
} from '../servers.ts';
import { debugLog } from './debug-log.ts';
import { quoted, type Result, Shell } from './shell.ts';
import { LINUX } from './system.ts';

/** Without its settings, memory and models: those stay when a newer version comes over an older one */
const PARTS = 'server/companion server/service shared packs/languages packs/characters/default catalog';
const THERE = '"$HOME/ledgewick-server"';
const HERE = LINUX ? THERE : '"$HOME/Library/Application Support/Ledgewick Server"';
const OWN = /\/(?:(?:ledgewick|millina)-server|(?:Ledgewick|Millina) Server)\/server$/;

export interface InstallerDeps {
  /** What the build has packed, see tools/server-bundle.mjs */
  bundle: string;
  probe: string;
  catalog: string;
  /** Of the talk: which ears and which voice are downloaded */
  language(): Language;
  onChange(now: Installation): void;
  /** The server is there: its address with the code. false: it does not answer this Mac */
  connect(address: string): Promise<boolean>;
}

export class ServerInstaller {
  now?: Installation;
  private deps: InstallerDeps;
  private shell?: Shell;
  private computer?: Computer;
  private talk = '';
  /** For sudo of this computer, only on Linux. Of another one it is in the target */
  private password = '';
  private stopper?: AbortController;

  constructor(deps: InstallerDeps) {
    this.deps = deps;
  }

  models(): TalkModel[] {
    return JSON.parse(readFileSync(this.deps.catalog, 'utf8'));
  }

  /** What this computer is. Nothing is changed there */
  async lookAt(target?: Target, password = ''): Promise<Computer | Problem> {
    if (this.now?.running) return 'other';
    this.password = target?.password ?? password;
    this.shell?.close();
    this.shell = new Shell(target);
    this.computer = undefined;
    const said = await this.shell.run(readFileSync(this.deps.probe, 'utf8'));
    if (!said.out.includes('kind=')) return this.log('install_no_computer', target ? sshProblem(said.errors) : 'other');
    const computer = computerFrom(said.out);
    if (computer.address && target) computer.address = await this.reachable(computer.address);
    return this.computer = computer;
  }

  /** An own folder of the app, it may be written again. A server put by hand stays as it is */
  get own(): boolean {
    return !this.computer?.server || OWN.test(this.computer.server);
  }

  /** Without a model: the one that was chosen, once more */
  async install(talk = this.talk): Promise<void> {
    const { shell, computer } = this;
    if (!shell || !computer || !talk || this.now?.running) return;
    this.talk = talk;
    this.stopper = new AbortController();
    const { signal } = this.stopper;
    this.change({ computer: shell.target ? computer.name : '', running: true, stage: 'files', model: '', have: 0, total: 0, lines: [] });
    // A server from before the app got its name stays in its folder, with its memory
    const folder = computer.server && this.own ? quoted(dirname(computer.server)) : shell.target ? THERE : HERE;
    try {
      const sent = await shell.run(`set -e; umask 077; mkdir -p ${folder}; cd ${folder}; rm -rf ${PARTS}; tar -xzf -`, { file: this.deps.bundle, signal });
      if (sent.code !== 0) return this.end(this.whyNot(sent), sent.errors);

      const { password } = this;
      const options = [`--talk ${quoted(talk)} --language ${this.deps.language()}`, ...(shell.target ? ['--everywhere', '--client "${SSH_CONNECTION%% *}"'] : []), ...(password ? ['--password'] : [])];
      let code = '';
      const done = await shell.run(`exec sh ${folder}/server/install.sh ${options.join(' ')}`, {
        text: password ? `${password}\n` : '',
        signal,
        onLine: (line) => {
          if (line.startsWith('@code ')) code = line.slice(6).trim();
          else if (line !== '@step done') this.change(hear(this.now!, line)); // done is when this Mac has reached it too
        },
      });
      if (done.code !== 0 || !code) return this.end(this.now!.problem ?? this.whyNot(done), done.errors);
      if (!await this.deps.connect(shell.target ? await this.reachable(code) : code)) return this.end('closed');
      this.end();
    } catch (e) {
      this.end('other', e instanceof Error ? e.message : String(e));
    }
  }

  stop() {
    if (!this.now?.running) return;
    this.stopper?.abort();
    // The other computer does not notice that ssh has gone until it writes something
    if (this.shell?.target) void this.shell.run("pkill -f '([l]edgewick|[m]illina)-server/server/(install.sh|.venv/bin/python manage.py)'").catch(() => {});
  }

  /** The person has read what went wrong */
  forget() {
    if (!this.now?.running) this.now = undefined;
  }

  close() {
    this.stop();
    this.password = '';
    this.shell?.close();
  }

  /** The server names one of its addresses, and the way we came is a better one: it works for sure */
  private async reachable(address: string): Promise<string> {
    const { host, port } = this.shell!.target!;
    const said = await new Shell().run(`/usr/bin/ssh -G ${port ? `-p ${port}` : ''} -- ${quoted(host)}`);
    const real = /^hostname (.+)$/m.exec(said.out)?.[1] ?? host;
    // Without encryption it listens on one address and lets in only those it knows
    return address.includes('#') ? address.replace(/^[^:]+/, real) : address;
  }

  private whyNot({ errors, code }: Result): Problem {
    if (this.stopper?.signal.aborted) return 'stopped';
    return this.shell?.target && code === 255 ? sshProblem(errors) : 'other';
  }

  private end(problem?: Problem, errors = '') {
    if (this.stopper?.signal.aborted) problem = 'stopped';
    const lines = [...this.now!.lines, ...errors.split('\n').map((line) => line.trimEnd()).filter(Boolean)];
    if (problem) this.log('install_failed', problem);
    else debugLog.log('system', 'server_installed', {});
    this.change({ ...this.now!, lines, problem, running: false, ...(problem ? {} : { stage: 'done' }) });
    if (problem) return;
    this.password = '';
    this.shell?.close();
  }

  /** Without names and addresses: only what went wrong and where */
  private log(event: string, problem: Problem): Problem {
    debugLog.log('system', event, { level: 'warn', msg: `${problem}${this.now ? ` at ${this.now.stage}` : ''}` });
    return problem;
  }

  private change(next: Installation) {
    this.now = next;
    this.deps.onChange(next);
  }
}
