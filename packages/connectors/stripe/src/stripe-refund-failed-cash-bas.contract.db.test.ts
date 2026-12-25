/**
 * SS-PLAT-556 through the product (T-0510, DL-1777): a Stripe refund that fails after it was
 * recorded (GP-053) reverses the refund's allocation to the credit note. On the cash basis the
 * credit note's GST must then come back out of the labels: a failure in the refund's own BAS period
 * leaves the credit note counting nothing; a failure in a later period adds back what the refund's
 * period claimed. Real PostgreSQL as lf_app; the refunds are sent through the connector against the
 * local Stripe stub replaying the documented fixture, the webhook bodies come from the same fixture
 * and are signed here with a per-run secret. Never the network.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { approveCustomerRefund, createCustomerRefund, type DocumentOutbox } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import type { SeededProfiles } from '@ledgerforce/products';
import { basLabels } from '@ledgerforce/tax';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StripeClient } from './client.ts';
import { assertStripeRefundable, sendStripeCustomerRefund } from './refund.ts';
import {
  loadCassette,
  REFUND_FAILED_FIXTURE,
  seedStripePaidCredit,
  startRecordedStripe,
  type RecordedStripe,
  type StripePaidCredit,
} from './testing/index.ts';
import { handleStripeWebhook, type StripeWebhookConfig } from './webhook.ts';

const NOW = new Date('2026-11-24T00:00:00Z');
/** Built from parts: never a key-like literal in the source. */
const secret = ['wh', 'sec_', randomBytes(24).toString('hex')].join('');
const fixture = JSON.parse(readFileSync(REFUND_FAILED_FIXTURE, 'utf8')) as {
  events: { name: string; body: Record<string, unknown> }[];
};
const NOV: [string, string] = ['2026-11-01', '2026-11-30'];
const DEC: [string, string] = ['2026-12-01', '2026-12-31'];

let f: LedgerFixture;
let stub: RecordedStripe;
let client: StripeClient;
let profiles: SeededProfiles;
let cfg: StripeWebhookConfig;
const outbox: DocumentOutbox = { publish: async () => {} };
const clerk = randomUUID();
const approver = randomUUID();

beforeAll(async () => {
  stub = await startRecordedStripe(loadCassette(REFUND_FAILED_FIXTURE));
  client = new StripeClient({
    secretKey: ['sk', 'test', 'dummy'].join('_'),
    mode: 'test',
    baseUrl: stub.url,
  });
  f = await createLedgerFixture('01900000-0000-7000-8000-000000051002');
  profiles = await seedBillingCompany(f);
  for (const id of [clerk, approver]) {
    await f.admin.query(
      `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $3, 'active')`,
      [id, f.tenantId, `${id}@t0510.test`],
    );
  }
  cfg = { secrets: [secret], mode: 'test', outbox };
  Object.assign(stub.vars, { tenantId: f.tenantId, companyId: f.companyId });
}, 180_000);

afterAll(async () => {
  await (stub as RecordedStripe | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

const seedCredit = async (prefix: string) => {
  const [party = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix,
    billDate: '2026-11-01',
  });
  return seedStripePaidCredit(f, {
    professionalServicesProfileId: profiles.productProfiles.get('PROFESSIONAL_SERVICES') ?? '',
    partyId: party,
    clearingAccountId: f.acct['1210'] ?? '',
  });
};

/** Request (clerk), approve (another person) and send a 220.00 refund; the document is paid. */
async function paidStripeRefund(prefix: string, credit: StripePaidCredit, re: string) {
  const r = await f.inTenant((trx) =>
    createCustomerRefund(
      trx,
      {
        companyId: f.companyId,
        id: randomUUID(),
        partyId: credit.partyId,
        refundDate: '2026-11-24',
        amount: '220.00',
        method: 'stripe',
        createdBy: clerk,
      },
      { stripeCheck: assertStripeRefundable },
    ),
  );
  Object.assign(stub.vars, {
    [`${prefix}RefundId`]: r.refundId,
    [`${prefix}RefundNo`]: r.refundNo,
    [`${prefix}CreditNoteId`]: credit.creditNoteId,
    [`${prefix}CreditNoteNo`]: credit.creditNoteNo,
    [`${prefix}PaymentIntentId`]: credit.paymentIntentId,
    [`${prefix}StripeRefundId`]: re,
  });
  return f.inTenant(async (trx) => {
    await approveCustomerRefund(trx, {
      companyId: f.companyId,
      refundId: r.refundId,
      approvedBy: approver,
      today: '2026-11-24',
    });
    return sendStripeCustomerRefund(trx, client, {
      companyId: f.companyId,
      refundId: r.refundId,
      now: NOW,
    });
  });
}

/** A fixture event with a fresh id and its placeholders filled; `created` replaced when given. */
function eventBody(name: string, created?: number): string {
  const tpl = fixture.events.find((x) => x.name === name);
  if (!tpl) throw new Error(`no fixture event ${name}`);
  const id = `evt_${randomBytes(12).toString('hex')}`;
  const vars: Record<string, string> = { ...stub.vars, eventId: id };
  const e = JSON.parse(
    JSON.stringify(tpl.body).replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars[k] ?? `{{${k}}}`),
  ) as Record<string, unknown>;
  if (created !== undefined) e['created'] = created;
  return JSON.stringify(e);
}

const deliver = (body: string) => {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret)
    .update(`${String(t)}.${body}`)
    .digest('hex');
  return handleStripeWebhook(f.db, Buffer.from(body), `t=${String(t)},v1=${v1}`, cfg);
};

const labelsOf = async (entryId: string, [from, to]: [string, string]) => {
  const l = await f.inTenant((trx) =>
    basLabels(trx, { companyId: f.companyId, basis: 'cash', from, to, entryIds: [entryId] }),
  );
  return { G1: l.G1, '1A': l['1A'] };
};

describe('SS-PLAT-556 cash basis: a Stripe refund that fails (GP-053) takes the credit note back out [T-0510]', () => {
  it('a failure in the refund’s own month: the credit note counts nothing that month', async () => {
    const credit = await seedCredit('CashSame');
    const re = `re_${randomBytes(10).toString('hex')}`;
    await paidStripeRefund('lapsed', credit, re);
    expect(await labelsOf(credit.creditNoteEntryId, NOV)).toEqual({
      G1: '-220.0000',
      '1A': '-20.0000',
    });
    // 27 Nov in Sydney.
    expect(await deliver(eventBody('refund-updated-failed'))).toMatchObject({
      kind: 'refund_reversed',
      failedOn: '2026-11-27',
    });
    expect(await labelsOf(credit.creditNoteEntryId, NOV)).toEqual({ G1: '0.0000', '1A': '0.0000' });
  });

  it('a failure in the next month: November keeps the claim and December adds it back', async () => {
    const credit = await seedCredit('CashLater');
    const re = `re_${randomBytes(10).toString('hex')}`;
    await paidStripeRefund('locked', credit, re);
    // 3 Dec 2026 10:00 in Sydney.
    const dec3 = Date.UTC(2026, 11, 2, 23, 0, 0) / 1000;
    expect(await deliver(eventBody('locked-refund-updated-failed', dec3))).toMatchObject({
      kind: 'refund_reversed',
      failedOn: '2026-12-03',
    });
    expect(await labelsOf(credit.creditNoteEntryId, NOV)).toEqual({
      G1: '-220.0000',
      '1A': '-20.0000',
    });
    expect(await labelsOf(credit.creditNoteEntryId, DEC)).toEqual({
      G1: '220.0000',
      '1A': '20.0000',
    });
  });
});
