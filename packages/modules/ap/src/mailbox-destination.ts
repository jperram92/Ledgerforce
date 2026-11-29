/**
 * Where the bills mailbox client may connect (T-0237, ADR-0111 rule 2, RQ-0193, DL-0990).
 *
 * "Test connection" (and, from T-0251, the poller) opens a connection to a host an administrator
 * typed. Without a guard that is an SSRF / port-scan oracle into the deployment's own network
 * (RQ-0193 F1). The rules:
 * - port 993 only (implicit-TLS IMAP, RFC 8314);
 * - `localhost` and `*.localhost` are refused by name (RFC 6761);
 * - the name is resolved once (all addresses) and refused when ANY address is not globally
 *   reachable — the IANA special-purpose registries (RFC 6890), with IPv4-mapped (::ffff:0:0/96)
 *   and NAT64 (64:ff9b::/96) addresses judged by the IPv4 they embed;
 * - the socket connects to the address that was checked (no second lookup, so no DNS rebinding
 *   window) while TLS SNI and certificate verification use the host name (OWASP SSRF cheat sheet);
 * - the install setting `LF_MAILBOX_ALLOW_PRIVATE_HOSTS` (allowPrivate) lifts the address and
 *   localhost checks for on-premises mail servers; never a tenant setting.
 * A refusal of a typed localhost, IP literal or port is `host_not_allowed` with a fixed message
 * (never the host or an address); a name that resolves to a non-public address answers
 * `connect_failed`, exactly as a name that does not resolve (r13 F4, ADR-0111 addendum).
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import { checkServerIdentity, connect as tlsConnect } from 'node:tls';
import { ImapConnectRefusal, ImapError, type ImapConnector } from './imap-client.ts';

export const IMAP_TLS_PORT = 993;

/**
 * The install switch `LF_MAILBOX_ALLOW_PRIVATE_HOSTS` (ADR-0111 rule 2 and addendum): `true`
 * lets mailboxes be on private or loopback addresses. For single-tenant / self-hosted installs
 * only — on a shared install it gives every tenant reach into the internal network on port 993
 * (r13 F7). Read the same way by the API and the worker; anything but true/false/unset throws.
 */
export function allowPrivateMailHostsFromEnv(env: Record<string, string | undefined>): boolean {
  const raw = env['LF_MAILBOX_ALLOW_PRIVATE_HOSTS'];
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error('LF_MAILBOX_ALLOW_PRIVATE_HOSTS must be true or false');
}

export class MailboxDestinationError extends ImapConnectRefusal {
  readonly kind = 'host_not_allowed' as const;
  constructor() {
    super('the mail server address is not allowed');
    this.name = 'MailboxDestinationError';
  }
}

/** All addresses of a name, like `dns.promises.lookup(host, {all: true})`. */
export type MailboxLookup = (
  host: string,
) => Promise<readonly { address: string; family: number }[]>;

/** Opens the (TLS) stream to a checked address; `host` is for SNI and certificate checks. */
export type MailboxTransport = (t: {
  address: string;
  host: string;
  port: number;
}) => Promise<Duplex>;

export interface DestinationOptions {
  /** Install switch `LF_MAILBOX_ALLOW_PRIVATE_HOSTS`: private and loopback addresses allowed. */
  readonly allowPrivate: boolean;
  readonly lookup?: MailboxLookup;
}

const V4: [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];
const V6: [string, number][] = [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
];

const blocked = new BlockList();
for (const [net, prefix] of V4) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of V6) blocked.addSubnet(net, prefix, 'ipv6');

/**
 * IPv6 is public only inside global unicast 2000::/3 (security review r13 F3/F5): everything
 * else — IPv4-compatible ::/96, IPv4-translated ::ffff:0:0:0/96, 5f00::/16 and any future
 * reservation outside 2000::/3 — is refused; inside it the V6 blocks above (with 3fff::/20)
 * still apply.
 */
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/** The 8 hextets of an IPv6 address (expanded), or null. */
function hextets(ip: string): number[] | null {
  let text = ip.toLowerCase();
  // A trailing dotted IPv4 (e.g. ::ffff:1.2.3.4) becomes two hextets.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const parts = (dotted[2] ?? '').split('.').map(Number);
    text = `${dotted[1] ?? ''}${(((parts[0] ?? 0) << 8) | (parts[1] ?? 0)).toString(16)}:${(((parts[2] ?? 0) << 8) | (parts[3] ?? 0)).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const a = head === '' ? [] : head.split(':');
  const b = tail === undefined || tail === '' ? [] : tail.split(':');
  const fill = tail === undefined ? 0 : 8 - a.length - b.length;
  const all = [...a, ...Array<string>(Math.max(fill, 0)).fill('0'), ...b];
  if (all.length !== 8) return null;
  return all.map((h) => Number.parseInt(h, 16));
}

/** The IPv4 an IPv4-mapped or NAT64 (64:ff9b::/96) address embeds, else null. */
function embeddedV4(ip: string): string | null {
  const h = hextets(ip);
  if (!h) return null;
  const mapped = h.slice(0, 5).every((x) => x === 0) && h[5] === 0xffff;
  const nat64 = h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0);
  if (!mapped && !nat64) return null;
  const hi = h[6] ?? 0;
  const lo = h[7] ?? 0;
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** True only for a globally reachable unicast IP address (RQ-0193 F2). */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return !blocked.check(ip, 'ipv4');
  if (family !== 6) return false;
  const v4 = embeddedV4(ip);
  if (v4 !== null) return !blocked.check(v4, 'ipv4');
  return globalUnicast.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
}

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

const isLocalhostName = (name: string): boolean => {
  const n = name.toLowerCase().replace(/\.$/, '');
  return n === 'localhost' || n.endsWith('.localhost');
};

/**
 * Why a host may not be saved as a mailbox server, or null: a host name of RFC 1123 labels or an
 * IP literal (no port, no brackets); localhost and non-public IP literals only with the install
 * switch. Names that resolve to private addresses are caught at connection time.
 */
export function mailboxHostRefusal(host: string, o: { allowPrivate: boolean }): string | null {
  if (isIP(host) !== 0) {
    return o.allowPrivate || isPublicAddress(host)
      ? null
      : 'host must not be a private, loopback or reserved address';
  }
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name.length === 0 || name.length > 253 || !name.split('.').every((l) => LABEL.test(l))) {
    return 'host must be a host name (letters, digits, hyphens and dots) or an IP address';
  }
  if (!o.allowPrivate && isLocalhostName(name)) return 'host must not be localhost';
  return null;
}

const systemLookup: MailboxLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * The address to connect to: the first one of the name, after every address of the name passed
 * the check. Throws MailboxDestinationError (refused) or ImapError connect_failed (no answer).
 */
export async function resolveMailboxDestination(
  host: string,
  o: DestinationOptions,
): Promise<string> {
  if (mailboxHostRefusal(host, o) !== null) throw new MailboxDestinationError();
  if (isIP(host) !== 0) return host;
  let found: readonly { address: string }[];
  try {
    found = await (o.lookup ?? systemLookup)(host);
  } catch {
    throw new ImapError('connect_failed');
  }
  const first = found[0];
  if (!first) throw new ImapError('connect_failed');
  if (!o.allowPrivate && found.some((a) => !isPublicAddress(a.address))) {
    // The same answer as a name that does not resolve (security review r13 F4): a tenant cannot
    // tell an internal name from a missing one. Nothing connects.
    throw new ImapError('connect_failed');
  }
  return first.address;
}

const TLS_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/**
 * Implicit TLS to a checked address with certificate and host-name verification against the
 * host name (never the address unless the host is an IP literal). Never disabled.
 */
export function pinnedTlsTransport(timeoutMs = 10_000): MailboxTransport {
  return ({ address, host, port }) =>
    new Promise((resolve, reject) => {
      const sock = tlsConnect({
        host: address,
        port,
        ...(isIP(host) === 0 ? { servername: host } : {}),
        rejectUnauthorized: true,
        checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
      });
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new ImapError('timeout'));
      }, timeoutMs);
      sock.once('secureConnect', () => {
        clearTimeout(timer);
        resolve(sock);
      });
      sock.once('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(new ImapError(TLS_CODES.has(e.code ?? '') ? 'tls_failed' : 'connect_failed'));
      });
    });
}

/** An ImapConnector that applies the destination rules before any byte is sent. */
export function guardedImapConnector(
  host: string,
  port: number,
  o: DestinationOptions & { readonly transport?: MailboxTransport },
): ImapConnector {
  return async () => {
    if (port !== IMAP_TLS_PORT) throw new MailboxDestinationError();
    const address = await resolveMailboxDestination(host, o);
    return (o.transport ?? pinnedTlsTransport())({ address, host, port });
  };
}
