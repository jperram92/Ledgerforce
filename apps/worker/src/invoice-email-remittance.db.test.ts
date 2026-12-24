/**
 * T-0470 AC-2 and AC-3 (T-0461 security review L-3; RQ-0256 F6, DL-1685): the invoice email never
 * attaches a stored PDF whose printed remittance account is no longer in force. It sends nothing,
 * asks the render job for a fresh version, and the email that follows the reissue is the one that
 * goes — once, with the PDF and the body naming the same account. Real PostgreSQL as lf_app, the
 * outbox's own `deliver`, a fake renderer whose PDF carries the BSB its HTML prints, a capturing
 * sender.
 *
 * SS-PLAT-489 — the reviewer's steps (store with account A, approve A → B, deliver the stored event)
 *   send no email and request a reissue; the reissue's stored event sends one email whose PDF and
 *   body print B; an unchanged account and a PDF that prints none send as today; a legacy rendition
 *   (account unknown) is held, never treated as "none printed"; without an outbox the email fails
 *   retryably; the check holds the remittance designation until the email transaction ends.
 * T-0489 re-review 1 N1, N3 (DL-1771): the email body shows bank details only when the attached PDF
 *   printed them, so it never gives an account the PDF does not; with nothing else shown it says to
 *   contact the business. Bank details shown count as a way to pay (no contact line then).
 */
import { createHash, randomBytes } from 'node:crypto';
import { withTenant, type Database } from '@ledgerforce/db';
import {
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  INVOICE_PDF_STORED,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  archiveRemittanceAccount,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import {
  CONTACT_TO_PAY_LINE,
  storedInvoiceEmailHandler,
  type EmailMessage,
  type EmailSender,
} from '@ledgerforce/email';
import { deliver, enqueue, HandlerRegistry, type OutboxHandler } from '@ledgerforce/outbox';
import { createOutboxHarness, type OutboxHarness } from '@ledgerforce/outbox/testing';
import { LocalKeyringKms, type Kms } from '@ledgerforce/shared/crypto';
import { sql, type Transaction } from 'kysely';
import type { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  invoiceHandlersFromEnv,
  invoicePdfHandler,
  type InvoiceEventOutbox,
} from './invoice-pdf-job.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
let base: PostedInvoiceFixture;
let h: OutboxHarness;
let publisher: PgBoss;
const fixtures: PostedInvoiceFixture[] = [];
let seq = 0;

const renderer: PdfRenderPort = {
  render: async (html: string) => {
    const bsb = /06[23]-000/.exec(html)?.[0] ?? 'no-bsb';
    return new TextEncoder().encode(`%PDF-1.7\n${bsb}\n%%EOF`);
  },
};

class CapturingSender implements EmailSender {
  readonly sent: EmailMessage[] = [];
  readonly during: (() => Promise<void>) | undefined;
  constructor(during?: () => Promise<void>) {
    this.during = during;
  }
  async send(m: EmailMessage): Promise<string> {
    await this.during?.();
    this.sent.push(m);
    return `<${String(this.sent.length)}@sink.example>`;
  }
}

/** An outbox that enqueues for real and records what was published. */
function recordingOutbox(): InvoiceEventOutbox & { events: { id: string; topic: string }[] } {
  const events: { id: string; topic: string }[] = [];
  return {
    events,
    publish: async (trx, e) => {
      const id = await enqueue(trx, publisher, e);
      events.push({ id, topic: e.topic });
    },
  };
}

async function scenario() {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000004702${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return { x, ...(await addRemittanceAccounts(x, kms)) };
}

const event = (x: PostedInvoiceFixture, topic: string) =>
  withTenant(h.app, x.f.tenantId, (trx: Transaction<Database>) =>
    enqueue(trx, publisher, {
      companyId: x.f.companyId,
      topic,
      aggregateType: 'sales_invoice',
      aggregateId: x.invoiceId,
      payload: { partyId: x.partyId },
    }),
  );

const run = (x: PostedInvoiceFixture, handler: OutboxHandler, eventId: string) =>
  deliver(h.app, new HandlerRegistry().register(handler), { tenantId: x.f.tenantId, eventId });

/** Store the invoice's PDF the way the worker does (request event → PDF handler). */
async function storePdf(x: PostedInvoiceFixture, outbox: InvoiceEventOutbox): Promise<void> {
  await run(x, invoicePdfHandler({ renderer, outbox, kms }), await event(x, INVOICE_PDF_REQUESTED));
}

const pdfText = (m: EmailMessage | undefined) =>
  Buffer.from(m?.attachments?.[0]?.content ?? new Uint8Array()).toString('latin1');

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000470200');
  h = await createOutboxHarness(base.f.tdb);
  publisher = await h.startRuntime();
}, 120_000);

afterAll(async () => {
  await h?.close();
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-489 the invoice email holds a stored PDF whose remittance account was replaced [T-0470]', () => {
  it('SS-PLAT-489 reviewer L-3: store with A, approve A → B, deliver the stored event — no email, a reissue is requested; the reissue sends one email printing B', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);

    const sender = new CapturingSender();
    const email = storedInvoiceEmailHandler({ sender, kms, outbox });
    outbox.events.length = 0;
    await run(x, email, await event(x, INVOICE_PDF_STORED));
    expect(sender.sent).toEqual([]);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_REQUESTED]);

    // The render job reissues, and its stored event drives the email.
    const request = outbox.events[0]?.id ?? '';
    outbox.events.length = 0;
    await run(x, invoicePdfHandler({ renderer, outbox, kms }), request);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_STORED]);
    await run(x, email, outbox.events[0]?.id ?? '');
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    expect(pdfText(m)).toContain('063-000');
    expect(pdfText(m)).not.toContain('062-000');
    expect(m?.html).toContain('063-000');
    expect(m?.html).not.toContain('062-000');
  }, 60_000);

  it('SS-PLAT-489 with the account unchanged the stored PDF is sent as today and nothing is requested', async () => {
    const { x } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    outbox.events.length = 0;
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(pdfText(sender.sent[0])).toContain('062-000');
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 a PDF that prints no account ("none") is sent even after an account is designated', async () => {
    const { x, aud, aud2 } = await scenario();
    await archiveRemittanceAccount(x, aud);
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);
    outbox.events.length = 0;
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(pdfText(sender.sent[0])).toContain('no-bsb');
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-524 a PDF that prints no account: the email body shows no account designated since, and says to contact the business [T-0489 re-review N1]', async () => {
    const { x, aud, aud2 } = await scenario();
    await archiveRemittanceAccount(x, aud);
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    const m = sender.sent[0];
    for (const body of [m?.html ?? '', m?.text ?? '']) {
      expect(body).not.toContain('063-000');
      expect(body).not.toContain('50607080');
      expect(body).toContain(CONTACT_TO_PAY_LINE);
    }
  }, 60_000);

  it('SS-PLAT-524 a PDF that prints the account in force: the body shows it and, being a way to pay, no contact line [T-0489 re-review N3]', async () => {
    const { x } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    const m = sender.sent[0];
    expect(m?.html).toContain('062-000');
    expect(m?.html).toContain('10203040');
    for (const body of [m?.html ?? '', m?.text ?? '']) {
      expect(body).not.toContain(CONTACT_TO_PAY_LINE);
    }
  }, 60_000);

  // Changed by the T-0470 security review (M-1, DL-1697): a legacy PDF of a company that has had a
  // remittance account is no longer reissued automatically; the email fails permanently for a person.
  it('SS-PLAT-489 a legacy rendition (printed account unknown) is never sent as "none printed": permanent REISSUE_NEEDS_REVIEW, no request', async () => {
    const { x } = await scenario();
    const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
    await x.f.inTenant((trx) =>
      trx
        .insertInto('app.document_rendition')
        .values({
          company_id: x.f.companyId,
          document_type: CUSTOMER_INVOICE,
          document_id: x.invoiceId,
          file_name: 'legacy.pdf',
          content_type: 'application/pdf',
          size_bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          content,
          source_event_id: null,
        })
        .execute(),
    );
    const outbox = recordingOutbox();
    const sender = new CapturingSender();
    const err = await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'REISSUE_NEEDS_REVIEW', retryable: false });
    expect(sender.sent).toEqual([]);
    expect(outbox.events).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 without an outbox to request a reissue the email fails retryably and sends nothing', async () => {
    const { x, aud2 } = await scenario();
    await storePdf(x, recordingOutbox());
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const err = await run(
      x,
      storedInvoiceEmailHandler({ sender, kms }),
      await event(x, INVOICE_PDF_STORED),
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: 'RenditionOutdatedError', retryable: true });
    expect(sender.sent).toEqual([]);
  }, 60_000);

  it('SS-PLAT-489 a change of the designation cannot commit while the email is being sent', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    let blocked: unknown = null;
    const sender = new CapturingSender(async () => {
      const c = await base.f.admin.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL lock_timeout = '300ms'`);
        blocked = await c
          .query(
            `UPDATE app.ar_settings SET remittance_bank_account_id = $1 WHERE company_id = $2`,
            [aud2, x.f.companyId],
          )
          .then(
            () => 'not blocked',
            (e: unknown) => e,
          );
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toHaveLength(1);
    expect(blocked).toMatchObject({ code: '55P03' });
  }, 60_000);
});

/**
 * T-0470 security review L-2 and I-3 (DL-1696): the guards no earlier test caught. SS-PLAT-497 —
 * the designation is locked before the email body is read; an archive of the designated account is
 * blocked by the ar_settings lock alone and ends without a deadlock; a designation that points to an
 * account no longer active is not in force; the worker gives the email its outbox.
 */
describe('SS-PLAT-497 the email locks the designation before it reads the body; archive and wiring [T-0470]', () => {
  /** Run `while` (once) while the email decrypts the account it prints, i.e. while it reads the body. */
  function hookedKms(during: () => Promise<void>): Kms & { armed: boolean } {
    const k = {
      armed: false,
      activeKeyId: kms.activeKeyId,
      wrap: (dek: Buffer, aad: string) => kms.wrap(dek, aad),
      unwrap: async (wrapped: Buffer, keyId: string, aad: string) => {
        if (k.armed) {
          k.armed = false;
          await during();
        }
        return kms.unwrap(wrapped, keyId, aad);
      },
    };
    return k;
  }

  /** Try to change the designation as the database owner, waiting at most 300 ms for locks. */
  async function tryAdmin(sqlText: string, params: unknown[], tenantId?: string): Promise<unknown> {
    const c = await base.f.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL lock_timeout = '300ms'`);
      // With the tenant set, the 0072 release trigger runs as it does for the application.
      if (tenantId) await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
      return await c.query(sqlText, params).then(
        () => 'not blocked',
        (e: unknown) => e,
      );
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  it('SS-PLAT-497 a designation change cannot commit while the email reads the body it prints', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    let blocked: unknown = null;
    const k = hookedKms(async () => {
      blocked = await tryAdmin(
        `UPDATE app.ar_settings SET remittance_bank_account_id = $1 WHERE company_id = $2`,
        [aud2, x.f.companyId],
      );
    });
    const sender = new CapturingSender();
    k.armed = true;
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms: k, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(blocked).toMatchObject({ code: '55P03' });
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-497 archiving the designated account waits for the email (ar_settings lock alone) and neither side deadlocks', async () => {
    const { x, aud } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    let blocked: unknown = null;
    let archive: Promise<void> | null = null;
    const sender = new CapturingSender(async () => {
      // The owner's archive (release trigger updates ar_settings) cannot get past the lock.
      blocked = await tryAdmin(
        `UPDATE app.bank_account SET status = 'archived' WHERE id = $1`,
        [aud],
        x.f.tenantId,
      );
      // The application's archive, started now, waits and completes after the email commits.
      archive = archiveRemittanceAccount(x, aud);
    });
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(blocked).toMatchObject({ code: '55P03' });
    await expect(archive).resolves.toBeUndefined();
    expect(sender.sent).toHaveLength(1);
    expect(pdfText(sender.sent[0])).toContain('062-000');
  }, 60_000);

  it('SS-PLAT-497 an archive that holds the account row when the email starts ends without a deadlock (review L-2)', async () => {
    const { x, aud } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    const sender = new CapturingSender();
    let reached: () => void = () => {};
    const bodyRead = new Promise<void>((r) => {
      reached = r;
    });
    const k = hookedKms(async () => {
      reached();
    });
    k.armed = true;
    const sentId = await event(x, INVOICE_PDF_STORED);
    let email: Promise<unknown> = Promise.resolve();
    // The reviewer's order: the archive holds the bank-account row, the email starts, the archive
    // then updates the row (its 0072 trigger updates ar_settings).
    const archive = await withTenant(h.app, x.f.tenantId, async (trx) => {
      await sql`SELECT 1 FROM app.bank_account WHERE id = ${aud} FOR UPDATE`.execute(trx);
      email = run(x, storedInvoiceEmailHandler({ sender, kms: k, outbox }), sentId).then(
        () => 'sent',
        (e: unknown) => e,
      );
      // Go on once the email has its ar_settings lock: it reads the body, or it waits for a lock.
      const waiting = (async () => {
        for (let i = 0; i < 400; i++) {
          const { rows } = await base.f.admin.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR SHARE%'`,
          );
          if ((rows[0]?.n ?? 0) > 0) return;
          await new Promise((r) => setTimeout(r, 10));
        }
      })();
      await Promise.race([bodyRead, waiting]);
      await sql`UPDATE app.bank_account SET status = 'archived' WHERE id = ${aud}`.execute(trx);
    }).then(
      () => 'archived',
      (e: unknown) => e,
    );
    expect([archive, await email]).toEqual(['archived', 'sent']);
    expect(sender.sent).toHaveLength(1);
  }, 60_000);

  it('SS-PLAT-497 a designation pointing to an account that is no longer active is not in force', async () => {
    const { x, aud } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    // Archive without the release trigger (as migration 0071 could leave it): still designated.
    const c = await base.f.admin.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = replica`);
      await c.query(`UPDATE app.bank_account SET status = 'archived' WHERE id = $1`, [aud]);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    outbox.events.length = 0;
    const sender = new CapturingSender();
    await run(
      x,
      storedInvoiceEmailHandler({ sender, kms, outbox }),
      await event(x, INVOICE_PDF_STORED),
    );
    expect(sender.sent).toEqual([]);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_REQUESTED]);
  }, 60_000);

  it('SS-PLAT-497 the worker wires its outbox into the invoice email (an outdated PDF requests a reissue)', async () => {
    const { x, aud2 } = await scenario();
    const outbox = recordingOutbox();
    await storePdf(x, outbox);
    await designateRemittanceAccount(x, aud2);
    const sender = new CapturingSender();
    const { handlers } = invoiceHandlersFromEnv({}, { sender, outbox, kms });
    const email = handlers.find((hd) => hd.topics.includes(INVOICE_PDF_STORED));
    if (!email) throw new Error('no invoice email handler');
    outbox.events.length = 0;
    await run(x, email, await event(x, INVOICE_PDF_STORED));
    expect(sender.sent).toEqual([]);
    expect(outbox.events.map((e) => e.topic)).toEqual([INVOICE_PDF_REQUESTED]);
  }, 60_000);
});
