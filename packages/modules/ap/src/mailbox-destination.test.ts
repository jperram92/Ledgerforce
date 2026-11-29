/**
 * SS-PLAT-207 — the IMAP destination guard (T-0237, ADR-0111 rule 2, RQ-0193 F1–F4, DL-0990).
 * Port 993 only; a host is refused when it is `localhost`/`*.localhost` or when any address it
 * resolves to is not globally reachable (IANA special-purpose registries; IPv4-mapped and NAT64
 * judged by the embedded IPv4); the connection goes to the address that was checked, never
 * through a second lookup; the install switch allows private addresses. No network: lookups and
 * the transport are injected.
 */
import { duplexPair } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  allowPrivateMailHostsFromEnv,
  guardedImapConnector,
  IMAP_TLS_PORT,
  isPublicAddress,
  MailboxDestinationError,
  mailboxHostRefusal,
  resolveMailboxDestination,
  type MailboxLookup,
} from './mailbox-destination.ts';
import { ImapError } from './imap-client.ts';

const lookupOf =
  (table: Record<string, string[]>): MailboxLookup =>
  (host) => {
    const found = table[host];
    if (!found) return Promise.reject(Object.assign(new Error('nope'), { code: 'ENOTFOUND' }));
    return Promise.resolve(
      found.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };

describe('SS-PLAT-207: which addresses are public', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.8.9.10',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.10',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '64:ff9b::7f00:1',
    '64:ff9b:1::1',
    '100::1',
    '2001::1',
    '2001:db8::1',
    '2002:c000:0201::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    // Security review r13 F3/F5: IPv4-compatible (::/96), IPv4-translated (::ffff:0:0:0/96) and
    // anything outside global unicast 2000::/3 (e.g. 3fff::/20 RFC 9637, 5f00::/16 RFC 9602).
    '::127.0.0.1',
    '::7f00:1',
    '::a00:1',
    '::a9fe:a9fe',
    '::ffff:0:7f00:1',
    '::ffff:0:a9fe:a9fe',
    '3fff::1',
    '5f00::1',
    '4000::1',
    'e000::1',
  ])('SS-PLAT-207 %s is not public', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '52.97.0.1',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '192.169.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.254',
    '2603:1036::1',
    '2a00:1450:4001::6d',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
  ])('SS-PLAT-207 %s is public', (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it('SS-PLAT-207 something that is not an IP address is never public', () => {
    expect(isPublicAddress('imap.example.com')).toBe(false);
    expect(isPublicAddress('')).toBe(false);
    expect(isPublicAddress('1.2.3')).toBe(false);
  });
});

describe('SS-PLAT-207: the host check at save time', () => {
  it('SS-PLAT-207 accepts host names and public IP literals', () => {
    for (const h of ['imap.harbour.example', 'mail.example.com', 'IMAP.Example.COM', '8.8.8.8']) {
      expect(mailboxHostRefusal(h, { allowPrivate: false })).toBeNull();
    }
  });

  it('SS-PLAT-207 refuses localhost, private IP literals, bad syntax and ports in the name', () => {
    for (const h of [
      'localhost',
      'LOCALHOST',
      'localhost.',
      'db.localhost',
      '127.0.0.1',
      '10.0.0.5',
      '169.254.169.254',
      '[::1]',
      '::1',
      'fd00::1',
      'imap.example.com:143',
      'imap..example.com',
      '-imap.example.com',
      'imap_example.com',
      'imap.example.com/x',
      '',
      'a'.repeat(254),
    ]) {
      expect(mailboxHostRefusal(h, { allowPrivate: false }), h).not.toBeNull();
    }
  });

  it('SS-PLAT-207 the install switch allows private IP literals and localhost', () => {
    for (const h of ['10.0.0.5', '127.0.0.1', 'localhost', 'fd00::1']) {
      expect(mailboxHostRefusal(h, { allowPrivate: true }), h).toBeNull();
    }
    expect(mailboxHostRefusal('imap.example.com:143', { allowPrivate: true })).not.toBeNull();
  });
});

describe('SS-PLAT-207: resolving a destination', () => {
  const lookup = lookupOf({
    'imap.harbour.example': ['52.97.0.1', '2603:1036::1'],
    'intranet.harbour.example': ['10.0.0.5'],
    'mixed.harbour.example': ['52.97.0.2', '127.0.0.1'],
    'metadata.harbour.example': ['169.254.169.254'],
    'mapped.harbour.example': ['::ffff:192.168.0.10'],
  });

  it('SS-PLAT-207 a public name answers its first checked address', async () => {
    await expect(
      resolveMailboxDestination('imap.harbour.example', { allowPrivate: false, lookup }),
    ).resolves.toBe('52.97.0.1');
  });

  it('SS-PLAT-207 a typed localhost or non-public IP literal is refused (host_not_allowed)', async () => {
    for (const h of ['localhost', '127.0.0.1', '::a9fe:a9fe']) {
      const e = await resolveMailboxDestination(h, { allowPrivate: false, lookup }).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e, h).toBeInstanceOf(MailboxDestinationError);
      expect((e as MailboxDestinationError).kind).toBe('host_not_allowed');
      expect((e as Error).message).not.toContain(h);
    }
  });

  it('SS-PLAT-207 a name with any non-public address is refused exactly like a name that does not resolve (r13 F4)', async () => {
    const unknown = await resolveMailboxDestination('nowhere.harbour.example', {
      allowPrivate: false,
      lookup,
    }).then(
      () => null,
      (x: unknown) => x,
    );
    for (const h of [
      'intranet.harbour.example',
      'mixed.harbour.example',
      'metadata.harbour.example',
      'mapped.harbour.example',
    ]) {
      const e = await resolveMailboxDestination(h, { allowPrivate: false, lookup }).then(
        () => null,
        (x: unknown) => x,
      );
      expect(e, h).toBeInstanceOf(ImapError);
      expect(e).toEqual(unknown);
      expect((e as ImapError).kind).toBe('connect_failed');
      expect((e as Error).message).toBe((unknown as Error).message);
    }
  });

  it('SS-PLAT-207 an IP literal is checked without a lookup', async () => {
    const never: MailboxLookup = () => Promise.reject(new Error('looked up'));
    await expect(
      resolveMailboxDestination('8.8.8.8', { allowPrivate: false, lookup: never }),
    ).resolves.toBe('8.8.8.8');
  });

  it('SS-PLAT-207 an unknown name is connect_failed; the install switch allows private addresses', async () => {
    const e = await resolveMailboxDestination('nowhere.harbour.example', {
      allowPrivate: false,
      lookup,
    }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(ImapError);
    expect((e as ImapError).kind).toBe('connect_failed');
    await expect(
      resolveMailboxDestination('intranet.harbour.example', { allowPrivate: true, lookup }),
    ).resolves.toBe('10.0.0.5');
  });
});

describe('SS-PLAT-207: the guarded connector', () => {
  it('SS-PLAT-207 connects to the checked address on 993 with the host name kept for TLS', async () => {
    const calls: { address: string; host: string; port: number }[] = [];
    let lookups = 0;
    const lookup: MailboxLookup = () => {
      lookups += 1;
      // A rebinding resolver: public first, loopback afterwards.
      return Promise.resolve([{ address: lookups === 1 ? '52.97.0.1' : '127.0.0.1', family: 4 }]);
    };
    const connect = guardedImapConnector('imap.harbour.example', IMAP_TLS_PORT, {
      allowPrivate: false,
      lookup,
      transport: (t) => {
        calls.push(t);
        return Promise.resolve(duplexPair()[0]);
      },
    });
    await connect();
    expect(calls).toEqual([{ address: '52.97.0.1', host: 'imap.harbour.example', port: 993 }]);
    expect(lookups).toBe(1);
  });

  it('SS-PLAT-207 refuses any other port and a refused host before the transport is used', async () => {
    let used = 0;
    const transport = () => {
      used += 1;
      return Promise.resolve(duplexPair()[0]);
    };
    const lookup = lookupOf({ 'intranet.harbour.example': ['10.0.0.5'] });
    for (const [host, port] of [
      ['imap.harbour.example', 143],
      ['imap.harbour.example', 22],
      ['intranet.harbour.example', 993],
    ] as const) {
      const e = await guardedImapConnector(host, port, {
        allowPrivate: false,
        lookup,
        transport,
      })().then(
        () => null,
        (x: unknown) => x,
      );
      expect(e, `${host}:${String(port)}`).toBeInstanceOf(
        host === 'intranet.harbour.example' ? ImapError : MailboxDestinationError,
      );
    }
    expect(used).toBe(0);
  });
});

describe('SS-PLAT-207: the install switch from the environment (API and worker alike)', () => {
  it('SS-PLAT-207 only true or false; unset is false', () => {
    expect(allowPrivateMailHostsFromEnv({})).toBe(false);
    expect(allowPrivateMailHostsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: '' })).toBe(false);
    expect(allowPrivateMailHostsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'false' })).toBe(false);
    expect(allowPrivateMailHostsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'true' })).toBe(true);
    for (const bad of ['1', 'yes', 'TRUE ', 'on']) {
      expect(() => allowPrivateMailHostsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: bad })).toThrow(
        /LF_MAILBOX_ALLOW_PRIVATE_HOSTS must be true or false/,
      );
    }
  });
});
