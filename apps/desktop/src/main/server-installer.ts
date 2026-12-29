/** Puts the server on this Mac or on another computer and updates it: sends the files, runs server/install.sh or update.sh there and tells how far it is. */
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Language } from '../i18n/index.ts';
import {
  type Computer, computerFrom, hear, type Installation, mayStop, type Problem, sshProblem, type TalkModel, type Target,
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
  /** Whether the server in use answers this Mac and is as new as the app */
  updated(): Promise<boolean>;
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
    this.change({ update: false, computer: shell.target ? computer.name : '', running: true, stage: 'files', model: '', have: 0, total: 0, lines: [] });
    // A server from before the app got its name stays in its folder, with its memory
    const folder = computer.server && this.own ? quoted(dirname(computer.server)) : shell.target ? THERE : HERE;
    try {
      const sent = await shell.run(`set -e; umask 077; mkdir -p ${folder}; cd ${folder}; rm -rf ${PARTS} .update; tar -xzf -`, { file: this.deps.bundle, signal });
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

  /** Whether the computer that was looked at has a server the app may update. known: the code of the server in use, '' without encryption */
  whyNotUpdate(known: string): Problem | undefined {
    const { computer } = this;
    if (!computer) return 'other';
    if (computer.problem) return computer.problem;
    if (!computer.server) return 'not-there';
    if (!this.own) return 'by-hand';
    // Another computer than the one we talk with. Its server may stop there and still say its code
    const code = computer.address.split('#')[1] ?? '';
    return computer.address && code !== known ? 'other-server' : undefined;
  }

  get needsPassword(): boolean {
    return Boolean(this.computer?.needsPassword && !this.password);
  }

  /** The new version goes beside the old one, and its own update.sh does the rest: see there what happens if it fails */
  async update(): Promise<void> {
    const { shell, computer, password } = this;
    if (!shell || !computer?.server || !this.own || this.now?.running) return;
    this.stopper = new AbortController();
    const { signal } = this.stopper;
    this.change({ update: true, computer: shell.target ? computer.name : '', running: true, stage: 'files', model: '', have: 0, total: 0, lines: [] });
    const folder = quoted(dirname(computer.server));
    try {
      // One that was cut off from its app is still at work, or another Mac has begun
      const sent = await shell.run(`set -e; umask 077; cd ${folder}
pid=$(cat .update/pid 2>/dev/null || true)
if [ -n "$pid" ] && ps -p "$pid" -o args= | grep -q 'update[.]sh'; then echo busy; exit 1; fi
rm -rf .update; mkdir -p .update/new; cd .update/new; tar -xzf -`, { file: this.deps.bundle, signal });
      if (sent.code !== 0) return this.end(sent.out.trim() === 'busy' ? 'busy' : this.whyNot(sent), sent.errors);
      let done = false;
      const ran = await shell.run(`exec sh ${folder}/.update/new/server/update.sh${password ? ' --password' : ''}`, {
        text: password ? `${password}\n` : '',
        signal,
        onLine: (line) => {
          if (line === '@step done') done = true; // done is when this Mac sees the new version
          else this.change(hear(this.now!, line));
        },
      });
      if (!done) return this.end(this.now!.problem ?? (mayStop(this.now!) ? this.whyNot(ran) : 'cut-off'), ran.errors);
      if (!await this.deps.updated()) return this.end('closed');
      this.end();
    } catch (e) {
      this.end('other', e instanceof Error ? e.message : String(e));
    }
  }

  stop() {
    if (!this.now?.running || !mayStop(this.now)) return;
    this.stopper?.abort();
    // The other computer does not notice that ssh has gone until it writes something
    if (this.shell?.target) void this.shell.run("pkill -f '([l]edgewick|[m]illina)-server/([.]update/new/)?server/(install.sh|update.sh|.venv/bin/python manage.py)|manage.py prepare-updat[e]'").catch(() => {});
  }

  /** The person has read what went wrong */
  forget() {
    if (!this.now?.running) this.now = undefined;
  }

  /** An update that has come to the change of versions goes on without us */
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
    else debugLog.log('system', this.now!.update ? 'server_updated' : 'server_installed', {});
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
