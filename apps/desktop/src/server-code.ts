/**
 * A server with an encrypted connection has a certificate of its own, which nobody has signed. Its code, pasted after the address
 * as `<address>#<fingerprint>.<key>`, says which certificate is the right one and lets the app in. See server/companion/pairing.py.
 */
import { createHash, X509Certificate } from 'node:crypto';

const FINGERPRINT_BYTES = 16;

/** The address as it is kept, and the code apart: it is a secret and goes only to the server */
export function takeCode(address: string): { wsUrl: string; serverCode: string } {
  const [wsUrl, serverCode = ''] = address.split('#');
  return { wsUrl, serverCode };
}

/** The certificate a server has shown, in PEM: is it the one from the code */
export function isRightCertificate(certificate: string, code: string): boolean {
  const [fingerprint] = code.split('.');
  if (!fingerprint) return false;
  try {
    const { raw } = new X509Certificate(certificate);
    return createHash('sha256').update(raw).digest().subarray(0, FINGERPRINT_BYTES).toString('base64url') === fingerprint;
  } catch {
    return false;
  }
}

/** What to add to a request: the key goes only to our server and only through an encrypted connection */
export function keyHeader(address: string, servers: string[], code: string): Record<string, string> {
  const key = code.split('.')[1];
  if (!key || !URL.canParse(address)) return {};
  const { protocol, host } = new URL(address);
  const ours = servers.some((server) => URL.canParse(server) && new URL(server).protocol === 'wss:' && new URL(server).host === host);
  return ours && (protocol === 'wss:' || protocol === 'https:') ? { 'X-Ledgewick-Key': key } : {};
}
