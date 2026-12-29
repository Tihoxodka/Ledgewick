/** The servers around and the computers one can be put on: what the programs of the Mac say about them, and what the window shows. */
import { type Key } from './i18n/index.ts';

export const SERVER_PORT = 12393;

/** Where to look: an address and what the person calls this computer */
export interface Candidate { host: string; title: string }

/** What one address has answered. key: the same for every address of one server */
export interface Answer extends Candidate {
  /** ws://host:12393/client-ws */
  address: string;
  /** code: encrypted, and we do not know its code. refused: it does not let this Mac in */
  state: 'ready' | 'code' | 'refused';
  key: string;
}

export interface FoundServer { address: string; title: string; state: Answer['state']; used: boolean }

/** One server may have several addresses: the used one goes first, then in the order they were looked at */
export function groupServers(answers: Answer[], used: string[]): FoundServer[] {
  const groups = Map.groupBy(answers, ({ key }) => key);
  const found = [...groups.values()].map((same) => {
    const known = used.map((address) => same.find((one) => one.address === address)).find(Boolean);
    const { address, title, state } = known ?? same[0];
    return { address, title, state, used: Boolean(known) };
  });
  // One that refuses may be another address of a server that lets us in: it does not say
  const open = found.filter(({ state }) => state !== 'refused');
  return open.length ? open : found;
}

/** `arp -an`: the computers this Mac has heard of in its networks */
export const neighbours = (said: string) =>
  [...said.matchAll(/\((\d+\.\d+\.\d+\.\d+)\) at ([\da-f:]+) on/g), ...said.matchAll(/^(\d+\.\d+\.\d+\.\d+) dev \S+ lladdr ([\da-f:]+)/gm)]
    .filter(([, ip, card]) => card !== 'ff:ff:ff:ff:ff:ff' && !/^(?:22[4-9]|23\d|255)\./.test(ip) && !ip.endsWith('.255'))
    .map(([, ip]) => ip);

/** `tailscale status --json`: the other computers of the person that are on */
export function tailnet(said: string): (Candidate & { system: string })[] {
  try {
    const { Peer: peers } = JSON.parse(said) as { Peer?: Record<string, { HostName: string; OS: string; Online: boolean; TailscaleIPs?: string[] }> };
    return Object.values(peers ?? {}).filter((peer) => peer.Online)
      .flatMap((peer) => (peer.TailscaleIPs ?? []).filter((ip) => ip.includes('.')).slice(0, 1).map((host) => ({ host, title: peer.HostName, system: peer.OS })));
  } catch {
    return []; // it is not there or not running
  }
}

/** The names in ~/.ssh/config. One with a star is a rule, not a computer */
export const sshNames = (config: string) => [...new Set(
  [...config.matchAll(/^[ \t]*host[ \t=]+(.+)$/gim)].flatMap(([, names]) => names.trim().split(/\s+/)[0].replaceAll('"', ''))
    .filter((name) => /^[\w.-]+$/.test(name) && !name.startsWith('-')),
)];

/** `ssh -G name`: how ssh itself would connect */
export function sshTarget(said: string): { host: string; user: string } {
  const value = (name: string) => new RegExp(`^${name} (.+)$`, 'm').exec(said)?.[1] ?? '';
  return { host: value('hostname'), user: value('user') };
}

// --- Another computer ---

/** One to offer for an installation. user: '' if we do not know */
export interface KnownComputer extends Candidate { user: string; /** The host may be a name of ~/.ssh/config, this is what stands behind it */ address: string }

export interface Target { host: string; user: string; port: string; password: string }

/** "brain.local", "me@192.168.1.5:2222". A name must not look like a setting of ssh */
export function targetOf(typed: string, user: string, password: string): Target | undefined {
  const [, login, host, port] = /^(?:([\w.-]+)@)?([\w.-]+)(?::(\d{1,5}))?$/.exec(typed.trim()) ?? [];
  const name = login ?? user.trim();
  return host && !host.startsWith('-') && !name.startsWith('-') && !/\s/.test(name) ? { host, user: name, port: port ?? '', password } : undefined;
}

export type Problem =
  | 'no-host' | 'no-ssh' | 'unreachable' | 'login' | 'host-changed' | 'root' | 'unsupported' | 'no-space' | 'no-sudo' | 'needs-password'
  | 'wrong-password' | 'no-tools' | 'no-internet' | 'no-libraries' | 'no-ollama' | 'not-set-up' | 'not-started' | 'closed' | 'silent'
  | 'stopped' | 'other' | UpdateProblem;

/** Only of an update. rolled-back: the version before works again */
type UpdateProblem = 'not-there' | 'by-hand' | 'other-server' | 'busy' | 'cut-off' | 'rolled-back' | 'not-rolled-back';

export const PROBLEMS: Record<Problem, Key> = {
  'no-host': 'install.problem.no-host',
  'no-ssh': 'install.problem.no-ssh',
  unreachable: 'install.problem.unreachable',
  login: 'install.problem.login',
  'host-changed': 'install.problem.host-changed',
  root: 'install.problem.root',
  unsupported: 'install.problem.unsupported',
  'no-space': 'install.problem.no-space',
  'no-sudo': 'install.problem.no-sudo',
  'needs-password': 'install.problem.needs-password',
  'wrong-password': 'install.problem.wrong-password',
  'no-tools': 'install.problem.no-tools',
  'no-internet': 'install.problem.no-internet',
  'no-libraries': 'install.problem.no-libraries',
  'no-ollama': 'install.problem.no-ollama',
  'not-set-up': 'install.problem.not-set-up',
  'not-started': 'install.problem.not-started',
  closed: 'install.problem.closed', // it works there, this Mac does not reach it
  silent: 'install.problem.silent', // a server of somebody else's folder that does not answer
  stopped: 'install.problem.stopped',
  other: 'install.problem.other',
  'not-there': 'update.problem.not-there',
  'by-hand': 'update.problem.by-hand',
  'other-server': 'update.problem.other-server',
  busy: 'update.problem.busy',
  'cut-off': 'update.problem.cut-off', // the connection was lost after the server had stopped: it goes on without us
  'rolled-back': 'update.problem.rolled-back',
  'not-rolled-back': 'update.problem.not-rolled-back',
};

/** Why ssh did not get in, from what it says itself */
export function sshProblem(said: string): Problem {
  const reasons: [RegExp, Problem][] = [
    [/IDENTIFICATION HAS CHANGED|Host key verification failed/i, 'host-changed'],
    [/Could not resolve hostname/i, 'no-host'],
    [/Permission denied|Too many authentication failures/i, 'login'],
    [/Connection refused/i, 'no-ssh'],
    [/timed out|No route to host|Network is unreachable|Host is down|Connection (?:closed|reset)/i, 'unreachable'],
  ];
  return reasons.find(([pattern]) => pattern.test(said))?.[1] ?? 'other';
}

/** What a computer is, in the words of tools/probe.sh: a line for a thing */
export interface Computer {
  name: string;
  /** "Ubuntu 26.04", "macOS 27.3" */
  system: string;
  /** The processor of a Mac or the video card, '' without one */
  chip: string;
  /** For models. A Mac has one memory for everything, and the system needs its part */
  modelsGb: number;
  freeGb: number;
  problem?: Problem;
  /** The folder of the server that is there already and its address with the code */
  server: string;
  address: string;
  needsPassword: boolean;
}

export function computerFrom(said: string): Computer {
  const lines = new Map(said.split('\n').filter((line) => line.includes('=')).map((line) => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1).trim()];
  }));
  const value = (name: string) => lines.get(name) ?? '';
  const mac = value('kind').startsWith('Darwin');
  const [card, megabytes] = value('card').split(/,\s*(?=\d+$)/);
  const problem: Problem | undefined = !['Darwin arm64', 'Linux x86_64', 'Linux aarch64'].includes(value('kind')) || value('systemd') === 'no'
    ? 'unsupported' : value('user') === '0' ? 'root' : value('sudo') === 'none' ? 'no-sudo' : undefined;
  return {
    name: value('name').replace(/\.local$/, ''),
    system: value('system') || value('kind'),
    chip: mac ? value('chip') : card,
    modelsGb: mac ? (Number(value('memory')) / 2 ** 30) * 0.6 : Math.round(Number(megabytes ?? 0) / 1024), // as in server/manage.py
    freeGb: Math.floor(Number(value('free')) / 2 ** 20),
    problem,
    server: value('server'),
    address: value('address'),
    needsPassword: value('sudo') === 'password',
  };
}

// --- The talking model ---

export interface TalkModel { id: string; title: string; diskGb: number; videoGb: number; recommended: boolean }

/** tested: our test talks went well with it. fits: there is enough memory. slow: there is not, a part works on the processor */
export type Fit = 'tested' | 'fits' | 'slow';

export const fitOf = (model: TalkModel, gb: number): Fit => (model.videoGb > gb ? 'slow' : model.recommended ? 'tested' : 'fits');

/** The one to begin with: tested, else the biggest that fits, else the smallest */
export function bestModel(models: TalkModel[], gb: number): TalkModel {
  const bySize = models.toSorted((a, b) => b.videoGb - a.videoGb);
  return bySize.find((model) => fitOf(model, gb) === 'tested') ?? bySize.find((model) => fitOf(model, gb) === 'fits') ?? bySize.at(-1)!;
}

/** With the libraries, speech, the memory and Ollama. On Linux Ollama brings the libraries of NVIDIA */
export const spaceFor = (model: TalkModel, { system }: Computer) => Math.ceil(model.diskGb + (system.startsWith('macOS') ? 4 : 7));

// --- The installation ---

export const STAGES = ['files', 'system', 'libraries', 'ollama', 'models', 'switch', 'service', 'start', 'done'] as const;
export type Stage = typeof STAGES[number];

/** What the person reads about each. The last one is said apart */
export const STAGE_TEXTS: Record<Exclude<Stage, 'done'>, Key> = {
  files: 'install.stage.files',
  system: 'install.stage.system',
  libraries: 'install.stage.libraries',
  ollama: 'install.stage.ollama',
  models: 'install.stage.models',
  switch: 'update.stage.switch',
  service: 'install.stage.service',
  start: 'install.stage.start',
};

/** Those a person sees. An update brings no Ollama, an installation has no version before it */
export const stagesOf = ({ update }: Pick<Installation, 'update'>): Exclude<Stage, 'done'>[] =>
  STAGES.filter((stage) => stage !== 'done' && stage !== (update ? 'ollama' : 'switch')) as Exclude<Stage, 'done'>[];

/** Until then the server works as before and an update may be stopped, after that it has to come to an end */
export const mayStop = ({ update, stage }: Pick<Installation, 'update' | 'stage'>) => !update || STAGES.indexOf(stage) < STAGES.indexOf('switch');

export interface Installation {
  /** A newer version over one that is there */
  update: boolean;
  /** '' is this Mac */
  computer: string;
  running: boolean;
  stage: Stage;
  /** What is being downloaded now, in megabytes. Without a name it is a share of a hundred */
  model: string;
  have: number;
  total: number;
  problem?: Problem;
  /** What the installer says, for the curious */
  lines: string[];
}

const KEPT_LINES = 300;
/** The address with the code of an encrypted server */
const CODE = /#[\w-]{22}\.[\w-]{22}/;

/** One line of server/install.sh. Those with @ are for us; the one with the code is a secret and is not shown */
export function hear(now: Installation, line: string): Installation {
  const [, word, rest] = /^@(\w+) ?(.*)$/.exec(line) ?? [];
  if (word === 'step') return STAGES.includes(rest as Stage) ? { ...now, stage: rest as Stage, model: '', have: 0, total: 0 } : now;
  if (word === 'model') return { ...now, model: rest, have: 0, total: 0 };
  if (word === 'progress') {
    const [, have, total] = /^(\d+) of (\d+) MB$/.exec(rest) ?? [];
    return total ? { ...now, have: Number(have), total: Number(total) } : now;
  }
  if (word === 'problem') return { ...now, problem: rest in PROBLEMS ? rest as Problem : 'other' };
  if (word || !line.trim() || CODE.test(line)) return now;
  const share = /^[#=\s-]*(\d+)\.\d%$/.exec(line)?.[1]; // curl in the installer of Ollama draws a line
  if (share) return { ...now, model: '', have: Number(share), total: 100 };
  return { ...now, lines: [...now.lines, line.trimEnd()].slice(-KEPT_LINES) };
}

// --- A server that is older than the app ---

/** By whom the server was installed: the app updates only its own ones */
export type InstalledBy = 'app' | 'docker' | 'hand';

export interface OldServer {
  /** '': from before servers told their version, 0.1.1 or older */
  from: string;
  to: string;
  /** Of the old ones nobody knows, they are looked at first */
  by: InstalledBy;
  /** '' is this computer */
  host: string;
}

/** "0.1.10" is newer than "0.1.9". One without a version is older than any other */
export function isOlder(one: string, other: string): boolean {
  const numbers = (version: string) => version.split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  if (!one) return Boolean(other);
  const [a, b] = [numbers(one), numbers(other)];
  const at = b.findIndex((number, i) => number !== (a[i] ?? 0));
  return at >= 0 && (a[at] ?? 0) < b[at];
}
