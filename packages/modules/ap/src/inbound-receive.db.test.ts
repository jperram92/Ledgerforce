/**
 * The SaaS bills-inbox receivers and the inbox reads at module level (T-0128; behaviour of T-0215
 * Mailgun / T-0223 SendGrid, ADR-0099, ADR-0126; inbox screen T-0136) against a real PostgreSQL
 * as lf_app. The HTTP routes (status codes, limits) are proven in apps/api; here the functions'
 * refusal reasons, routing, replay handling and what they store.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ensureInboxAddress,
  inboundAddress,
  InboundWebhookError,
  receiveMailgunInbound,
  rotateInboxAddress,
} from './inbound-webhook.ts';
import { codeInboxItem, inboxAttachment, InboxError, listInboxItems } from './inbox.ts';
import { receiveSendgridInbound } from './sendgrid-inbound.ts';
import { mailgunForward, MAILGUN_BILL_EML } from './testing/mailgun-forward.ts';
import { seedPayablesCompany, type PayablesFixture } from './testing/payables-fixture.ts';
import { sendgridKeyPair, sendgridParse } from './testing/sendgrid-parse.ts';

const DOMAIN = 'inbound.example';
const MG_KEY = 'mailgun-signing-key-for-tests';
const PAIR = sendgridKeyPair();

let f: LedgerFixture;
let p: PayablesFixture;
let addrA = '';
let addrOther = '';
let oldAddrA = '';

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012803');
  p = await seedPayablesCompany(f);
  oldAddrA = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.companyId })),
    DOMAIN,
  );
  addrA = inboundAddress(
    await f.inTenant((trx) => rotateInboxAddress(trx, { companyId: f.companyId })),
    DOMAIN,
  );
  addrOther = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.otherCompanyId })),
    DOMAIN,
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const reason = (pr: Promise<unknown>) =>
  pr.then(
    () => 'accepted',
    (e: unknown) => {
      if (e instanceof InboundWebhookError) return e.reason;
      if (e instanceof InboxError) return e.code;
      throw e;
    },
  );

const items = (companyId: string) =>
  f.inTenant((trx) =>
    trx
      .selectFrom('app.bill_inbox_item')
      .select(['id', 'message_id'])
      .where('company_id', '=', companyId)
      .execute(),
  );

const sendgrid = (o: Parameters<typeof sendgridParse>[0], keys = [PAIR.publicKey]) => {
  const r = sendgridParse(o);
  return receiveSendgridInbound(
    f.db,
    {
      body: r.body,
      contentType: r.contentType,
      timestamp: r.headers['x-twilio-email-event-webhook-timestamp'],
      signature: r.headers['x-twilio-email-event-webhook-signature'],
    },
    { publicKeys: keys, inboundDomain: DOMAIN },
  );
};

const mailgun = (o: Parameters<typeof mailgunForward>[0], domain = DOMAIN) => {
  const r = mailgunForward(o);
  return receiveMailgunInbound(
    f.db,
    { body: r.body, contentType: r.contentType },
    { signingKeys: [MG_KEY], inboundDomain: domain },
  );
};

describe('receiveSendgridInbound [T-0128]', () => {
  it('refuses with not_configured when no key or no inbound domain is configured', async () => {
    const r = sendgridParse({ privateKey: PAIR.privateKey, to: [addrA] });
    const req = { body: r.body, contentType: r.contentType, timestamp: r.timestamp };
    expect(
      await reason(receiveSendgridInbound(f.db, req, { publicKeys: [], inboundDomain: DOMAIN })),
    ).toBe('not_configured');
    expect(
      await reason(
        receiveSendgridInbound(f.db, req, { publicKeys: [PAIR.publicKey], inboundDomain: '' }),
      ),
    ).toBe('not_configured');
  });

  it('a signed form without the email or envelope field is misconfigured_route', async () => {
    const to = [addrA];
    expect(await reason(sendgrid({ privateKey: PAIR.privateKey, to, omit: ['email'] }))).toBe(
      'misconfigured_route',
    );
    expect(await reason(sendgrid({ privateKey: PAIR.privateKey, to, omit: ['envelope'] }))).toBe(
      'misconfigured_route',
    );
    // A repeated field is as ambiguous as a missing one.
    expect(
      await reason(
        sendgrid({ privateKey: PAIR.privateKey, to, extra: [['envelope', '{"to":["x@y"]}']] }),
      ),
    ).toBe('misconfigured_route');
  });

  it('no envelope recipient on an active address is unknown_recipient (superseded, foreign domain, none)', async () => {
    for (const to of [[oldAddrA], [addrA.replace(DOMAIN, 'other.example')], ['ap@example.com']]) {
      expect(await reason(sendgrid({ privateKey: PAIR.privateKey, to }))).toBe('unknown_recipient');
    }
    expect(await items(f.companyId)).toEqual([]);
  });

  it('a message the inbox cannot take is message_refused and leaves no receipt', async () => {
    const e = await reason(
      sendgrid({ privateKey: PAIR.privateKey, to: [addrA], email: Buffer.alloc(0) }),
    );
    expect(e).toBe('message_refused');
    const receipts = await f.inTenant((trx) =>
      trx.selectFrom('app.inbound_delivery_receipt').select('id').execute(),
    );
    expect(receipts).toEqual([]);
  });

  it('one signed message to two companies lands once in each; the identical request again is duplicate', async () => {
    const r = sendgridParse({ privateKey: PAIR.privateKey, to: [addrA, addrOther, 'x@y.example'] });
    const req = {
      body: r.body,
      contentType: r.contentType,
      timestamp: r.headers['x-twilio-email-event-webhook-timestamp'],
      signature: r.headers['x-twilio-email-event-webhook-signature'],
    };
    const opts = { publicKeys: [PAIR.publicKey], inboundDomain: DOMAIN };
    expect(await receiveSendgridInbound(f.db, req, opts)).toEqual({ outcome: 'created' });
    expect((await items(f.companyId)).map((i) => i.message_id)).toEqual([
      '<inv-2215@paperco.example>',
    ]);
    expect(await items(f.otherCompanyId)).toHaveLength(1);
    expect(await receiveSendgridInbound(f.db, req, opts)).toEqual({ outcome: 'duplicate' });
    expect(await items(f.companyId)).toHaveLength(1);
    const receipts = await f.inTenant((trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select(['company_id', 'provider', 'inbox_item_id'])
        .execute(),
    );
    expect(receipts).toHaveLength(2);
    expect(receipts.every((x) => x.provider === 'sendgrid' && x.inbox_item_id !== null)).toBe(true);
  });
});

describe('receiveMailgunInbound [T-0128]', () => {
  it('refuses with not_configured when no signing key or no inbound domain is configured', async () => {
    const r = mailgunForward({ key: MG_KEY, recipient: addrA });
    const req = { body: r.body, contentType: r.contentType };
    expect(
      await reason(receiveMailgunInbound(f.db, req, { signingKeys: [], inboundDomain: DOMAIN })),
    ).toBe('not_configured');
    expect(
      await reason(receiveMailgunInbound(f.db, req, { signingKeys: [MG_KEY], inboundDomain: '' })),
    ).toBe('not_configured');
  });

  it('a repeated signature field is malformed_form', async () => {
    expect(
      await reason(mailgun({ key: MG_KEY, recipient: addrA, extra: [['token', 'x'.repeat(50)]] })),
    ).toBe('malformed_form');
  });

  it('a store() route (attachments) or a forward without body-mime is misconfigured_route', async () => {
    expect(
      await reason(mailgun({ key: MG_KEY, recipient: addrA, extra: [['attachments', '[]']] })),
    ).toBe('misconfigured_route');
    expect(await reason(mailgun({ key: MG_KEY, recipient: addrA, omit: ['body-mime'] }))).toBe(
      'misconfigured_route',
    );
  });

  it('no, two, superseded or foreign recipients are unknown_recipient', async () => {
    expect(await reason(mailgun({ key: MG_KEY, recipient: addrA, omit: ['recipient'] }))).toBe(
      'unknown_recipient',
    );
    expect(
      await reason(mailgun({ key: MG_KEY, recipient: addrA, extra: [['recipient', addrOther]] })),
    ).toBe('unknown_recipient');
    expect(await reason(mailgun({ key: MG_KEY, recipient: oldAddrA }))).toBe('unknown_recipient');
    expect(await reason(mailgun({ key: MG_KEY, recipient: addrA }, 'other.example'))).toBe(
      'unknown_recipient',
    );
  });

  it('an empty message is message_refused; its token then cannot carry another message (replayed)', async () => {
    const token = `tok${randomUUID().replace(/-/g, '')}`;
    expect(
      await reason(mailgun({ key: MG_KEY, recipient: addrA, token, bodyMime: Buffer.alloc(0) })),
    ).toBe('message_refused');
    expect(await reason(mailgun({ key: MG_KEY, recipient: addrA, token }))).toBe('replayed');
  });

  it('a delivery lands in the addressed company; the identical retry is duplicate', async () => {
    const eml = Buffer.from(
      MAILGUN_BILL_EML.toString('latin1').replace(
        '<inv-2215@paperco.example>',
        '<inv-2216@paperco.example>',
      ),
      'latin1',
    );
    const token = `tok${randomUUID().replace(/-/g, '')}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const send = () => mailgun({ key: MG_KEY, recipient: addrA, token, timestamp, bodyMime: eml });
    expect(await send()).toEqual({ outcome: 'created' });
    expect(await send()).toEqual({ outcome: 'duplicate' });
    expect((await items(f.companyId)).map((i) => i.message_id).sort()).toEqual([
      '<inv-2215@paperco.example>',
      '<inv-2216@paperco.example>',
    ]);
  });
});

describe('listInboxItems, inboxAttachment and codeInboxItem [T-0128]', () => {
  it('lists the delivered items newest first with their PDF; attachment n is 1-based', async () => {
    const list = await f.inTenant((trx) =>
      listInboxItems(trx, { companyId: f.companyId.toUpperCase() }),
    );
    expect(list).toHaveLength(2);
    expect(list[0]?.receivedAt.getTime()).toBeGreaterThanOrEqual(
      list[1]?.receivedAt.getTime() ?? 0,
    );
    const item = list[0];
    expect(item).toMatchObject({
      status: 'new',
      fromAddress: 'accounts@paperco.example',
      subject: 'Invoice SUP-INV-2215',
      partyId: null,
      supplierName: null,
      billId: null,
      attachments: [{ n: 1, fileName: 'SUP-INV-2215.pdf', contentType: 'application/pdf' }],
    });
    const one = await f.inTenant((trx) =>
      listInboxItems(trx, { companyId: f.companyId, itemId: item?.id.toUpperCase() ?? '' }),
    );
    expect(one.map((i) => i.id)).toEqual([item?.id]);
    const pdf = await f.inTenant((trx) =>
      inboxAttachment(trx, { companyId: f.companyId, itemId: item?.id ?? '', n: 1 }),
    );
    expect(pdf?.fileName).toBe('SUP-INV-2215.pdf');
    expect(pdf?.content.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(pdf?.sizeBytes).toBe(pdf?.content.length);
    for (const n of [0, 2, 1.5]) {
      expect(
        await f.inTenant((trx) =>
          inboxAttachment(trx, { companyId: f.companyId, itemId: item?.id ?? '', n }),
        ),
      ).toBeNull();
    }
    expect(
      await f.inTenant((trx) =>
        listInboxItems(trx, { companyId: f.companyId, itemId: randomUUID() }),
      ),
    ).toEqual([]);
  });

  it('coding needs a supplier, a new bill id and a new item; a coded item carries its bill and PDF', async () => {
    const [item, other] = await f.inTenant((trx) =>
      listInboxItems(trx, { companyId: f.companyId }),
    );
    const itemId = item?.id ?? '';
    const lines = [
      { accountId: f.acct['6230'] ?? '', description: 'Paper', amount: '90.00', taxCode: 'GST' },
    ];
    const base = {
      companyId: f.companyId,
      itemId,
      supplierRef: 'SUP-INV-2216',
      billDate: '2026-11-03',
      lines,
    };
    // The sender matched no supplier and none was chosen.
    expect(await reason(f.inTenant((trx) => codeInboxItem(trx, base)))).toBe('NOT_CODABLE');
    const supplier = await p.addSupplier('Paper Co Pty Ltd', null);
    const billId = randomUUID();
    const bill = await f.inTenant((trx) =>
      codeInboxItem(trx, { ...base, partyId: supplier, billId }),
    );
    expect(bill).toMatchObject({ billId, status: 'draft', gross: '99.0000' });
    const [coded] = await f.inTenant((trx) =>
      listInboxItems(trx, { companyId: f.companyId, itemId }),
    );
    expect(coded).toMatchObject({ status: 'coded', billId, partyId: supplier });
    const copied = await f.inTenant((trx) =>
      trx
        .selectFrom('app.document_attachment')
        .select('file_name')
        .where('owner_type', '=', 'supplier_bill')
        .where('owner_id', '=', billId)
        .execute(),
    );
    expect(copied).toEqual([{ file_name: 'SUP-INV-2215.pdf' }]);
    // A coded item cannot be coded again.
    expect(
      await reason(f.inTenant((trx) => codeInboxItem(trx, { ...base, partyId: supplier }))),
    ).toBe('NOT_CODABLE');
    // Another item may not be attached to an existing bill.
    expect(
      await reason(
        f.inTenant((trx) =>
          codeInboxItem(trx, { ...base, itemId: other?.id ?? '', partyId: supplier, billId }),
        ),
      ),
    ).toBe('NOT_CODABLE');
  });
});
