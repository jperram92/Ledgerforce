/**
 * Network helpers shared by the API and the modules (no browser use: needs `node:net`).
 */
import { isIPv4, isIPv6 } from 'node:net';

/**
 * The key one network client is counted under (T-0418, T-0421; RQ-0242 F14, F16): an IPv4
 * address as is (`::ffff:`-mapped IPv4 folded to it), an IPv6 address as its /64 — one subscriber
 * holds at least a /64 (RFC 4291, RFC 6177), so its 2^64 addresses share one key. Brackets and a
 * zone id are ignored. Anything that is not an address is used as given.
 *
 * Used by the SES certificate budget (`certificateBudgetKey`) and by the `inbound_email` rate
 * class and per-client upload slot (`inboundClientKey`), so the two can never key differently.
 */
export function clientNetworkKey(client: string): string {
  let a = client.trim().toLowerCase();
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (isIPv4(a)) return a;
  if (!isIPv6(a)) return client;
  if (a.startsWith('::ffff:') && isIPv4(a.slice(7))) return a.slice(7);
  // A trailing dotted IPv4 (e.g. 64:ff9b::198.51.100.7) only touches the low 32 bits.
  const lastColon = a.lastIndexOf(':');
  if (a.includes('.', lastColon)) a = `${a.slice(0, lastColon + 1)}0:0`;
  const halves = a.split('::');
  const head = (halves[0] ?? '') === '' ? [] : (halves[0] ?? '').split(':');
  const tail = halves.length < 2 || (halves[1] ?? '') === '' ? [] : (halves[1] ?? '').split(':');
  const groups =
    halves.length < 2
      ? head
      : [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  const prefix = groups.slice(0, 4).map((g) => Number.parseInt(g, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}
