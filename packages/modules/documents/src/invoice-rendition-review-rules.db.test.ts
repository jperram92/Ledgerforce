/**
 * T-0487 (RQ-0258 F5, DL-1713, DL-1737, migration 0119): the database rules of a person's review of a legacy
 * invoice PDF (stored before 0118, printed account unknown). Real PostgreSQL as lf_app under RLS.
 *
 * SS-PLAT-511 (rules) — a legacy PDF is never superseded without a latest `reissue` review: no review
 *   and a `mismatch` review are refused, a `reissue` review allows exactly the next version; a
 *   review names the current legacy version only, needs all three confirmations for `reissue` and a
 *   reason, and can never be changed or removed; another tenant sees none.
 * SS-PLAT-527 (rules; T-0487 security review M-2, I-3) — after a person records a `mismatch` for a
 *   version, a `reissue` of that version by the same person is refused whatever today's details
 *   are; another person with the permission may record it; the database sets `reviewed_at` itself.
 */
import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUSTOMER_INVOICE } from './invoice-rendition.ts';
import { createPostedInvoiceFixture, type PostedInvoiceFixture } from './testing/posted-invoice.ts';

const fixtures: PostedInvoiceFixture[] = [];
let base: PostedInvoiceFixture;
let seq = 0;

async function fixture(): Promise<PostedInvoiceFixture> {
  seq++;
  const x = await createPostedInvoiceFixture(
    `01900000-0000-7000-8000-0000005111${seq.toString(16).padStart(2, '0')}`,
    { tdb: base.f.tdb },
  );
  fixtures.push(x);
  return x;
}

const pdf = (text: string) => {
  const content = Buffer.from(`%PDF-1.7\n${text}\n%%EOF`);
  return {
    content,
    size_bytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  };
};

/** A PDF stored the way the code before 0118 stored it: no marker, no snapshot. */
async function insertLegacy(x: PostedInvoiceFixture, snapshot = false): Promise<string> {
  const r = await x.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        file_name: 'legacy.pdf',
        content_type: 'application/pdf',
        source_event_id: null,
        ...pdf(`legacy ${randomUUID()}`),
        ...(snapshot ? { remittance_printed: 'none', document_snapshot: '{}' } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );
  return r.id;
}

const reissue = (
  x: PostedInvoiceFixture,
  supersedes: string,
  reason: 'remittance_unknown' | 'remittance_changed' = 'remittance_unknown',
  version = 2,
) =>
  x.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition_reissue')
      .values({
        company_id: x.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: x.invoiceId,
        version,
        supersedes_id: supersedes,
        reason,
        file_name: 'x.pdf',
        content_type: 'application/pdf',
        source_event_id: null,
        remittance_printed: 'none',
        remittance_bank_account_id: null,
        document_snapshot: JSON.stringify({ invoiceNo: 'X' }),
        ...pdf(`v${String(version)} ${randomUUID()}`),
      })
      .returning('id')
      .executeTakeFirstOrThrow(),
  );

interface ReviewOver {
  rendition_id?: string;
  outcome?: 'reissue' | 'mismatch';
  seller_matches?: boolean;
  buyer_matches?: boolean;
  lines_match?: boolean;
  reason?: string;
  /** The reviewer; a new Approver when absent. */
  by?: string;
  /** A time the caller tries to set; the trigger replaces it. */
  reviewed_at?: string;
}
async function review(x: PostedInvoiceFixture, renditionId: string, over: ReviewOver = {}) {
  const user = over.by ?? (await x.f.addUser('approver'));
  const at = over.reviewed_at ?? null;
  const v = {
    rendition_id: renditionId,
    outcome: 'reissue',
    seller_matches: true,
    buyer_matches: true,
    lines_match: true,
    reason: 'Compared the PDF with today: same seller, buyer and lines.',
    ...over,
  };
  return x.f.inTenant(async (trx) => {
    const { rows } = await sql<{ id: string }>`
      INSERT INTO app.document_rendition_review
        (company_id, document_type, document_id, rendition_id, outcome, seller_matches,
         buyer_matches, lines_match, reason, snapshot_sha256, reviewed_by, idempotency_key,
         reviewed_at)
      VALUES (${x.f.companyId}, ${CUSTOMER_INVOICE}, ${x.invoiceId}::uuid, ${v.rendition_id}::uuid,
              ${v.outcome}, ${v.seller_matches}, ${v.buyer_matches}, ${v.lines_match}, ${v.reason},
              ${'a'.repeat(64)}, ${user}::uuid, ${randomUUID()},
              coalesce(${at}::timestamptz, clock_timestamp()))
      RETURNING id`.execute(trx);
    return rows[0]?.id ?? '';
  });
}

beforeAll(async () => {
  base = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000511100');
}, 120_000);

afterAll(async () => {
  for (const x of fixtures.splice(0)) await x.f.close();
  await (base as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-511 a legacy PDF is issued again only after a person reviews it [T-0487]', () => {
  it('SS-PLAT-511 no review, then a mismatch review, refuse the reissue; a reissue review allows the next version', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    await expect(reissue(x, legacy)).rejects.toMatchObject({ code: '23514' });
    await expect(reissue(x, legacy, 'remittance_changed')).rejects.toMatchObject({
      code: '23514',
    });
    await review(x, legacy, {
      outcome: 'mismatch',
      seller_matches: false,
      reason: 'The customer has a new legal name since.',
    });
    await expect(reissue(x, legacy)).rejects.toMatchObject({ code: '23514' });
    await review(x, legacy);
    // The latest review decides: a later mismatch would block again, so order matters.
    const v2 = await reissue(x, legacy);
    expect(v2.id).toMatch(/^[0-9a-f-]{36}$/);
    // Once superseded, the legacy version is no longer current: it cannot be reviewed again.
    await expect(review(x, legacy)).rejects.toMatchObject({ code: '23514' });
  }, 60_000);

  it('SS-PLAT-511 a later mismatch review blocks a reissue that an earlier reissue review allowed', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    await review(x, legacy);
    await review(x, legacy, {
      outcome: 'mismatch',
      buyer_matches: false,
      reason: 'Second look: the buyer ABN differs.',
    });
    await expect(reissue(x, legacy)).rejects.toMatchObject({ code: '23514' });
  }, 60_000);

  it('SS-PLAT-511 a review names the current legacy version, needs all confirmations for reissue and a reason', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    await expect(review(x, randomUUID())).rejects.toMatchObject({ code: '23514' });
    await expect(review(x, legacy, { lines_match: false })).rejects.toMatchObject({
      code: '23514',
    });
    await expect(review(x, legacy, { reason: 'ok' })).rejects.toMatchObject({ code: '23514' });
    // A version whose printed account is recorded (0118 and later) never needs a review.
    const y = await fixture();
    const known = await insertLegacy(y, true);
    await expect(review(y, known)).rejects.toMatchObject({ code: '23514' });
    await expect(review(x, legacy)).resolves.toMatch(/^[0-9a-f-]{36}$/);
  }, 60_000);

  it('SS-PLAT-511 a review is never changed or removed, and another tenant sees none', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    const id = await review(x, legacy);
    await expect(
      x.f.inTenant((trx) =>
        sql`UPDATE app.document_rendition_review SET reason = 'changed afterwards, really' WHERE id = ${id}::uuid`.execute(
          trx,
        ),
      ),
    ).rejects.toBeDefined();
    await expect(
      x.f.inTenant((trx) =>
        sql`DELETE FROM app.document_rendition_review WHERE id = ${id}::uuid`.execute(trx),
      ),
    ).rejects.toBeDefined();
    await expect(
      base.f.admin.query(
        `UPDATE app.document_rendition_review SET reason = 'changed by the superuser' WHERE id = $1`,
        [id],
      ),
    ).rejects.toBeDefined();
    const y = await fixture();
    const seen = await y.f.inTenant((trx) =>
      sql<{ n: number }>`SELECT count(*)::int AS n FROM app.document_rendition_review`.execute(trx),
    );
    expect(seen.rows[0]?.n).toBe(0);
  }, 60_000);
});

describe('SS-PLAT-527 after a mismatch, only another person may record a reissue (rules) [T-0487]', () => {
  it('SS-PLAT-527 the person who recorded a mismatch cannot record a reissue of that version; another person can, and the version is then issued', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    const first = await x.f.addUser('approver');
    await review(x, legacy, {
      by: first,
      outcome: 'mismatch',
      buyer_matches: false,
      reason: 'The customer was renamed after the invoice was issued.',
    });
    // Any digest, any time later: the old PDF is the same, so is the finding (DL-1737).
    await expect(review(x, legacy, { by: first })).rejects.toMatchObject({ code: '23514' });
    await expect(reissue(x, legacy)).rejects.toMatchObject({ code: '23514' });
    // The same person may record another mismatch (it blocks nothing more).
    await expect(
      review(x, legacy, { by: first, outcome: 'mismatch', lines_match: false }),
    ).resolves.toMatch(/^[0-9a-f-]{36}$/);
    const second = await x.f.addUser('owner');
    await expect(review(x, legacy, { by: second })).resolves.toMatch(/^[0-9a-f-]{36}$/);
    await expect(reissue(x, legacy)).resolves.toMatchObject({ id: expect.any(String) });
  }, 60_000);

  it('SS-PLAT-527 the database sets reviewed_at: a review dated in the future by its caller is stored with the current time', async () => {
    const x = await fixture();
    const legacy = await insertLegacy(x);
    const id = await review(x, legacy, { reviewed_at: '2999-01-01T00:00:00Z' });
    const { rows } = await base.f.admin.query<{ late: boolean }>(
      `SELECT reviewed_at > clock_timestamp() + interval '1 minute' AS late
         FROM app.document_rendition_review WHERE id = $1`,
      [id],
    );
    expect(rows[0]?.late).toBe(false);
  }, 60_000);
});
