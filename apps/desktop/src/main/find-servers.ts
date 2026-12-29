/** Looks for servers of the companion: on this Mac, at the known addresses, in Tailscale, among the computers of ssh and nearby. */
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { t } from '../i18n/index.ts';
import { isRightCertificate } from '../server-code.ts';
import {
  type Answer, type Candidate, type FoundServer, groupServers, type KnownComputer, neighbours, SERVER_PORT, sshNames, sshTarget, tailnet,
} from '../servers.ts';
import { canReach, certificateOf } from './connection.ts';
import { OLD_NAME } from './old-name.ts';
import { LINUX } from './system.ts';

const LOCAL = '127.0.0.1';
const PROGRAM_MS = 4000;
/** Through Tailscale the first answer may take a second */
const REACH_MS = 1500;
const ANSWER_MS = 3000;
const MOST_NAMES = 20;
const TAILSCALE = ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];

/** What a program prints, nothing if it is not there */
const said = (program: string, ...args: string[]) =>
  new Promise<string>((done) => { execFile(program, args, { timeout: PROGRAM_MS, maxBuffer: 1 << 24 }, (_e, out) => done(out || '')); });

/** The computers of ~/.ssh/config: the name there, the real address, the user. Two names of one computer are one */
async function sshComputers(): Promise<{ name: string; host: string; user: string }[]> {
  const file = join(homedir(), '.ssh', 'config');
  const names = existsSync(file) ? sshNames(readFileSync(file, 'utf8')).slice(0, MOST_NAMES) : [];
  const all = await Promise.all(names.map(async (name) => ({ name, ...sshTarget(await said('/usr/bin/ssh', '-G', name)) })));
  return all.filter(({ host }, i) => host && host !== 'github.com' && all.findIndex((other) => other.host === host) === i);
}

const tailscale = async () => {
  const program = TAILSCALE.find((path) => existsSync(path));
  return program ? tailnet(await said(program, 'status', '--json')) : [];
};

/** The computers to offer for an installation. A phone or a PC with Windows would not do */
export async function knownComputers(): Promise<KnownComputer[]> {
  const [ssh, tail] = await Promise.all([sshComputers(), tailscale()]);
  return [
    ...ssh.map(({ name, host, user }) => ({ host: name, title: name, user, address: host })),
    ...tail.filter(({ host, title, system }) => ['linux', 'macOS'].includes(system) && !ssh.some((one) => one.host === host || one.host === title))
      .map(({ host, title }) => ({ host, title, user: '', address: host })),
  ];
}

/** What is at this address. null: nothing, or not ours */
export async function askServer({ host, title }: Candidate, code: string, port = SERVER_PORT): Promise<Answer | null> {
  const at = `${host}:${port}`;
  const address = `ws://${at}/client-ws`;
  if (!await canReach(address, REACH_MS)) return null;
  try {
    const answer = await fetch(`http://${at}/setup`, { headers: { 'X-Ledgewick-App': '1' }, signal: AbortSignal.timeout(ANSWER_MS) });
    if (answer.status === 403 && await answer.text() === 'Forbidden') return { host, title, address, state: 'refused', key: host };
    const { set_up: setUp, computer } = await answer.json() as { set_up?: unknown; computer?: unknown };
    if (typeof setUp !== 'boolean') return null;
    const name = typeof computer === 'string' ? computer.replace(/\.local$/, '') : '';
    return { host, title: host === LOCAL ? title : name || title, address, state: 'ready', key: name || host };
  } catch {
    // An encrypted server does not understand this question
  }
  const certificate = await certificateOf(`wss://${at}`, ANSWER_MS);
  if (!certificate) return null;
  const { subject, raw } = new X509Certificate(certificate);
  if (!['CN=Ledgewick', `CN=${OLD_NAME}`].includes(subject)) return null; // a certificate stays for the life of a server
  return {
    host, title, address: address.replace('ws:', 'wss:'), key: createHash('sha256').update(raw).digest('hex'),
    state: isRightCertificate(certificate, code) ? 'ready' : 'code',
  };
}

export async function findServers(used: { wsUrl: string; cableUrl: string; serverCode: string }): Promise<FoundServer[]> {
  const known = [used.wsUrl, used.cableUrl].filter((address) => URL.canParse(address)).map((address) => new URL(address));
  const [ssh, tail, near] = await Promise.all([sshComputers(), tailscale(), (LINUX ? said('ip', '-4', 'neigh') : said('/usr/sbin/arp', '-an')).then(neighbours)]);
  const candidates: (Candidate & { port?: number })[] = [
    { host: LOCAL, title: t('setup.server.this-mac') },
    ...known.map(({ hostname, port }) => ({ host: hostname, title: hostname, port: Number(port) || undefined })),
    ...ssh.map(({ name, host }) => ({ host, title: name })),
    ...tail,
    ...near.map((host) => ({ host, title: host })),
  ];
  const named = (host: string) => [...ssh.map(({ name, host: at }) => ({ host: at, title: name })), ...tail].find((one) => one.host === host)?.title;
  const once = candidates.filter((one, i) => candidates.findIndex((other) => other.host === one.host && (other.port ?? SERVER_PORT) === (one.port ?? SERVER_PORT)) === i);
  const answers = await Promise.all(once.map((one) => askServer({ host: one.host, title: named(one.host) ?? one.title }, used.serverCode, one.port).catch(() => null)));
  return groupServers(answers.filter((answer) => answer !== null), [used.wsUrl, used.cableUrl]);
}
