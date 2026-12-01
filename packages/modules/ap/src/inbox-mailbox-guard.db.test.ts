/**
 * SS-PLAT-207 — the poller is guarded too (T-0237 security review r13 F2, ADR-0111 addendum,
 * DL-0998): without an injected connector, pollBillsMailbox connects through the destination
 * guard. A stored loopback / localhost host (rows saved before the API's host check, or through
 * the module directly) is refused before any socket opens and recorded as host_not_allowed (T-0251,
 * migration 0091, DL-1071; until then the DL-0998 stop-gap stored connect_failed); the cursor
 * does not move. Real PostgreSQL as lf_app.
 */
import { createServer, type Server } from 'node:net';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { listBillsMailboxes, pollBillsMailbox, saveBillsMailbox } from './inbox-mailbox.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: Buffer.alloc(32, 7).toString('base64') } }),
);
let f: LedgerFixture;
let listener: Server;
let connections = 0;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000023711');
  // Anything that reaches loopback would be counted here (port 993 itself needs root).
  listener = createServer((s) => {
    connections += 1;
    s.destroy();
  });
  await new Promise<void>((r) => listener.listen(0, '127.0.0.1', r));
}, 180_000);

afterAll(async () => {
  await new Promise<void>((r) => listener.close(() => r()));
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-207: the poller connects only through the destination guard', () => {
  it.each(['127.0.0.1', 'localhost'])(
    'SS-PLAT-207 a stored %s host is refused before connecting and recorded as host_not_allowed',
    async (host) => {
      const port = (listener.address() as { port: number }).port;
      const id = await f.inTenant((trx) =>
        saveBillsMailbox(trx, kms, f.companyId, {
          host,
          port,
          username: 'bills@harbour.example',
          password: 'pw',
        }),
      );
      const r = await pollBillsMailbox(f.db, { kms }, { tenantId: f.tenantId, mailboxId: id });
      expect(r).toMatchObject({ status: 'failed', error: 'host_not_allowed', ingested: 0 });
      expect(connections).toBe(0);
      const row = (await f.inTenant((trx) => listBillsMailboxes(trx, f.companyId))).find(
        (m) => m.id === id,
      );
      expect(row).toMatchObject({ lastError: 'host_not_allowed', lastUid: 0 });
    },
  );
});
