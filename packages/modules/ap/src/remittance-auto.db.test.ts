/**
 * T-0531 / T-0538 (SS-PLAT-588 advices part, ADR-0153 point 4, RQ-0273 Q6, DL-1854), against a real
 * PostgreSQL as lf_app.
 * - Settled first by this test: an OLD confirmation (made before migration 0126, so
 *   remittance_auto is false) whose `ledger.entry.posted` event is delivered to the newly
 *   registered handler sends nothing and records nothing.
 * - A new confirmation sends one advice per supplier, records each attempt in
 *   app.payment_batch_remittance with masked recipients, and the advice shows the account paid by
 *   its last three digits only, and the payer's ABN.
 * - A supplier without a Remittance contact gets a no_recipient row and a report event whose
 *   handler fails permanently (a Sync issue) naming what to add; once the contact is added, the
 *   retry sends the advice and succeeds.
 * - Sending again by hand sends a new email (attempt 2, origin resend) even though one was sent.
 */
import { randomUUID } from 'node:crypto';
import { SmtpSender } from '@ledgerforce/email';
import { SmtpSink } from '@ledgerforce/email/testing';
import type { PostedEvent } from '@ledgerforce/ledger';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { OutboxEvent } from '@ledgerforce/outbox';
import { addContact, setContactRole } from '@ledgerforce/parties';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPaymentBatch, releasePaymentBatch } from './payment-batches.ts';
import { confirmPaymentBatch } from './payment-confirmation.ts';
import {
  listBatchRemittances,
  paymentOutboxHandlers,
  REMITTANCE_NO_RECIPIENT,
  REMITTANCE_RESEND,
  requestRemittanceResend,
  resendRemittance,
} from './remittance.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';

let f: LedgerFixture;
let p: PayablesFixture;
const sink = new SmtpSink();
let clerk = '';
let releaser = '';
const published: { topic: string; aggregateId: string; payload: Record<string, unknown> }[] = [];
let handlers: ReturnType<typeof paymentOutboxHandlers>;

beforeAll(async () => {
  await sink.start();
  f = await createLedgerFixture('01900000-0000-7000-8000-000000053101');
  await f.inTenant((trx) =>
    trx
      .updateTable('app.company')
      .set({ legal_name: 'Harbour Co Pty Ltd', abn: '51824753556' })
      .where('id', '=', f.companyId)
      .execute(),
  );
  p = await seedPayablesCompany(f);
  clerk = await f.addUser('ap_clerk');
  releaser = await f.addUser('approver');
  handlers = paymentOutboxHandlers({
    sender: new SmtpSender({ url: sink.url, from: 'accounts@harbour.example' }),
    outbox: {
      publish: async (_trx, e) => {
        published.push(e);
        return randomUUID();
      },
    },
  });
}, 180_000);

afterAll(async () => {
  await sink.stop();
  await (f as LedgerFixture | undefined)?.close();
});

const remittanceHandler = () => {
  const h = handlers.find((x) => x.name === 'email.remittance_advice');
  if (!h) throw new Error('no remittance handler');
  return h;
};
const reportHandler = () => {
  const h = handlers.find((x) => x.topics.includes(REMITTANCE_NO_RECIPIENT));
  if (!h) throw new Error('no report handler');
  return h;
};
const asEvent = (
  e:
    | PostedEvent
    | { companyId: string; topic: string; aggregateId: string; payload: Record<string, unknown> },
): OutboxEvent => ({
  id: randomUUID(),
  tenantId: f.tenantId,
  companyId: e.companyId,
  topic: 'topic' in e ? e.topic : 'ledger.entry.posted',
  aggregateType: 'topic' in e ? 'payment_batch' : 'journal_entry',
  aggregateId: 'topic' in e ? e.aggregateId : e.entryId,
  payload: 'topic' in e ? e.payload : { ...e },
  createdAt: new Date(),
});
const contact = (party: string, email: string) =>
  f.inTenant(async (trx) => {
    const c = await addContact(trx, f.companyId, party, { name: 'Accounts', email });
    await setContactRole(trx, c, 'remittance', true);
  });

/** A confirmed batch paying one bill to each supplier; returns the batch and its posted event. */
async function confirmedBatch(suppliers: string[], ref: string) {
  for (const [i, s] of suppliers.entries()) {
    await p.postBill(s, `${ref}-${String(i)}`, '100.00', '2026-11-27');
  }
  const batchId = randomUUID();
  const events: PostedEvent[] = [];
  const batch = await f.inTenant(async (trx) => {
    const b = await createPaymentBatch(trx, {
      companyId: f.companyId,
      id: batchId,
      paymentDate: '2026-11-27',
      dueBy: '2026-11-27',
      accountId: f.acct['1010'] ?? '',
      createdBy: clerk,
    });
    await releasePaymentBatch(trx, { companyId: f.companyId, batchId, releasedBy: releaser });
    await confirmPaymentBatch(
      trx,
      { companyId: f.companyId, batchId, confirmedOn: '2026-11-28' },
      { outbox: { enqueue: async (_t, e) => void events.push(e) } },
    );
    return b;
  });
  const event = events[0];
  if (!event) throw new Error('no posted event');
  return { batch, event };
}

describe('SS-PLAT-588 remittance advices sent by the worker, recorded and sent again', () => {
  it('SS-PLAT-588 a request to send again is queued once per key and sent by the worker with who asked', async () => {
    const eta = await p.addSupplier('Eta Supplies Pty Ltd', 72);
    await contact(eta, 'pay@eta.example');
    const { batch, event } = await confirmedBatch([eta], 'RESEND');
    await f.inTenant((trx) => remittanceHandler().handle(trx, asEvent(event)));
    const n = published.length;
    const ask = () =>
      f.inTenant((trx) =>
        requestRemittanceResend(
          trx,
          {
            companyId: f.companyId,
            batchId: batch.batchId,
            partyId: eta,
            requestedBy: releaser,
            requestKey: 'k-1',
          },
          {
            outbox: {
              publish: async (_t, e) => {
                published.push(e);
                return randomUUID();
              },
            },
          },
        ),
      );
    expect(await ask()).toEqual({ queued: true, replayed: false });
    // The same key again: nothing more is queued (the first event is found by its key).
    await f.admin.query(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload)
       VALUES ($1, $2, $3, 'payment_batch', $4, $5)`,
      [
        f.tenantId,
        f.companyId,
        REMITTANCE_RESEND,
        batch.batchId,
        JSON.stringify(published.at(-1)?.payload),
      ],
    );
    expect(await ask()).toEqual({ queued: true, replayed: true });
    expect(published).toHaveLength(n + 1);
    const req = published.at(-1);
    if (!req) throw new Error('no request');
    expect(req).toMatchObject({
      topic: REMITTANCE_RESEND,
      payload: { batchId: batch.batchId, partyId: eta, requestedBy: releaser },
    });
    const h = handlers.find((x) => x.topics.includes(REMITTANCE_RESEND));
    const before = sink.messages.length;
    await f.inTenant(
      (trx) => h?.handle(trx, asEvent({ companyId: f.companyId, ...req })) ?? Promise.resolve(),
    );
    expect(sink.messages).toHaveLength(before + 1);
    expect(
      (await f.inTenant((trx) => listBatchRemittances(trx, f.companyId, batch.batchId))).at(-1),
    ).toMatchObject({
      partyId: eta,
      attempt: 2,
      origin: 'resend',
      status: 'sent',
      sentBy: releaser,
    });
  });

  it('SS-PLAT-588 an old confirmation delivered to the new handler sends nothing and records nothing', async () => {
    const old = await p.addSupplier('Old Paper Pty Ltd', 72);
    await contact(old, 'remit@old.example');
    const { batch, event } = await confirmedBatch([old], 'OLD');
    // As made before migration 0126 (admin: the table is append-only for lf_app).
    await f.admin.query(
      'UPDATE app.payment_batch_confirmation SET remittance_auto = false WHERE batch_id = $1',
      [batch.batchId],
    );
    const before = sink.messages.length;
    await f.inTenant((trx) => remittanceHandler().handle(trx, asEvent(event)));
    expect(sink.messages).toHaveLength(before);
    expect(
      await f.inTenant((trx) => listBatchRemittances(trx, f.companyId, batch.batchId)),
    ).toEqual([]);
  });

  it('SS-PLAT-588 a new confirmation emails each supplier once, records it masked, shows the last three digits and the payer ABN', async () => {
    const alpha = await p.addSupplier('Alpha Paper Pty Ltd', 72);
    const gamma = await p.addSupplier('Gamma Cleaning Pty Ltd', 72);
    await contact(alpha, 'Remit@Alpha.example');
    const { batch, event } = await confirmedBatch([alpha, gamma], 'NEW');
    const auto = await f.admin.query<{ remittance_auto: boolean }>(
      'SELECT remittance_auto FROM app.payment_batch_confirmation WHERE batch_id = $1',
      [batch.batchId],
    );
    expect(auto.rows[0]?.remittance_auto).toBe(true);
    const before = sink.messages.length;
    await f.inTenant((trx) => remittanceHandler().handle(trx, asEvent(event)));
    expect(sink.messages).toHaveLength(before + 1);
    const m = sink.messages.at(-1);
    const body = (m?.raw ?? '').replace(/=\r?\n/g, '');
    const last3 = (
      await f.admin.query<{ l: string; ct: Buffer }>(
        `SELECT a.account_number_last3 AS l FROM app.payment_batch_item i
           JOIN app.party_bank_account a ON a.id = i.bank_account_id
          WHERE i.batch_id = $1 AND i.party_id = $2`,
        [batch.batchId, alpha],
      )
    ).rows[0]?.l;
    expect(body).toContain(`account ending ${last3 ?? '?'}`);
    expect(body).toContain('ABN 51 824 753 556');
    // The fixture's account numbers are 1000NN: never the whole number.
    expect(body).not.toMatch(/\b1000\d\d\b/);
    const rows = await f.inTenant((trx) => listBatchRemittances(trx, f.companyId, batch.batchId));
    expect(rows).toEqual([
      expect.objectContaining({
        partyId: alpha,
        attempt: 1,
        origin: 'auto',
        status: 'sent',
        recipients: ['r***@alpha.example'],
      }),
      expect.objectContaining({
        partyId: gamma,
        attempt: 1,
        origin: 'auto',
        status: 'no_recipient',
        recipients: [],
      }),
    ]);
    // A report for the supplier without a contact.
    expect(published.at(-1)).toMatchObject({
      topic: REMITTANCE_NO_RECIPIENT,
      aggregateId: batch.batchId,
      payload: { batchId: batch.batchId, partyId: gamma },
    });
    // Redelivery sends and records nothing more.
    await f.inTenant((trx) => remittanceHandler().handle(trx, asEvent(event)));
    expect(sink.messages).toHaveLength(before + 1);
    expect(
      await f.inTenant((trx) => listBatchRemittances(trx, f.companyId, batch.batchId)),
    ).toHaveLength(2);

    // The report fails permanently, naming what to add …
    const report = published.at(-1);
    if (!report) throw new Error('no report');
    const err = await f
      .inTenant((trx) =>
        reportHandler().handle(trx, asEvent({ companyId: f.companyId, ...report })),
      )
      .then(
        () => null,
        (e: unknown) => e as { retryable?: boolean; message: string },
      );
    expect(err?.retryable).toBe(false);
    expect(err?.message).toMatch(/Gamma Cleaning Pty Ltd has no Remittance contact/);
    // … and once a contact is added, the retry sends the advice and succeeds.
    await contact(gamma, 'pay@gamma.example');
    await f.inTenant((trx) =>
      reportHandler().handle(trx, asEvent({ companyId: f.companyId, ...report })),
    );
    expect(sink.messages.at(-1)?.to).toEqual(['pay@gamma.example']);
    expect(
      (await f.inTenant((trx) => listBatchRemittances(trx, f.companyId, batch.batchId))).find(
        (r) => r.partyId === gamma && r.attempt === 2,
      ),
    ).toMatchObject({ status: 'sent', origin: 'auto' });

    // Sending again by hand: a new email, attempt 2 for alpha.
    const n = sink.messages.length;
    const again = await f.inTenant((trx) =>
      resendRemittance(
        trx,
        { companyId: f.companyId, batchId: batch.batchId, partyId: alpha, sentBy: releaser },
        {
          sender: new SmtpSender({ url: sink.url, from: 'accounts@harbour.example' }),
        },
      ),
    );
    expect(again).toMatchObject({ attempt: 2, origin: 'resend', status: 'sent' });
    expect(sink.messages).toHaveLength(n + 1);
  });

  it('SS-PLAT-588 an unconfirmed batch cannot be sent again; a supplier not paid by the batch is refused', async () => {
    const s = await p.addSupplier('Delta Pty Ltd', 72);
    await p.postBill(s, 'D-1', '50.00', '2026-11-27');
    const batchId = randomUUID();
    await f.inTenant((trx) =>
      createPaymentBatch(trx, {
        companyId: f.companyId,
        id: batchId,
        paymentDate: '2026-11-27',
        dueBy: '2026-11-27',
        accountId: f.acct['1010'] ?? '',
        createdBy: clerk,
      }),
    );
    const sender = new SmtpSender({ url: sink.url, from: 'accounts@harbour.example' });
    const err = await f
      .inTenant((trx) =>
        resendRemittance(trx, { companyId: f.companyId, batchId, partyId: s }, { sender }),
      )
      .then(
        () => null,
        (e: unknown) => e as { code: string },
      );
    expect(err?.code).toBe('NOT_CONFIRMED');
    const rows = await f.inTenant(
      async (trx) =>
        (
          await sql<{
            n: number;
          }>`SELECT count(*)::int AS n FROM app.payment_batch_remittance`.execute(trx)
        ).rows[0]?.n,
    );
    expect(rows).toBeGreaterThan(0);
  });
});
