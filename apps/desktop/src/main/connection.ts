/**
 * Which address of the server to use: the cable if it is plugged in and the server answers there, else the usual one.
 */
import { BlockList, connect, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { connect as connectEncrypted } from 'node:tls';

/** The cable answers within a millisecond; silence for this long means it is not there */
const PROBE_MS = 300;
/** For this long we do not go back to a cable that answers but does not open a conversation */
const CABLE_REST_MS = 10 * 60_000;

const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');
const family = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

/**
 * Whether the Mac has its own address in the same network. If not, the request would go through the router, and anyone
 * could answer
 */
export function isNearby(rawUrl: string, interfaces = networkInterfaces()): boolean {
  if (!URL.canParse(rawUrl)) return false;
  const host = hostOf(new URL(rawUrl));
  if (!isIP(host)) return true; // a name, not an address: nothing to compare
  return Object.values(interfaces).flat().some((own) => {
    if (!own?.cidr) return false;
    const net = new BlockList();
    net.addSubnet(own.address, Number(own.cidr.split('/')[1]), family(own.address));
    return net.check(host, family(host));
  });
}

export function canReach(rawUrl: string, timeoutMs = PROBE_MS): Promise<boolean> {
  if (!URL.canParse(rawUrl)) return Promise.resolve(false);
  const url = new URL(rawUrl);
  return new Promise((done) => {
    const socket = connect({ host: hostOf(url), port: Number(url.port) || (url.protocol === 'wss:' ? 443 : 80) });
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      done(ok);
    };
    const timer = setTimeout(finish, timeoutMs, false);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/** The certificate the server shows, in PEM. It is only looked at here, nothing is sent. null: no encrypted answer */
export function certificateOf(rawUrl: string, timeoutMs = 3000): Promise<string | null> {
  if (!URL.canParse(rawUrl)) return Promise.resolve(null);
  const url = new URL(rawUrl);
  return new Promise((done) => {
    const socket = connectEncrypted({ host: hostOf(url), port: Number(url.port) || 443, rejectUnauthorized: false });
    const finish = (certificate: string | null) => {
      clearTimeout(timer);
      socket.destroy();
      done(certificate);
    };
    const timer = setTimeout(finish, timeoutMs, null);
    socket.once('secureConnect', () => finish(socket.getPeerX509Certificate()?.toString() ?? null));
    socket.once('error', () => finish(null));
  });
}

export interface ServerAddresses { wsUrl: string; cableUrl: string }

export class ServerRoute {
  /** The last chosen address */
  url = '';
  private refusedAt = -Infinity;
  private cableAnswered = true;
  private addresses: () => ServerAddresses;
  private report: (cableAnswers: boolean) => void;

  /** report: the cable is plugged in, and the server stopped or started answering on it */
  constructor(addresses: () => ServerAddresses, report: (cableAnswers: boolean) => void = () => {}) {
    this.addresses = addresses;
    this.report = report;
  }

  /** failures: how many times in a row the connection failed, counting the break after which we reconnect */
  async pick(failures = 0): Promise<string> {
    const { wsUrl, cableUrl } = this.addresses();
    if (failures > 1 && this.url === cableUrl) this.refusedAt = Date.now();
    // The cable may answer and still refuse, so after two failures the addresses take turns
    const usualTurn = failures > 0 && failures % 2 === 0;
    this.url = !usualTurn && await this.cableAnswers() ? cableUrl : wsUrl;
    return this.url;
  }

  /** Whether to move to the cable: the conversation goes another way, and the cable answers again */
  async cableIsBack(current: string): Promise<boolean> {
    return current !== this.addresses().cableUrl
      && Date.now() - this.refusedAt > CABLE_REST_MS
      && this.cableAnswers();
  }

  private async cableAnswers(): Promise<boolean> {
    const { cableUrl } = this.addresses();
    if (!cableUrl || !isNearby(cableUrl)) return false;
    const answers = await canReach(cableUrl);
    if (answers !== this.cableAnswered) this.report(answers);
    this.cableAnswered = answers;
    return answers;
  }
}
