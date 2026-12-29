/**
 * T-0487 (RQ-0258, DL-1711..DL-1714, ADR-0143 amendment 4): the API for earlier invoice PDF
 * versions and for a person's review of a legacy PDF. Real NestJS app, real PostgreSQL as lf_app,
 * real sessions, permissions and step-up.
 *
 * SS-PLAT-509 — `GET /ar/invoices/:id/pdf/versions` (ar.read) lists every version with date, size,
 *   reason, state and printed bank details as a status, never an account id or number. An earlier
 *   version downloads only with ar.invoice.pdf_history.read (Approver, Auditor; not the AR clerk),
 *   marked as replaced in its file name and a header; the version in force is not served there.
 * SS-PLAT-510 — `GET/POST /ar/invoices/:id/pdf/review` (ar.invoice.pdf_review, step-up,
 *   Idempotency-Key): the view; refusals (permission, stale step-up, no key, changed details,
 *   missing confirmations, short reason, no review needed, no PDF); a decision is recorded,
 *   audited, queues one request and replays with the same key.
 * Security review 1 (DL-1736..DL-1738):
 * SS-PLAT-526 — the view says whether an email goes out (`email`), to whom (masked) and what is
 *   owed (`amounts`), and needs a fresh step-up like the decision.
 * SS-PLAT-527 — after the person's own mismatch, their reissue is 409 `review_needs_another_person`
 *   and the view says so (`mismatch_by_you`, `reissue_allowed`); another person may decide.
 * SS-PLAT-528 — while a reissue is pending, the view says so and a decision is 409 `review_pending`.
 */
import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DocumentOutbox } from '@ledgerforce/ar';
import {
  CUSTOMER_INVOICE,
  INVOICE_PDF_REQUESTED,
  storeInvoiceRendition,
  type PdfRenderPort,
} from '@ledgerforce/documents';
import {
  addRemittanceAccounts,
  createPostedInvoiceFixture,
  designateRemittanceAccount,
  type PostedInvoiceFixture,
} from '@ledgerforce/documents/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
/** An invoice whose PDF was reissued after the account changed: v1 replaced, v2 in force. */
let hist: PostedInvoiceFixture;
/** A legacy PDF (no marker) of a company that has had a remittance account: needs review. */
let leg: PostedInvoiceFixture;
/** An invoice of the same tenant as `leg` without any PDF, used for 404 and key reuse. */
let accounts = { aud: '', aud2: '' };
let api: Api;
const cookies = new Map<string, string>();

const renderer: PdfRenderPort = {
  render: async (html: string) => {
    const bsb = /06[23]-000/.exec(html)?.[0] ?? 'no-bsb';
    return new TextEncoder().encode(`%PDF-1.7\n${bsb}\n%%EOF`);
  },
};

const outbox: DocumentOutbox = {
  publish: async (trx, e) => {
    await sql`INSERT INTO app.outbox_event (company_id, topic, aggregate_type, aggregate_id, payload)
              VALUES (${e.companyId}, ${e.topic}, ${e.aggregateType}, ${e.aggregateId}::uuid,
                      ${JSON.stringify(e.payload)}::jsonb)`.execute(trx);
  },
};

const store = (fx: PostedInvoiceFixture) =>
  fx.f.inTenant((trx) =>
    storeInvoiceRendition(trx, {
      companyId: fx.f.companyId,
      invoiceId: fx.invoiceId,
      renderer,
      sourceEventId: null,
      kms,
    }),
  );

async function person(fx: PostedInvoiceFixture, name: string, role: string, authAgoMs = 60_000) {
  if (!api.sessions) throw new Error('sessions not configured');
  const id = randomUUID();
  await fx.f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [id, fx.f.tenantId, `${name.toLowerCase()}@pdf487.test`, name],
  );
  await fx.f.admin.query(
    `INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)`,
    [fx.f.tenantId, id, role],
  );
  cookies.set(
    name,
    await api.sessions.create(fx.f.tenantId, {
      userId: id,
      amr: ['pwd', 'otp'],
      acr: null,
      authTime: new Date(Date.now() - authAgoMs),
    }),
  );
  return id;
}

const SAME_ORIGIN = {
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
};

function call(
  method: string,
  path: string,
  who: string,
  headers: Record<string, string> = {},
  body?: unknown,
): Promise<Response> {
  const h: Record<string, string> = { ...SAME_ORIGIN, ...headers };
  const c = cookies.get(who);
  if (c) h.cookie = `lf_session=${c}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  return fetch(`${api.url}${path}`, {
    method,
    headers: h,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const base = (fx: PostedInvoiceFixture, invoiceId = fx.invoiceId) =>
  `/ar/invoices/${invoiceId}/pdf`;
const q = (fx: PostedInvoiceFixture) => `?company_id=${fx.f.companyId}`;

const decide = (who: string, body: Record<string, unknown>, key: string | null = randomUUID()) =>
  call(
    'POST',
    `${base(leg)}/review${q(leg)}`,
    who,
    key === null ? {} : { 'idempotency-key': key },
    body,
  );

const reissueBody = (digest: string) => ({
  outcome: 'reissue',
  digest,
  reason: 'Compared the old PDF with today: seller, buyer, lines and amounts are the same.',
  seller_matches: true,
  buyer_matches: true,
  lines_match: true,
  email_sends: false,
});

beforeAll(async () => {
  hist = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000509001');
  leg = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000509002', {
    tdb: hist.f.tdb,
  });
  const h = await addRemittanceAccounts(hist, kms);
  await store(hist);
  await designateRemittanceAccount(hist, h.aud2);
  await store(hist); // the reissue: version 2 printing B
  accounts = await addRemittanceAccounts(leg, kms);
  const content = Buffer.from('%PDF-1.7\nlegacy 062-000\n%%EOF');
  await leg.f.inTenant((trx) =>
    trx
      .insertInto('app.document_rendition')
      .values({
        company_id: leg.f.companyId,
        document_type: CUSTOMER_INVOICE,
        document_id: leg.invoiceId,
        file_name: `${leg.invoiceNo}.pdf`,
        content_type: 'application/pdf',
        size_bytes: content.length,
        sha256: createHash('sha256').update(content).digest('hex'),
        content,
        source_event_id: null,
      })
      .execute(),
  );
  api = await createApi({
    databaseUrl: hist.f.tdb.url('lf_app'),
    sessions: {},
    documentOutbox: outbox,
  });
  await person(hist, 'clerk', 'ar_clerk');
  await person(hist, 'approver', 'approver');
  await person(hist, 'auditor', 'auditor');
  await person(hist, 'accountant', 'accountant');
  await person(leg, 'legClerk', 'ar_clerk');
  await person(leg, 'legApprover', 'approver');
  await person(leg, 'legStale', 'approver', 3_600_000);
  await person(leg, 'legOwner', 'owner');
  await person(leg, 'otherTenantApprover', 'approver');
}, 240_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (leg as PostedInvoiceFixture | undefined)?.f.close();
  await (hist as PostedInvoiceFixture | undefined)?.f.close();
});

describe('SS-PLAT-509 earlier PDF versions are listed for ar.read and downloaded marked as replaced [T-0487]', () => {
  it('SS-PLAT-509 the list shows date, size, reason, state and printed bank details as a status, never an account', async () => {
    const r = await call('GET', `${base(hist)}/versions${q(hist)}`, 'clerk');
    expect(r.status).toBe(200);
    const body = (await r.json()) as { versions: Record<string, unknown>[] };
    expect(body.versions.map((v) => [v.version, v.state, v.printed, v.reason])).toEqual([
      [2, 'current', 'in_force', 'remittance_changed'],
      [1, 'replaced', 'replaced', null],
    ]);
    expect(body.versions[0]).toMatchObject({
      file_name: `${hist.invoiceNo}.pdf`,
      size_bytes: expect.any(Number),
      stored_at: expect.any(String),
    });
    const text = JSON.stringify(body);
    for (const secret of ['10203040', '50607080', '062-000', '063-000']) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/bank_account_id|"id"/);
  });

  it('SS-PLAT-509 an earlier version needs ar.invoice.pdf_history.read: the AR clerk and the Accountant are refused', async () => {
    for (const who of ['clerk', 'accountant']) {
      const r = await call('GET', `${base(hist)}/versions/1${q(hist)}`, who);
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ permission: 'ar.invoice.pdf_history.read' });
    }
  });

  it('SS-PLAT-509 the Approver and the Auditor get version 1 marked as replaced; the version in force is not served there', async () => {
    for (const who of ['approver', 'auditor']) {
      const r = await call('GET', `${base(hist)}/versions/1${q(hist)}`, who);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toBe('application/pdf');
      expect(r.headers.get('content-disposition')).toContain(
        `${hist.invoiceNo}-version-1-REPLACED-do-not-send.pdf`,
      );
      expect(r.headers.get('x-ledgerforce-version-status')).toBe('replaced');
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await r.arrayBuffer()).toString('latin1')).toContain('062-000');
    }
    expect((await call('GET', `${base(hist)}/versions/2${q(hist)}`, 'approver')).status).toBe(404);
    expect((await call('GET', `${base(hist)}/versions/3${q(hist)}`, 'approver')).status).toBe(404);
    expect((await call('GET', `${base(hist)}/versions/x${q(hist)}`, 'approver')).status).toBe(404);
    // A scripted cross-site request cannot tell a download from a 404 (DL-1587).
    const cross = await call('GET', `${base(hist)}/versions/1${q(hist)}`, 'approver', {
      'sec-fetch-site': 'cross-site',
      'sec-fetch-mode': 'no-cors',
      'sec-fetch-dest': 'empty',
    });
    expect(cross.status).toBe(404);
  });

  it('SS-PLAT-509 another tenant sees neither the list nor a version', async () => {
    expect(
      (await call('GET', `${base(hist)}/versions${q(hist)}`, 'otherTenantApprover')).status,
    ).toBe(404);
    expect(
      (await call('GET', `${base(hist)}/versions/1${q(hist)}`, 'otherTenantApprover')).status,
    ).toBe(404);
  });

  it('SS-PLAT-509 the legacy PDF that needs review downloads marked as such', async () => {
    const list = (await (
      await call('GET', `${base(leg)}/versions${q(leg)}`, 'legClerk')
    ).json()) as { versions: Record<string, unknown>[] };
    expect(list.versions.map((v) => [v.version, v.state, v.printed])).toEqual([
      [1, 'needs_review', 'not_recorded'],
    ]);
    const r = await call('GET', `${base(leg)}/versions/1${q(leg)}`, 'legApprover');
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toContain(
      `${leg.invoiceNo}-version-1-NEEDS-REVIEW-do-not-send.pdf`,
    );
    expect(r.headers.get('x-ledgerforce-version-status')).toBe('needs_review');
  });
});

describe('SS-PLAT-510 the review of a legacy PDF: view, refusals, decision [T-0487]', () => {
  it('SS-PLAT-510 the view shows today’s document and the masked account; the AR clerk is refused', async () => {
    expect((await call('GET', `${base(leg)}/review${q(leg)}`, 'legClerk')).status).toBe(403);
    const r = await call('GET', `${base(leg)}/review${q(leg)}`, 'legApprover');
    expect(r.status).toBe(200);
    const v = (await r.json()) as Record<string, unknown>;
    expect(v).toMatchObject({
      version: 1,
      file_name: `${leg.invoiceNo}.pdf`,
      digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      email_held: false,
      email: { sends: false, reason: 'not_held', to: [], cc: [] },
      amounts: { total: '1375.0000', owed: '1375.0000' },
      pending: false,
      mismatch_by_you: false,
      reissue_allowed: true,
      latest_review: null,
      reviews: [],
      remittance: { account_name: 'Harbour Co Pty Ltd', bsb: '062-000', last3: '040' },
      document: {
        seller: { legal_name: 'Harbour Co Pty Ltd', abn: '51824753556' },
        invoice_no: leg.invoiceNo,
        gross: '1375.0000',
      },
    });
    expect(JSON.stringify(v)).not.toContain('10203040');
    // The current download still refuses, pointing to the review.
    const pdf = await call('GET', `${base(leg)}${q(leg)}`, 'legClerk');
    expect(pdf.status).toBe(409);
    expect(await pdf.json()).toMatchObject({
      error: 'pdf_needs_review',
      message: expect.stringContaining('invoice page'),
    });
    void accounts;
  });

  it('SS-PLAT-510 refusals: stale step-up, no key, changed digest, missing confirmations, short reason', async () => {
    const view = (await (
      await call('GET', `${base(leg)}/review${q(leg)}`, 'legApprover')
    ).json()) as {
      digest: string;
    };
    // The download in the previous test queued its reissue-only request (T-0470); count from here.
    const before = await countRequests();
    const stale = await decide('legStale', reissueBody(view.digest));
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: 'step_up_required' });
    const noKey = await decide('legApprover', reissueBody(view.digest), null);
    expect(noKey.status).toBe(400);
    const changed = await decide('legApprover', reissueBody('0'.repeat(64)));
    expect(changed.status).toBe(409);
    expect(await changed.json()).toMatchObject({ error: 'review_details_changed' });
    const unconfirmed = await decide('legApprover', {
      ...reissueBody(view.digest),
      lines_match: false,
    });
    expect(unconfirmed.status).toBe(422);
    expect(await unconfirmed.json()).toMatchObject({ error: 'review_not_confirmed' });
    const short = await decide('legApprover', { ...reissueBody(view.digest), reason: 'ok' });
    expect(short.status).toBe(422);
    expect(await short.json()).toMatchObject({ error: 'review_invalid_reason' });
    const bad = await decide('legApprover', { ...reissueBody(view.digest), outcome: 'maybe' });
    expect(bad.status).toBe(400);
    // Re-review 1 L-6: the decision says what the page promised about the email.
    const { email_sends: _e, ...noPromise } = reissueBody(view.digest);
    void _e;
    expect((await decide('legApprover', noPromise)).status).toBe(400);
    const promised = await decide('legApprover', {
      ...reissueBody(view.digest),
      email_sends: true,
    });
    expect(promised.status).toBe(409);
    expect(await promised.json()).toMatchObject({
      error: 'review_email_changed',
      message: expect.stringContaining('reload the page'),
    });
    expect(await countRequests()).toBe(before);
  });

  it('SS-PLAT-526 the view needs a fresh step-up, like the decision', async () => {
    const r = await call('GET', `${base(leg)}/review${q(leg)}`, 'legStale');
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({ error: 'step_up_required' });
  });

  it('SS-PLAT-527 after their own mismatch a person is refused a reissue with a reason; the view says so', async () => {
    const view = (await (
      await call('GET', `${base(leg)}/review${q(leg)}`, 'legApprover')
    ).json()) as { digest: string };
    const before = await countRequests();
    const m = await decide('legApprover', {
      ...reissueBody(view.digest),
      outcome: 'mismatch',
      buyer_matches: false,
      reason: 'The buyer on the stored PDF is not the buyer of the invoice today.',
    });
    expect(m.status).toBe(201);
    expect(await m.json()).toMatchObject({ requested: null, review: { outcome: 'mismatch' } });
    const mine = (await (
      await call('GET', `${base(leg)}/review${q(leg)}`, 'legApprover')
    ).json()) as Record<string, unknown>;
    expect(mine).toMatchObject({ mismatch_by_you: true, reissue_allowed: false, pending: false });
    const refused = await decide('legApprover', reissueBody(view.digest));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: 'review_needs_another_person',
      message: expect.stringContaining('credit it'),
    });
    const theirs = (await (
      await call('GET', `${base(leg)}/review${q(leg)}`, 'legOwner')
    ).json()) as Record<string, unknown>;
    expect(theirs).toMatchObject({ mismatch_by_you: false, reissue_allowed: true });
    // Re-review 1 L-9: the other person sees the mismatch, who recorded it and why.
    expect(theirs['reviews']).toEqual([
      expect.objectContaining({
        outcome: 'mismatch',
        reason: 'The buyer on the stored PDF is not the buyer of the invoice today.',
        reviewer_name: expect.stringMatching(/\S/),
      }),
    ]);
    expect(await countRequests()).toBe(before);
  });

  it('SS-PLAT-510 SS-PLAT-527 a reissue decision by another person is recorded, audited and queues one request; the same key replays it', async () => {
    const view = (await (await call('GET', `${base(leg)}/review${q(leg)}`, 'legOwner')).json()) as {
      digest: string;
    };
    const key = randomUUID();
    const before = await countRequests();
    const r = await decide('legOwner', reissueBody(view.digest), key);
    expect(r.status).toBe(201);
    const body = (await r.json()) as {
      review: { id: string };
      requested: string;
      replayed: boolean;
    };
    expect(body).toMatchObject({
      requested: 'reissue_only',
      replayed: false,
      review: { outcome: 'reissue', sync_issues_closed: 0 },
    });
    expect(await countRequests()).toBe(before + 1);
    const audit = await leg.f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log
        WHERE entity_type = 'document_rendition_review' AND entity_id = $1`,
      [body.review.id],
    );
    expect(audit.rows[0]?.after).toMatchObject({ outcome: 'reissue', invoice_id: leg.invoiceId });
    const again = await decide('legOwner', reissueBody(view.digest), key);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ replayed: true, review: { id: body.review.id } });
    expect(await countRequests()).toBe(before + 1);
  });

  it('SS-PLAT-528 while the reissue is pending the view says so and another decision is refused', async () => {
    const v = (await (await call('GET', `${base(leg)}/review${q(leg)}`, 'legOwner')).json()) as {
      digest: string;
      pending: boolean;
      reissue_allowed: boolean;
    };
    expect(v).toMatchObject({ pending: true, reissue_allowed: false });
    const before = await countRequests();
    const r = await decide('legOwner', reissueBody(v.digest));
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'review_pending' });
    expect(await countRequests()).toBe(before);
  });

  it('SS-PLAT-510 a PDF in force needs no review; an invoice without a PDF is 404', async () => {
    const r = await call('GET', `${base(hist)}/review${q(hist)}`, 'approver');
    expect(r.status).toBe(409);
    expect(await r.json()).toMatchObject({ error: 'review_not_needed' });
    const none = await call('GET', `${base(leg, leg.draftId)}/review${q(leg)}`, 'legApprover');
    expect(none.status).toBe(404);
  });
});

async function countRequests(): Promise<number> {
  const { rows } = await leg.f.admin.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM app.outbox_event
      WHERE tenant_id = $1 AND aggregate_id = $2 AND topic = $3`,
    [leg.f.tenantId, leg.invoiceId, INVOICE_PDF_REQUESTED],
  );
  return rows[0]?.n ?? 0;
}

describe('SS-PLAT-571 the decision is bound to the recipient shown; a failed request names its Sync issue [T-0508]', () => {
  let held: PostedInvoiceFixture;
  let approverId = '';
  const hq = () => `?company_id=${held.f.companyId}`;
  const reviewPath = () => `/ar/invoices/${held.invoiceId}/pdf/review${hq()}`;
  const viewOf = async () =>
    (await (await call('GET', reviewPath(), 'heldApprover')).json()) as {
      digest: string;
      pending: boolean;
      pending_issue_id: string | null;
      email: { sends: boolean; to: string[]; cc: string[]; recipients_digest: string | null };
    };
  const decideHeld = (body: Record<string, unknown>) =>
    call('POST', reviewPath(), 'heldApprover', { 'idempotency-key': randomUUID() }, body);
  const requests = async () =>
    (
      await held.f.admin.query<{ id: string; payload: Record<string, unknown> }>(
        `SELECT id, payload FROM app.outbox_event
          WHERE tenant_id = $1 AND aggregate_id = $2 AND topic = $3 AND payload ? 'reviewId'`,
        [held.f.tenantId, held.invoiceId, INVOICE_PDF_REQUESTED],
      )
    ).rows;

  beforeAll(async () => {
    held = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000509003', {
      tdb: hist.f.tdb,
    });
    // A legacy PDF needs review only once the company has remittance accounts (as `leg`).
    await addRemittanceAccounts(held, kms);
    const content = Buffer.from('%PDF-1.7\nlegacy held\n%%EOF');
    await held.f.inTenant((trx) =>
      trx
        .insertInto('app.document_rendition')
        .values({
          company_id: held.f.companyId,
          document_type: CUSTOMER_INVOICE,
          document_id: held.invoiceId,
          file_name: `${held.invoiceNo}.pdf`,
          content_type: 'application/pdf',
          size_bytes: content.length,
          sha256: createHash('sha256').update(content).digest('hex'),
          content,
          source_event_id: null,
        })
        .execute(),
    );
    // The invoice email waits for its PDF: an unhandled request of the email (held).
    await held.f.inTenant((trx) =>
      outbox.publish(trx, {
        companyId: held.f.companyId,
        topic: INVOICE_PDF_REQUESTED,
        aggregateType: 'customer_invoice',
        aggregateId: held.invoiceId,
        payload: { partyId: held.partyId, purpose: 'invoice_email' },
      }),
    );
    approverId = await person(held, 'heldApprover', 'approver');
  }, 240_000);

  afterAll(async () => {
    await (held as PostedInvoiceFixture | undefined)?.f.close();
  });

  it('SS-PLAT-571 the view gives the recipients digest; a decision with a stale one is 409 review_recipient_changed and records nothing; the reloaded view shows the new recipient and its digest is accepted', async () => {
    const v = await viewOf();
    // In full for the person who decides (T-0508 security review 1 L-2, DL-1835).
    expect(v.email).toMatchObject({ sends: true, to: ['ap@acme.example'], cc: [] });
    expect(v.email.recipients_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(v.pending_issue_id).toBeNull();
    await held.f.admin.query(
      `UPDATE app.party_contact SET email = 'new.accounts@acme.example'
        WHERE id IN (SELECT contact_id FROM app.party_contact_role
                      WHERE party_id = $1 AND role = 'billing_to')`,
      [held.partyId],
    );
    const stale = await decideHeld({
      ...reissueBody(v.digest),
      email_sends: true,
      email_recipients_digest: v.email.recipients_digest,
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      error: 'review_recipient_changed',
      message: expect.stringContaining('reload the page'),
    });
    expect(await requests()).toEqual([]);
    const bad = await decideHeld({
      ...reissueBody(v.digest),
      email_sends: true,
      email_recipients_digest: 'not-a-digest',
    });
    expect(bad.status).toBe(400);
    // Sending the held email without saying to whom is refused the same way.
    const missing = await decideHeld({ ...reissueBody(v.digest), email_sends: true });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ error: 'review_recipient_changed' });
    expect(await requests()).toEqual([]);
    const again = await viewOf();
    expect(again.email.to).toEqual(['new.accounts@acme.example']);
    const ok = await decideHeld({
      ...reissueBody(again.digest),
      email_sends: true,
      email_recipients_digest: again.email.recipients_digest,
    });
    expect(ok.status).toBe(201);
    const [request] = await requests();
    expect(request?.payload).toMatchObject({
      purpose: 'invoice_email',
      recipientsSha256: again.email.recipients_digest,
    });
    // The audit names who approved (the actor) and to whom only as a digest (security review 1).
    const audit = await held.f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log
        WHERE entity_type = 'document_rendition_review' AND entity_id = $1`,
      [((await ok.json()) as { review: { id: string } }).review.id],
    );
    expect(audit.rows[0]?.after).toMatchObject({
      email_recipients_sha256: again.email.recipients_digest,
    });
    expect(JSON.stringify(audit.rows[0]?.after)).not.toContain('acme.example');
  });

  it('SS-PLAT-571 while the request’s failure is open the view names the Sync issue to retry; once ignored, the review is no longer pending', async () => {
    // Self-contained when run alone: the decision of the test above, if it did not run.
    if ((await requests()).length === 0) {
      const v = await viewOf();
      const r = await decideHeld({
        ...reissueBody(v.digest),
        email_sends: true,
        email_recipients_digest: v.email.recipients_digest,
      });
      expect(r.status).toBe(201);
    }
    const [request] = await requests();
    const { rows } = await held.f.admin.query<{ id: string }>(
      `INSERT INTO app.sync_issue
         (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
          error_code, retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
       VALUES ($1, $2, $3, 'documents.invoice_pdf', 'documents', 'open', 1, 'RenditionError',
               'RENDER_FAILED', false, 'failed', gen_random_uuid(), clock_timestamp(), clock_timestamp())
       RETURNING id`,
      [held.f.tenantId, held.f.companyId, request?.id],
    );
    const issueId = rows[0]?.id ?? '';
    expect(await viewOf()).toMatchObject({ pending: true, pending_issue_id: issueId });
    await held.f.admin.query(
      `UPDATE app.sync_issue SET status = 'ignored', status_changed_by = $2 WHERE id = $1`,
      [issueId, approverId],
    );
    expect(await viewOf()).toMatchObject({ pending: false, pending_issue_id: null });
  });
});

describe('SS-PLAT-571 changed recipients are confirmed on the PDF page with the review permission and its step-up [T-0508 security review 1 L-2, L-3, L-4, DL-1835]', () => {
  let fx: PostedInvoiceFixture;
  const fq = () => `?company_id=${fx.f.companyId}`;
  const path = () => `/ar/invoices/${fx.invoiceId}/pdf/review/recipients${fq()}`;
  const NEW = ['changed', 'acme.example'].join('@');
  let storedEvent = '';
  let issueId = '';

  beforeAll(async () => {
    fx = await createPostedInvoiceFixture('01900000-0000-7000-8000-000000509004', {
      tdb: hist.f.tdb,
    });
    await person(fx, 'recApprover', 'approver');
    await person(fx, 'recAccountant', 'accountant');
    await addRemittanceAccounts(fx, kms);
    await store(fx); // a PDF in force, so the versions list answers
    await person(fx, 'recStale', 'approver', 60 * 60_000);
    // The review's stored event approved the old recipients; the contact then changed and the
    // email failed with RECIPIENT_CHANGED (as the email handler records it).
    const { rows } = await fx.f.admin.query<{ id: string }>(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload)
       VALUES ($1, $2, 'documents.invoice_pdf.stored', 'sales_invoice', $3, $4::jsonb) RETURNING id`,
      [
        fx.f.tenantId,
        fx.f.companyId,
        fx.invoiceId,
        JSON.stringify({
          partyId: fx.partyId,
          purpose: 'invoice_email',
          reviewId: randomUUID(),
          recipientsSha256: 'a'.repeat(64),
        }),
      ],
    );
    storedEvent = rows[0]?.id ?? '';
    await fx.f.admin.query(
      `UPDATE app.party_contact SET email = $2
        WHERE id IN (SELECT contact_id FROM app.party_contact_role
                      WHERE party_id = $1 AND role = 'billing_to')`,
      [fx.partyId, NEW],
    );
    const issue = await fx.f.admin.query<{ id: string }>(
      `INSERT INTO app.sync_issue
         (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
          error_code, retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
       VALUES ($1, $2, $3, 'email.invoice_posted', 'email', 'open', 1, 'InvoiceRecipientChangedError',
               'RECIPIENT_CHANGED', false, 'check 0123456789abcdef: changed', gen_random_uuid(),
               clock_timestamp(), clock_timestamp())
       RETURNING id`,
      [fx.f.tenantId, fx.f.companyId, storedEvent],
    );
    issueId = issue.rows[0]?.id ?? '';
  }, 240_000);

  afterAll(async () => {
    await (fx as PostedInvoiceFixture | undefined)?.f.close();
  });

  const versions = async (who: string) =>
    (await (await call('GET', `/ar/invoices/${fx.invoiceId}/pdf/versions${fq()}`, who)).json()) as {
      email_recipients_changed: boolean;
    };

  it('SS-PLAT-571 the versions list (ar.read) says the email waits for its recipients, without naming them', async () => {
    const v = await versions('recAccountant');
    expect(v.email_recipients_changed).toBe(true);
    expect(JSON.stringify(v)).not.toContain('acme.example');
  });

  it('SS-PLAT-571 the Accountant (sync.issues.manage, no review permission) can neither see nor confirm; a stale sign-in is asked to step up', async () => {
    expect((await call('GET', path(), 'recAccountant')).status).toBe(403);
    const post = await call(
      'POST',
      path(),
      'recAccountant',
      { 'idempotency-key': randomUUID() },
      {
        email_recipients_digest: 'b'.repeat(64),
      },
    );
    expect(post.status).toBe(403);
    const stale = await call('GET', path(), 'recStale');
    expect(stale.status).toBe(401);
    expect(await stale.json()).toMatchObject({ error: 'step_up_required' });
    const stalePost = await call(
      'POST',
      path(),
      'recStale',
      { 'idempotency-key': randomUUID() },
      {
        email_recipients_digest: 'b'.repeat(64),
      },
    );
    expect(stalePost.status).toBe(401);
  });

  it('SS-PLAT-571 the Approver sees the held email and the new recipient in full; a stale or malformed digest is refused; the confirmation queues the email once, is audited without the address and replays', async () => {
    const view = (await (await call('GET', path(), 'recApprover')).json()) as {
      held: boolean;
      issue_id: string;
      to: string[];
      recipients_digest: string;
      reference: string;
    };
    expect(view).toMatchObject({ held: true, issue_id: issueId, to: [NEW], cc: [] });
    expect(view.reference).toBe(view.recipients_digest.slice(0, 16));
    const post = (digest: unknown, key = randomUUID()) =>
      call(
        'POST',
        path(),
        'recApprover',
        { 'idempotency-key': key },
        {
          email_recipients_digest: digest,
        },
      );
    expect((await post('nope')).status).toBe(400);
    const stale = await post('b'.repeat(64));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'review_recipient_changed' });
    const key = randomUUID();
    const ok = await post(view.recipients_digest, key);
    expect(ok.status).toBe(201);
    const queued = await fx.f.admin.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM app.outbox_event
        WHERE tenant_id = $1 AND aggregate_id = $2 AND payload ? 'confirmationKey'`,
      [fx.f.tenantId, fx.invoiceId],
    );
    expect(queued.rows).toHaveLength(1);
    expect(queued.rows[0]?.payload).toMatchObject({
      purpose: 'invoice_email',
      recipientsSha256: view.recipients_digest,
    });
    const audit = await fx.f.admin.query<{ after: Record<string, unknown> }>(
      `SELECT after FROM audit.audit_log WHERE entity_type = 'sales_invoice' AND entity_id = $1`,
      [fx.invoiceId],
    );
    expect(audit.rows.map((r) => r.after)).toContainEqual(
      expect.objectContaining({
        action: 'confirm_email_recipients',
        email_recipients_sha256: view.recipients_digest,
      }),
    );
    expect(JSON.stringify(audit.rows)).not.toContain('acme.example');
    const again = await post(view.recipients_digest, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ replayed: true });
    expect(
      (
        await fx.f.admin.query(
          `SELECT 1 FROM app.outbox_event WHERE tenant_id = $1 AND payload ? 'confirmationKey'`,
          [fx.f.tenantId],
        )
      ).rows,
    ).toHaveLength(1);
    expect(await (await call('GET', path(), 'recApprover')).json()).toEqual({ held: false });
    expect((await versions('recApprover')).email_recipients_changed).toBe(false);
    const later = await post(view.recipients_digest);
    expect(later.status).toBe(409);
    expect(await later.json()).toMatchObject({ error: 'recipients_not_held' });
  });
});

describe('SS-PLAT-571 the invoice page learns of an undelivered invoice email, whatever the reason [T-0508 security re-review 3 L-f, DL-1850]', () => {
  it('SS-PLAT-571 GET /ar/invoices/:id/email/undelivered (ar.read): null until the email fails, then the reason, the action and the Sync issue, never an address; another tenant learns nothing', async () => {
    const path = `/ar/invoices/${hist.invoiceId}/email/undelivered${q(hist)}`;
    const none = await call('GET', path, 'clerk');
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({ undelivered: null });
    // The invoice email failed at the mail server and its retries ran out (a Sync issue).
    const { rows } = await hist.f.admin.query<{ id: string }>(
      `INSERT INTO app.outbox_event (tenant_id, company_id, topic, aggregate_type, aggregate_id, payload)
       VALUES ($1, $2, 'documents.invoice_pdf.stored', 'sales_invoice', $3, $4::jsonb) RETURNING id`,
      [
        hist.f.tenantId,
        hist.f.companyId,
        hist.invoiceId,
        JSON.stringify({ partyId: hist.partyId }),
      ],
    );
    const eventId = rows[0]?.id ?? '';
    await hist.f.admin.query(
      `INSERT INTO app.outbox_delivery_failure
         (tenant_id, event_id, handler, attempt, error_name, retryable, error_message)
       VALUES ($1, $2, 'email.invoice_posted', 5, 'Error', true, 'mail server unreachable')`,
      [hist.f.tenantId, eventId],
    );
    const issue = await hist.f.admin.query<{ id: string }>(
      `INSERT INTO app.sync_issue
         (tenant_id, company_id, event_id, handler, connector, status, attempts, error_name,
          error_code, retryable, error_message, dead_letter_job_id, first_failed_at, last_failed_at)
       VALUES ($1, $2, $3, 'email.invoice_posted', 'email', 'open', 5, 'Error', NULL, true,
               'mail server unreachable', gen_random_uuid(), clock_timestamp(), clock_timestamp())
       RETURNING id`,
      [hist.f.tenantId, hist.f.companyId, eventId],
    );
    const r = await call('GET', path, 'clerk');
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body).toEqual({
      undelivered: {
        reason: 'send_failed',
        action: 'retry_issue',
        issue_id: issue.rows[0]?.id,
        issue_status: 'open',
      },
    });
    expect(JSON.stringify(body)).not.toMatch(/@/);
    const other = await call('GET', path, 'otherTenantApprover');
    expect(other.status).toBe(200);
    expect(await other.json()).toEqual({ undelivered: null });
    expect((await call('GET', `/ar/invoices/x/email/undelivered${q(hist)}`, 'clerk')).status).toBe(
      400,
    );
  });
});
