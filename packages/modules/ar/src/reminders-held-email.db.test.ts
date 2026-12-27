/**
 * T-0487 (RQ-0258 F9, DL-1715; decided before release as T-0470 security review 3 asked): no
 * overdue reminder for an invoice whose invoice email is held — the customer would be chased for an
 * invoice it never received. Real PostgreSQL as lf_app.
 *
 * SS-PLAT-513 — held because its legacy PDF needs review (the invoice email failed with
 *   REISSUE_NEEDS_REVIEW), or because a request a held email waits for (explicit purpose
 *   `invoice_email`) is still waiting for the PDF job: no reminder and no reminder-log row. A posting's
 *   own PDF request (no purpose) does not hold reminders. Once the invoice email is delivered, the
 *   next run queues the reminder.
 */
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { approveInvoice, createDraftInvoice, type DocumentEvent } from './invoices.ts';
import { invoicesWithHeldEmail } from './invoice-email-hold.ts';
import { REMINDER_QUEUED, runOverdueReminders, seedReminderSchedule } from './reminders.ts';
import { seedBillableCustomers, seedBillingCompany } from './testing/batch-fixture.ts';

let f: LedgerFixture;
const ids: Record<'failed' | 'waiting' | 'posting' | 'changed', string> = {
  failed: '',
  waiting: '',
  posting: '',
  changed: '',
};
const published: DocumentEvent[] = [];
const outbox = {
  publish: async (_t: unknown, e: DocumentEvent) => {
    published.push(e);
  },
};
const run = (runDate: string) =>
  f.inTenant((trx) => runOverdueReminders(trx, { outbox }, { companyId: f.companyId, runDate }));

async function outboxEvent(invoiceId: string, topic: string, payload: object): Promise<string> {
  const { rows } = await f.admin.query<{ id: string }>(
    `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload)
     VALUES ($1, $2, $3, 'sales_invoice', $4, $5::jsonb) RETURNING id`,
    [f.tenantId, f.companyId, topic, invoiceId, JSON.stringify(payload)],
  );
  return rows[0]?.id ?? '';
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000511301');
  const profiles = await seedBillingCompany(f);
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Held',
    billDate: '2026-11-05',
  });
  await f.inTenant(async (trx) => {
    for (const k of ['failed', 'waiting', 'posting', 'changed'] as const) {
      const draft = await createDraftInvoice(
        trx,
        {
          companyId: f.companyId,
          partyId: party,
          issueDate: '2026-11-05',
          dueDate: '2026-11-19',
          lines: [
            {
              productProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
              description: `Services ${k}`,
              quantity: '1',
              unitPrice: '100.00',
            },
          ],
        },
        { outbox },
      );
      await approveInvoice(trx, { companyId: f.companyId, invoiceId: draft.invoiceId }, { outbox });
      ids[k] = draft.invoiceId;
    }
    await seedReminderSchedule(trx, f.companyId);
  });
  // failed: the invoice email failed because the legacy PDF needs review.
  const stored = await outboxEvent(ids.failed, 'documents.invoice_pdf.stored', {});
  await f.admin.query(
    `INSERT INTO app.outbox_delivery_failure
       (tenant_id, event_id, handler, attempt, error_name, error_code, retryable, error_message)
     VALUES ($1, $2, 'email.invoice_posted', 1, 'RenditionError', 'REISSUE_NEEDS_REVIEW', false,
             'the stored PDF needs a review')`,
    [f.tenantId, stored],
  );
  // waiting: a held email's request for a new PDF, not handled yet.
  await outboxEvent(ids.waiting, 'documents.invoice_pdf.requested', { purpose: 'invoice_email' });
  // changed: the reviewed email was not sent because its recipients changed (T-0508 R-3), and no
  // other failure holds it (security review 1 L-6: this alone must hold it).
  const changed = await outboxEvent(ids.changed, 'documents.invoice_pdf.stored', {});
  await f.admin.query(
    `INSERT INTO app.outbox_delivery_failure
       (tenant_id, event_id, handler, attempt, error_name, error_code, retryable, error_message)
     VALUES ($1, $2, 'email.invoice_posted', 1, 'InvoiceRecipientChangedError', 'RECIPIENT_CHANGED',
             false, 'check 0123456789abcdef: the recipients changed')`,
    [f.tenantId, changed],
  );
  // posting: the posting's own request (no purpose), never handled (no renderer configured).
  await outboxEvent(ids.posting, 'documents.invoice_pdf.requested', {});
  published.length = 0;
}, 120_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-513 no reminder while the invoice email is held [T-0487]', () => {
  it('SS-PLAT-513 held invoices get no reminder and no log row; a posting request alone does not hold', async () => {
    expect(
      await f.inTenant((trx) =>
        invoicesWithHeldEmail(trx, f.companyId, [
          ids.failed,
          ids.waiting,
          ids.posting,
          ids.changed,
        ]),
      ),
    ).toEqual(new Set([ids.failed, ids.waiting, ids.changed]));
    const r = await run('2026-11-26');
    expect(r.queued.map((q) => q.invoiceId)).toEqual([ids.posting]);
    expect(published.filter((e) => e.topic === REMINDER_QUEUED).map((e) => e.aggregateId)).toEqual([
      ids.posting,
    ]);
    const logged = await f.admin.query<{ invoice_id: string }>(
      `SELECT invoice_id FROM app.ar_reminder WHERE tenant_id = $1`,
      [f.tenantId],
    );
    expect(logged.rows.map((x) => x.invoice_id)).toEqual([ids.posting]);
  });

  it('SS-PLAT-513 once the invoice email is delivered, the next run queues the reminder', async () => {
    await f.admin.query(
      `INSERT INTO app.email_delivery (tenant_id, company_id, purpose, dedupe_key, to_addrs, subject)
       VALUES ($1, $2, 'invoice', $3, '{billing@example.test}', 'Tax invoice')`,
      [f.tenantId, f.companyId, `invoice:${ids.failed}`],
    );
    published.length = 0;
    const r = await run('2026-11-27');
    expect(r.queued.map((q) => q.invoiceId)).toEqual([ids.failed]);
  });
});
