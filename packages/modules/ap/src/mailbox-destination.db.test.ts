/**
 * SS-PLAT-207 — the guarded IMAP connector against a real loopback TLS socket (T-0237, ADR-0111
 * rule 2, RQ-0193). Lives in the `db` project because it opens a loopback socket. By default the
 * loopback server cannot be reached at all (by IP or by a name that resolves to it); with the
 * install switch the connector reaches the address its own lookup checked (the name itself does
 * not exist in DNS) and still refuses the self-signed certificate before any IMAP byte is sent.
 */
import { createServer, type Server } from 'node:tls';
import {
  generateTestKeyPair,
  selfSignedCertificate,
} from '@ledgerforce/connector-salesforce/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImapClient, ImapError } from './imap-client.ts';
import {
  MailboxDestinationError,
  pinnedTlsTransport,
  resolveMailboxDestination,
  type MailboxLookup,
} from './mailbox-destination.ts';

let server: Server;
let port = 0;
let connections = 0;
let received = 0;

beforeAll(async () => {
  const keys = generateTestKeyPair();
  const cert = selfSignedCertificate(
    keys,
    new Date(Date.now() - 86_400_000),
    new Date(Date.now() + 86_400_000),
    'localhost',
  );
  server = createServer({ key: keys.privateKeyPem, cert }, (sock) => {
    sock.on('data', (d: Buffer) => {
      received += d.length;
    });
    sock.on('error', () => undefined);
    sock.write('* OK fake ready\r\n');
  });
  server.on('connection', () => {
    connections += 1;
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  port = typeof addr === 'object' && addr ? addr.port : 0;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Like the guarded connector, but on the loopback server's ephemeral port (993 needs root). */
const connectorFor = (host: string, allowPrivate: boolean, lookup?: MailboxLookup) => async () =>
  pinnedTlsTransport(5_000)({
    address: await resolveMailboxDestination(host, {
      allowPrivate,
      ...(lookup ? { lookup } : {}),
    }),
    host,
    port,
  });

const rebound: MailboxLookup = () => Promise.resolve([{ address: '127.0.0.1', family: 4 }]);

describe('SS-PLAT-207: the guarded connector on a real socket', () => {
  it('SS-PLAT-207 by default loopback is refused by IP, by localhost and by a name resolving to it; nothing connects', async () => {
    for (const c of [connectorFor('127.0.0.1', false), connectorFor('localhost', false)]) {
      const err = await ImapClient.connect(c).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(MailboxDestinationError);
    }
    // A name resolving to it answers like a name that does not resolve (r13 F4).
    const named = await ImapClient.connect(connectorFor('imap.rebind.test', false, rebound)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(named).toBeInstanceOf(ImapError);
    expect((named as ImapError).kind).toBe('connect_failed');
    expect(connections).toBe(0);
  });

  it('SS-PLAT-207 with the install switch it connects to the checked address and still refuses a self-signed certificate', async () => {
    const err = await ImapClient.connect(connectorFor('imap.rebind.test', true, rebound)).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ImapError);
    expect((err as ImapError).kind).toBe('tls_failed');
    expect(connections).toBe(1);
    expect(received).toBe(0);
  });
});
