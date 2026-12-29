/**
 * T-0487 (RQ-0258, DL-1711..DL-1714, ADR-0143 amendment 4): earlier PDF versions and the review of a
 * legacy PDF on the invoice page. Same harness as invoice-pdf-outdated.spec.ts: the app is served by
 * Vite in-process and the API is faked with the shapes of `GET /ar/invoices/:id/pdf/versions`,
 * `GET|POST /ar/invoices/:id/pdf/review`; an earlier version's download is a Vite middleware that
 * answers like `GET /ar/invoices/:id/pdf/versions/:version` (marked file name and header).
 *
 * SS-PLAT-509 — the invoice page lists every stored version with date, reason, printed bank details
 *   and status; an Approver downloads version 1 marked as replaced; an AR clerk sees no download and
 *   is told who can.
 * SS-PLAT-511 — a legacy PDF that needs review: the page shows today's details and the bank account
 *   the new PDF would show, next to a marked download of the stored PDF; "They match" needs all three
 *   confirmations and a reason, asks for a fresh sign-in when the API says so, and is then recorded
 *   (the held email is sent once); "They do not match" prints nothing and offers a credit note.
 * Security review 1 (DL-1736..DL-1738):
 * SS-PLAT-526 — the details load only when the person asks (the view needs a fresh sign-in, asked on
 *   the page, never by leaving it on its own); the page says before the decision whether an email
 *   goes out, to whom (masked) and what is still owed; nothing owed: no email, and it says so; the
 *   lines show unit price, tax code and net, with net, GST and total.
 * SS-PLAT-527 — after the person's own mismatch, "They match" stays disabled and the page explains
 *   why and points to the credit note.
 * SS-PLAT-528 — while a decision is being carried out, no form is offered.
 * SS-PLAT-529 — "They match" needs all three ticks; a person without the permission gets no form and
 *   the details are not requested.
 * At 1440 and 390 with axe WCAG 2.2 AA; screenshots in .agent/evidence/T-0487/.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x487c1);
const ACME = id(0x487a1);
const HIST = id(0x48701);
const LEG = id(0x48702);
/** T-0508 security review 1 L-3: an invoice whose reviewed email waits for its recipients. */
const HELD = id(0x48703);
/** T-0508 security re-review 3 L-f: invoices whose email was not delivered for another reason. */
const UND = id(0x48704);
const NOPDF = id(0x48705);
const UND_ISSUE = id(0x508c1);
const OLD_PDF = Buffer.from(
  '%PDF-1.7\n% T-0487 version 1, replaced\n1 0 obj << >> endobj\n%%EOF\n',
);
const MARKED = 'INV-000487-version-1-REPLACED-do-not-send.pdf';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0487', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: 'fake-invoice-pdf-version',
        configureServer(s) {
          s.middlewares.use((req, res, next) => {
            const url = new URL(req.url ?? '/', 'http://x');
            if (url.pathname !== `/ar/invoices/${HIST}/pdf/versions/1`) {
              next();
              return;
            }
            res.writeHead(200, {
              'content-type': 'application/pdf',
              'content-length': String(OLD_PDF.length),
              'content-disposition': `attachment; filename="${MARKED}"`,
              'x-ledgerforce-version-status': 'replaced',
              'cache-control': 'no-store',
            });
            res.end(OLD_PDF);
          });
        },
      },
    ],
  });
  await server.listen();
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === 'string') throw new Error('web server has no port');
  origin = `http://127.0.0.1:${String(addr.port)}`;
});

test.afterAll(async () => {
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
});

const line = {
  line_no: 1,
  description: 'Professional services',
  quantity: '1.0000',
  unit_price: '400.0000',
  tax_code: 'GST',
  net: '400.0000',
  tax: '40.0000',
  gross: '440.0000',
};
const detail = (invoiceId: string, no: string) => ({
  id: invoiceId,
  invoice_no: no,
  status: 'posted',
  kind: 'standard',
  pricing: 'exclusive',
  party_id: ACME,
  party_name: 'Acme Pty Ltd',
  issue_date: '2026-11-01',
  due_date: '2026-11-15',
  entry_id: id(0x487e1),
  net_total: '400.0000',
  tax_total: '40.0000',
  gross_total: '440.0000',
  warnings: [],
  lines: [line],
});

const histVersions = {
  versions: [
    {
      version: 2,
      file_name: 'INV-000487.pdf',
      size_bytes: 48213,
      stored_at: '2026-12-20T03:15:00.000Z',
      reason: 'remittance_changed',
      state: 'current',
      printed: 'in_force',
    },
    {
      version: 1,
      file_name: 'INV-000487.pdf',
      size_bytes: 48190,
      stored_at: '2026-11-01T01:02:00.000Z',
      reason: null,
      state: 'replaced',
      printed: 'replaced',
    },
  ],
};
const legVersions = {
  versions: [
    {
      version: 1,
      file_name: 'INV-000312.pdf',
      size_bytes: 40211,
      stored_at: '2026-06-03T00:40:00.000Z',
      reason: null,
      state: 'needs_review',
      printed: 'not_recorded',
    },
  ],
};
/** Version 2 is in use; the reviewed email waits because its recipients changed (L-3). */
const heldVersions = {
  versions: [
    {
      version: 2,
      file_name: 'INV-000313.pdf',
      size_bytes: 41002,
      stored_at: '2026-12-23T05:10:00.000Z',
      reason: 'remittance_unknown',
      state: 'current',
      printed: 'in_force',
    },
  ],
  email_recipients_changed: true,
};
const RECIPIENTS_X = 'c3'.repeat(32);
const RECIPIENTS_Y = 'd4'.repeat(32);
const NEW_TO = ['new.accounts', 'acme.example'].join('@');
const NEW_CC = ['boss', 'acme.example'].join('@');
const THIRD_TO = ['third.accounts', 'acme.example'].join('@');
const heldView = {
  held: true,
  issue_id: id(0x508b1),
  issue_status: 'ignored',
  failed_at: '2026-12-23T05:12:00.000Z',
  to: [NEW_TO],
  cc: [NEW_CC],
  recipients_digest: RECIPIENTS_X,
  reference: RECIPIENTS_X.slice(0, 16),
};
const DIGEST = 'a1'.repeat(32);
/** T-0508 R-3: digests of the recipients shown (64 hex). */
const RECIPIENTS_A = 'a1'.repeat(32);
const RECIPIENTS_N = 'b2'.repeat(32);

const review = {
  version: 1,
  file_name: 'INV-000312.pdf',
  stored_at: '2026-06-03T00:40:00.000Z',
  digest: DIGEST,
  document: {
    seller: { legal_name: 'Harbour & Co Pty Ltd', abn: '51824753556' },
    buyer: { name: 'Acme Pty Ltd', abn: '33102417032' },
    invoice_no: 'INV-000312',
    issue_date: '2026-06-02',
    due_date: '2026-06-16',
    currency: 'AUD',
    pricing: 'exclusive',
    // Two at 200.00: the unit price differs from the line's net (security review L-4).
    lines: [{ ...line, quantity: '2.0000', unit_price: '200.0000' }],
    net: '400.0000',
    tax: '40.0000',
    gross: '440.0000',
  },
  remittance: { account_name: 'Harbour & Co Pty Ltd', bsb: '063-000', last3: '080' },
  email_held: true,
  email: {
    sends: true,
    reason: 'held',
    to: ['a•••@acme.example'],
    cc: ['b•••@acme.example'],
    recipients_digest: RECIPIENTS_A,
  },
  amounts: { total: '440.0000', owed: '440.0000' },
  pending: false,
  pending_issue_id: null,
  mismatch_by_you: false,
  reissue_allowed: true,
  latest_review: null,
  reviews: [],
};

interface Fake {
  errors: string[];
  posted: { body: unknown; key: string | undefined }[];
  /** What the review POST answers next. */
  answers: { status: number; body: unknown }[];
  /** What the review GET answers next (then `review`). */
  views: { status: number; body: unknown }[];
  /** How many times the review GET was called. */
  viewed: number;
  /** T-0508 security review 1 L-3: what the held-recipients GET answers next (then `heldView`). */
  heldViews: { status: number; body: unknown }[];
  /** The confirmations posted, and what the POST answers next. */
  confirms: { body: unknown; key: string | undefined }[];
  confirmAnswers: { status: number; body: unknown }[];
  /** What `GET /ar/invoices/:id/email/undelivered` answers per invoice (404 when absent). */
  undelivered: Map<string, unknown>;
}

async function fakeApi(page: Page, role: 'approver' | 'ar_clerk'): Promise<Fake> {
  const fake: Fake = {
    errors: [],
    posted: [],
    answers: [],
    views: [],
    viewed: 0,
    heldViews: [],
    confirms: [],
    confirmAnswers: [],
    undelivered: new Map<string, unknown>([
      [HELD, { reason: 'recipients_not_approved', action: 'confirm_recipients' }],
    ]),
  };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404|409)/.test(m.text()))
      fake.errors.push(m.text());
  });
  page.on('pageerror', (e) => fake.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES[role].permissions;
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|ar)(\/|$)/.test(url.pathname) &&
      !/\/pdf(\/versions\/\d+)?$/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x48711),
          display_name: 'Priya Natarajan',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: [role], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === `/ar/invoices/${HIST}`) return send(route, 200, detail(HIST, 'INV-000487'));
      if (path === `/ar/invoices/${LEG}`) return send(route, 200, detail(LEG, 'INV-000312'));
      if (path === `/ar/invoices/${HIST}/pdf/versions`) return send(route, 200, histVersions);
      if (path === `/ar/invoices/${LEG}/pdf/versions`) return send(route, 200, legVersions);
      if (path === `/ar/invoices/${HELD}`) return send(route, 200, detail(HELD, 'INV-000313'));
      if (path === `/ar/invoices/${HELD}/pdf/versions`) return send(route, 200, heldVersions);
      if (path === `/ar/invoices/${UND}`) return send(route, 200, detail(UND, 'INV-000314'));
      if (path === `/ar/invoices/${UND}/pdf/versions`) return send(route, 200, histVersions);
      if (path === `/ar/invoices/${NOPDF}`) return send(route, 200, detail(NOPDF, 'INV-000315'));
      const und = /^\/ar\/invoices\/([^/]+)\/email\/undelivered$/.exec(path);
      if (und) {
        const u = fake.undelivered.get(und[1] ?? '');
        if (u === undefined) return send(route, 404, { error: 'not_found' });
        return send(route, 200, {
          undelivered: { issue_id: null, issue_status: null, ...(u as object) },
        });
      }
      if (path === `/ar/invoices/${HELD}/pdf/review/recipients` && req.method() === 'GET') {
        const v = fake.heldViews.shift() ?? { status: 200, body: heldView };
        return send(route, v.status, v.body);
      }
      if (path === `/ar/invoices/${HELD}/pdf/review/recipients` && req.method() === 'POST') {
        fake.confirms.push({ body: req.postDataJSON(), key: req.headers()['idempotency-key'] });
        const a = fake.confirmAnswers.shift() ?? { status: 500, body: { error: 'unexpected' } };
        return send(route, a.status, a.body);
      }
      if (path === `/ar/invoices/${LEG}/pdf/review` && req.method() === 'GET') {
        fake.viewed += 1;
        const v = fake.views.shift() ?? { status: 200, body: review };
        return send(route, v.status, v.body);
      }
      if (path === `/ar/invoices/${LEG}/pdf/review` && req.method() === 'POST') {
        fake.posted.push({ body: req.postDataJSON(), key: req.headers()['idempotency-key'] });
        const a = fake.answers.shift() ?? { status: 500, body: { error: 'unexpected' } };
        return send(route, a.status, a.body);
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return fake;
}

async function open(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${path}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

/** Opens the comparison: the details load only on this click. */
async function startCheck(page: Page) {
  const check = page.getByRole('region', { name: 'Check this PDF' });
  await check.getByRole('button', { name: 'Compare with today’s details' }).click();
  return check;
}

async function axe(page: Page, width: number) {
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

const recorded = (outcome: 'reissue' | 'mismatch', requested: string | null) => ({
  status: 201,
  body: {
    review: {
      id: id(0x487f1),
      outcome,
      seller_matches: outcome === 'reissue',
      buyer_matches: outcome === 'reissue',
      lines_match: outcome === 'reissue',
      reason: 'x',
      reviewed_by: id(0x48711),
      reviewer_name: 'Pat Approver',
      reviewed_at: '2026-12-23T05:00:00.000Z',
      sync_issues_closed: 2,
    },
    requested,
    replayed: false,
  },
});

for (const width of [1440, 390]) {
  test(`SS-PLAT-509: the invoice page lists PDF versions; an Approver downloads version 1 marked as replaced @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    await open(page, `/sales/invoices/${HIST}`, width);
    const region = page.getByRole('region', { name: 'PDF versions' });
    const table = region.getByRole('table', { name: 'PDF versions' });
    await expect(table.getByRole('row')).toHaveCount(3);
    await expect(table).toContainText('Issued again: the bank account changed');
    // Security review I-5: the page does not claim the PDF was sent.
    await expect(table).toContainText('In use — the PDF given out now');
    await expect(table).not.toContainText('sent to the customer');
    await expect(table).toContainText('Replaced — do not send to the customer');
    await expect(table).toContainText('A bank account no longer in use');
    await expect(region).toContainText('never send them to the customer');
    await axe(page, width);
    expect(await page.evaluate(genericnessProbe)).toMatchObject({ shadows: [], purple: [] });
    await evidence('SS-PLAT-509', `invoice-pdf-versions-${String(width)}`);

    const download = page.waitForEvent('download');
    await region
      .getByRole('link', { name: /Download version 1 \(replaced, do not send\)/ })
      .click();
    const file = await download;
    expect(file.suggestedFilename()).toBe(MARKED);
    expect(readFileSync(await file.path()).equals(OLD_PDF)).toBe(true);
    await file.delete();
    expect(
      await region.getByRole('link', { name: /Download version 2/ }).count(),
      'the version in use is downloaded with "Download PDF" only',
    ).toBe(0);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-509: an AR clerk sees the versions but no download of an earlier one @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'ar_clerk');
    await open(page, `/sales/invoices/${HIST}`, width);
    const region = page.getByRole('region', { name: 'PDF versions' });
    await expect(region.getByRole('table', { name: 'PDF versions' }).getByRole('row')).toHaveCount(
      3,
    );
    await expect(region.getByRole('link', { name: /Download version/ })).toHaveCount(0);
    await expect(region).toContainText(
      'An Owner, Finance Admin, Approver or Auditor can download them',
    );
    await axe(page, width);
    await evidence('SS-PLAT-509', `invoice-pdf-versions-clerk-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-511: a legacy PDF is checked and issued again; a fresh sign-in is asked first @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    await expect(
      check.getByRole('definition').filter({ hasText: 'account ending 080' }),
    ).toHaveCount(1);
    await expect(check).toContainText('Harbour & Co Pty Ltd, ABN 51824753556');
    await expect(check.getByRole('link', { name: /Download the stored PDF/ })).toHaveAttribute(
      'href',
      new RegExp(`/ar/invoices/${LEG}/pdf/versions/1\\?company_id=${CO}$`),
    );
    const match = check.getByRole('button', { name: 'They match — issue it again' });
    await expect(match).toBeDisabled();
    await check.getByLabel('The seller’s name and ABN are the same').check();
    await check.getByLabel('The customer is the same').check();
    await expect(match).toBeDisabled();
    await check
      .getByLabel('What you checked and found')
      .fill('Compared the June PDF: same seller, ABN, customer, lines and total.');
    await expect(match, 'two ticks and a reason are not enough').toBeDisabled();
    await check.getByLabel('The dates, lines and amounts are the same').check();
    await expect(match).toBeEnabled();
    await axe(page, width);
    await evidence('SS-PLAT-511', `invoice-pdf-review-${String(width)}`);

    fake.answers.push({ status: 401, body: { error: 'step_up_required', max_age: 300 } });
    await match.click();
    await expect(page.getByRole('heading', { name: 'Confirm it’s you' })).toBeVisible();
    await axe(page, width);
    await evidence('SS-PLAT-511', `invoice-pdf-review-step-up-${String(width)}`);
    await page.getByRole('button', { name: 'Not now' }).click();

    fake.answers.push(recorded('reissue', 'invoice_email'));
    await match.click();
    await expect(check.getByRole('status')).toContainText(
      'will then send the held invoice email to the customer once',
    );
    expect(fake.posted).toHaveLength(2);
    expect(fake.posted[1]?.body).toEqual({
      outcome: 'reissue',
      digest: DIGEST,
      reason: 'Compared the June PDF: same seller, ABN, customer, lines and total.',
      seller_matches: true,
      buyer_matches: true,
      lines_match: true,
      email_sends: true,
      // T-0508 R-3: whom the page said the held email goes to.
      email_recipients_digest: RECIPIENTS_A,
    });
    expect(fake.posted[1]?.key).toBe(fake.posted[0]?.key);
    await axe(page, width);
    await evidence('SS-PLAT-511', `invoice-pdf-review-recorded-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-511: "They do not match" prints nothing and offers a credit note @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    await check.getByLabel('The seller’s name and ABN are the same').check();
    await check
      .getByLabel('What you checked and found')
      .fill('The June PDF names Acme Holdings; the customer was renamed since.');
    fake.answers.push(recorded('mismatch', null));
    await check.getByRole('button', { name: 'They do not match' }).click();
    const status = check.getByRole('status');
    await expect(status).toContainText('Nothing was printed or sent');
    await expect(status).toContainText('credit this invoice in full and raise a new invoice');
    expect(fake.posted[0]?.body).toMatchObject({
      outcome: 'mismatch',
      seller_matches: true,
      buyer_matches: false,
    });
    await axe(page, width);
    await evidence('SS-PLAT-511', `invoice-pdf-review-mismatch-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-526: the details load on request, a fresh sign-in is asked on the page, and the email, recipients, amounts and line details are shown @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = page.getByRole('region', { name: 'Check this PDF' });
    await expect(check.getByRole('button', { name: 'Compare with today’s details' })).toBeVisible();
    expect(fake.viewed, 'nothing is requested before the person asks').toBe(0);
    fake.views.push({ status: 401, body: { error: 'step_up_required', max_age: 300 } });
    await startCheck(page);
    await expect(page.getByRole('heading', { name: 'Confirm it’s you' })).toBeVisible();
    expect(page.url(), 'the page is not left on its own').toContain(`/sales/invoices/${LEG}`);
    await page.getByRole('button', { name: 'Not now' }).click();
    await startCheck(page);
    const email = check.getByRole('group', { name: 'What happens to the email' });
    await expect(email).toContainText('sends the held invoice email once to a•••@acme.example');
    await expect(email).toContainText('copy to b•••@acme.example');
    await expect(check.getByRole('term').filter({ hasText: 'Still owed' })).toHaveCount(1);
    const lines = check.getByRole('table', { name: 'Today’s lines' });
    for (const h of ['Unit price', 'Tax code', 'Net', 'GST', 'Total'])
      await expect(lines.getByRole('columnheader', { name: h, exact: true })).toHaveCount(1);
    await expect(lines).toContainText('GST');
    const first = lines.getByRole('row').nth(1);
    await expect(first).toContainText('200.00');
    await expect(first).toContainText('400.00');
    await expect(lines.getByRole('rowheader', { name: 'Totals' })).toHaveCount(1);
    expect(fake.viewed).toBe(2);
    await axe(page, width);
    await evidence('SS-PLAT-526', `invoice-pdf-review-email-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-526: nothing owed — the held email still goes out once, saying so @ ${String(width)} [T-0487 re-review 1]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    fake.views.push({
      status: 200,
      body: { ...review, amounts: { total: '440.0000', owed: '0.0000' } },
    });
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    const email = check.getByRole('group', { name: 'What happens to the email' });
    await expect(email).toContainText('sends the held invoice email once to a•••@acme.example');
    await expect(email).toContainText('if nothing is owed, it says so and gives no way to pay');
    await axe(page, width);
    await evidence('SS-PLAT-526', `invoice-pdf-review-paid-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-526: no Billing To contact — the page says so and promises no email @ ${String(width)} [T-0487 re-review 1 L-10]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    fake.views.push({
      status: 200,
      body: { ...review, email: { sends: false, reason: 'no_recipient', to: [], cc: [] } },
    });
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    const email = check.getByRole('group', { name: 'What happens to the email' });
    await expect(email).toContainText('The customer has no Billing To contact');
    await expect(email).not.toContainText('sends the held invoice email once to');
    await axe(page, width);
    await evidence('SS-PLAT-526', `invoice-pdf-review-no-recipient-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-526: what happens to the email changed — the decision is refused and the page reloads the details @ ${String(width)} [T-0487 re-review 1 L-6]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    await check.getByLabel('The seller’s name and ABN are the same').check();
    await check.getByLabel('The customer is the same').check();
    await check.getByLabel('The dates, lines and amounts are the same').check();
    await check
      .getByLabel('What you checked and found')
      .fill('Compared the June PDF: all the same.');
    const viewedBefore = fake.viewed;
    fake.answers.push({
      status: 409,
      body: { error: 'review_email_changed', message: 'reload the page and check again' },
    });
    await check.getByRole('button', { name: 'They match — issue it again' }).click();
    await expect(check.getByRole('alert')).toContainText(
      'What happens to the email changed since this page was loaded',
    );
    expect(fake.posted[0]?.body).toMatchObject({ email_sends: true });
    await expect.poll(() => fake.viewed).toBeGreaterThan(viewedBefore);
    await axe(page, width);
    await evidence('SS-PLAT-526', `invoice-pdf-review-email-changed-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-527: after your own mismatch "They match" stays disabled, with why and the credit note @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    fake.views.push({
      status: 200,
      body: {
        ...review,
        mismatch_by_you: true,
        reissue_allowed: false,
        latest_review: {
          id: id(0x487f2),
          outcome: 'mismatch',
          seller_matches: true,
          buyer_matches: false,
          lines_match: true,
          reason: 'The June PDF names Acme Holdings.',
          reviewed_by: id(0x48711),
          reviewer_name: 'Pat Approver',
          reviewed_at: '2026-12-22T05:00:00.000Z',
          sync_issues_closed: 0,
        },
        reviews: [
          {
            id: id(0x487f2),
            outcome: 'mismatch',
            seller_matches: true,
            buyer_matches: false,
            lines_match: true,
            reason: 'The June PDF names Acme Holdings.',
            reviewed_by: id(0x48711),
            reviewer_name: 'Pat Approver',
            reviewed_at: '2026-12-22T05:00:00.000Z',
            sync_issues_closed: 0,
          },
        ],
      },
    });
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    await check.getByLabel('The seller’s name and ABN are the same').check();
    await check.getByLabel('The customer is the same').check();
    await check.getByLabel('The dates, lines and amounts are the same').check();
    await check.getByLabel('What you checked and found').fill('Checked again, it matches now.');
    await expect(check.getByRole('button', { name: 'They match — issue it again' })).toBeDisabled();
    await expect(check).toContainText('You recorded that this PDF does not match');
    await expect(check).toContainText('another person');
    // The Approver does not issue credit notes, so the page says who does (an AR clerk sees a link).
    const why = check.getByRole('note');
    await expect(why).toContainText('credit it in full and raise a new invoice');
    await expect(why).toContainText('Someone who issues credit notes can do this');
    // Re-review 1 L-9: every earlier check, with who decided and why.
    const earlier = check.getByRole('region', { name: 'Earlier checks of this PDF' });
    await expect(earlier).toContainText('Pat Approver');
    await expect(earlier).toContainText('did not match');
    await expect(earlier).toContainText('The June PDF names Acme Holdings.');
    await axe(page, width);
    await evidence('SS-PLAT-527', `invoice-pdf-review-mismatch-by-you-${String(width)}`);
    expect(fake.posted).toEqual([]);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-528: while a decision is carried out no form is offered @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'approver');
    fake.views.push({ status: 200, body: { ...review, pending: true, reissue_allowed: false } });
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = await startCheck(page);
    await expect(check).toContainText('being issued again');
    await expect(check.getByRole('button', { name: /They (do not )?match/ })).toHaveCount(0);
    await axe(page, width);
    await evidence('SS-PLAT-528', `invoice-pdf-review-pending-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });

  test(`SS-PLAT-529: an AR clerk gets no form and the details are not requested @ ${String(width)} [T-0487]`, async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'ar_clerk');
    await open(page, `/sales/invoices/${LEG}`, width);
    const check = page.getByRole('region', { name: 'Check this PDF' });
    await expect(check).toContainText('An Owner, Finance Admin or Approver must compare it');
    await expect(check.getByRole('button')).toHaveCount(0);
    await expect(check.getByRole('checkbox')).toHaveCount(0);
    expect(fake.viewed).toBe(0);
    await axe(page, width);
    await evidence('SS-PLAT-529', `invoice-pdf-review-clerk-${String(width)}`);
    expect(fake.errors).toEqual([]);
  });
}

// T-0508 (security re-review 2 of T-0487, R-1 and R-3; DL-1801, DL-1802).
test.describe('T-0508', () => {
  test.use({ evidenceTaskId: 'T-0508' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-571: the recipient changed since the page was shown — the decision is refused, the page shows the new recipient, and the next decision carries it @ ${String(width)} [T-0508]`, async ({
      page,
      evidence,
    }) => {
      const fake = await fakeApi(page, 'approver');
      const changed = {
        ...review,
        email: { ...review.email, to: ['n•••@acme.example'], recipients_digest: RECIPIENTS_N },
      };
      // The first view shows a•••; after the refusal the page reloads and shows n•••.
      fake.views.push({ status: 200, body: review }, { status: 200, body: changed });
      await open(page, `/sales/invoices/${LEG}`, width);
      const check = await startCheck(page);
      await check.getByLabel('The seller’s name and ABN are the same').check();
      await check.getByLabel('The customer is the same').check();
      await check.getByLabel('The dates, lines and amounts are the same').check();
      await check
        .getByLabel('What you checked and found')
        .fill('Compared the June PDF: all the same.');
      fake.answers.push({
        status: 409,
        body: {
          error: 'review_recipient_changed',
          message: 'the held invoice email would now go to other recipients than the page showed',
        },
      });
      await check.getByRole('button', { name: 'They match — issue it again' }).click();
      await expect(check.getByRole('alert')).toContainText(
        'Who the invoice email goes to changed since this page was loaded. Check the new recipient, shown above, before you decide.',
      );
      expect(fake.posted[0]?.body).toMatchObject({
        email_sends: true,
        email_recipients_digest: RECIPIENTS_A,
      });
      await expect(check).toContainText('n•••@acme.example');
      await axe(page, width);
      await evidence('SS-PLAT-571', `invoice-pdf-review-recipient-changed-${String(width)}`);
      fake.answers.push(recorded('reissue', 'invoice_email'));
      await check.getByRole('button', { name: 'They match — issue it again' }).click();
      await expect(check.getByRole('status')).toContainText('Recorded');
      expect(fake.posted[1]?.body).toMatchObject({
        email_sends: true,
        email_recipients_digest: RECIPIENTS_N,
      });
      expect(fake.posted[1]?.key).not.toBe(fake.posted[0]?.key);
      expect(fake.errors).toEqual([]);
    });

    test(`SS-PLAT-571: a decision whose PDF request failed names the Sync issue to retry or ignore @ ${String(width)} [T-0508]`, async ({
      page,
      evidence,
    }) => {
      const issue = id(0x508a1);
      const fake = await fakeApi(page, 'approver');
      fake.views.push({
        status: 200,
        body: { ...review, pending: true, pending_issue_id: issue, reissue_allowed: false },
      });
      await open(page, `/sales/invoices/${LEG}`, width);
      const check = await startCheck(page);
      await expect(check).toContainText('preparing the PDF again failed');
      await expect(check.getByRole('link', { name: 'Open the Sync issue' })).toHaveAttribute(
        'href',
        `/settings/sync-issues/${issue}`,
      );
      await expect(check).toContainText('retry it there');
      await expect(check).toContainText('ignore it');
      await expect(check.getByRole('button', { name: /They (do not )?match/ })).toHaveCount(0);
      await axe(page, width);
      await evidence('SS-PLAT-571', `invoice-pdf-review-pending-issue-${String(width)}`);
      expect(fake.errors).toEqual([]);
    });
  }
});

// T-0508 security review 1 L-3, L-4 (DL-1835): an email held because its recipients changed after
// the review is shown on the invoice page, also when its Sync issue was ignored, and a person with
// the review permission confirms the recipients there after a fresh sign-in.
test.describe('T-0508 security review 1', () => {
  test.use({ evidenceTaskId: 'T-0508' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-571: the held email's new recipients are shown in full to the Approver and confirmed on the invoice page; a change in between shows the newer ones @ ${String(width)} [T-0508 security review 1 L-3]`, async ({
      page,
      evidence,
    }) => {
      const fake = await fakeApi(page, 'approver');
      await open(page, `/sales/invoices/${HELD}`, width);
      const held = page.getByRole('region', { name: 'Held invoice email' });
      await expect(held).toContainText(
        // Security review 2 (DL-1843): it also waits when nobody approved its recipients yet.
        'The invoice email was not sent: since the PDF was checked, a person must confirm whom it goes to, because the customer’s Billing contacts changed or nobody has approved them yet.',
      );
      await held.getByRole('button', { name: 'Check whom it goes to' }).click();
      await expect(held).toContainText(NEW_TO);
      await expect(held).toContainText(`with a copy to ${NEW_CC}`);
      await expect(held).toContainText(`check ${RECIPIENTS_X.slice(0, 16)}`);
      await expect(held).toContainText('Its Sync issue was ignored');
      await axe(page, width);
      await evidence('SS-PLAT-571', `invoice-held-email-recipients-${String(width)}`);
      fake.confirmAnswers.push({
        status: 409,
        body: { error: 'review_recipient_changed', message: 'changed' },
      });
      fake.heldViews.push({
        status: 200,
        body: { ...heldView, to: [THIRD_TO], cc: [], recipients_digest: RECIPIENTS_Y },
      });
      await held.getByRole('button', { name: 'Send it to these recipients' }).click();
      await expect(held.getByRole('alert')).toContainText(
        'Who the invoice email goes to changed since this page was loaded. Check the new recipients, shown above, before you send.',
      );
      await expect(held).toContainText(THIRD_TO);
      expect(fake.confirms[0]?.body).toEqual({ email_recipients_digest: RECIPIENTS_X });
      fake.confirmAnswers.push({ status: 201, body: { confirmed: true, replayed: false } });
      await held.getByRole('button', { name: 'Send it to these recipients' }).click();
      await expect(held.getByRole('status')).toContainText(
        `The invoice email is being sent to ${THIRD_TO}.`,
      );
      expect(fake.confirms[1]?.body).toEqual({ email_recipients_digest: RECIPIENTS_Y });
      expect(fake.confirms[1]?.key).toBeTruthy();
      expect(fake.confirms[1]?.key).not.toBe(fake.confirms[0]?.key);
      await evidence('SS-PLAT-571', `invoice-held-email-confirmed-${String(width)}`);
      expect(fake.errors).toEqual([]);
    });
  }

  test('SS-PLAT-571: without the review permission the page says who can confirm and offers nothing to press [T-0508 security review 1 L-4]', async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'ar_clerk');
    await open(page, `/sales/invoices/${HELD}`, 1440);
    const held = page.getByRole('region', { name: 'Held invoice email' });
    await expect(held).toContainText('An Owner, Finance Admin or Approver');
    await expect(held.getByRole('button')).toHaveCount(0);
    await axe(page, 1440);
    await evidence('SS-PLAT-571', 'invoice-held-email-no-permission-1440');
    expect(fake.errors).toEqual([]);
  });
});

/** T-0508 security re-review 3 L-f (DL-1850): one rule for every undelivered invoice email. */
const undeliveredRegion = (page: Page) =>
  page.getByRole('region', { name: 'Invoice email not sent' });

test.describe('T-0508 security re-review 3', () => {
  test.use({ evidenceTaskId: 'T-0508' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-571: an invoice email the mail server refused, its Sync issue ignored, is shown with the reason and the retry @ ${String(width)} [T-0508 security re-review 3 L-f]`, async ({
      page,
      evidence,
    }) => {
      const fake = await fakeApi(page, 'ar_clerk');
      fake.undelivered.set(UND, {
        reason: 'send_failed',
        action: 'retry_issue',
        issue_id: UND_ISSUE,
        issue_status: 'ignored',
      });
      await open(page, `/sales/invoices/${UND}`, width);
      const region = undeliveredRegion(page);
      await expect(region).toContainText(
        'The invoice email could not be sent: the mail server did not accept it.',
      );
      await expect(region).toContainText('Its Sync issue was ignored; retrying it still sends it.');
      const link = region.getByRole('link', { name: 'Open the Sync issue' });
      await expect(link).toHaveAttribute('href', `/settings/sync-issues/${UND_ISSUE}`);
      await axe(page, width);
      await evidence('SS-PLAT-571', `invoice-email-undelivered-send-failed-${String(width)}`);
      expect(fake.errors).toEqual([]);
    });
  }

  test('SS-PLAT-571: no PDF stored yet and preparing it failed: the page still shows the undelivered email and the retry [T-0508 security re-review 3 L-f]', async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'ar_clerk');
    fake.undelivered.set(NOPDF, {
      reason: 'pdf_failed',
      action: 'retry_issue',
      issue_id: UND_ISSUE,
      issue_status: 'open',
    });
    await open(page, `/sales/invoices/${NOPDF}`, 1440);
    await expect(page.getByText('No PDF of this invoice has been stored yet.')).toBeVisible();
    const region = undeliveredRegion(page);
    await expect(region).toContainText(
      'The invoice email was not sent: preparing its PDF failed. Retry the Sync issue to prepare the PDF again; the email then goes out.',
    );
    await expect(region.getByRole('link', { name: 'Open the Sync issue' })).toBeVisible();
    await axe(page, 1440);
    await evidence('SS-PLAT-571', 'invoice-email-undelivered-pdf-failed-1440');
    expect(fake.errors).toEqual([]);
  });

  test('SS-PLAT-571: each reason in plain words with its one action: no contact, the new PDF not ready, still trying [T-0508 security re-review 3 L-f, M-3]', async ({
    page,
    evidence,
  }) => {
    const fake = await fakeApi(page, 'ar_clerk');
    fake.undelivered.set(UND, {
      reason: 'no_contact',
      action: 'add_contact',
      issue_id: UND_ISSUE,
      issue_status: 'open',
    });
    await open(page, `/sales/invoices/${UND}`, 1440);
    const region = undeliveredRegion(page);
    await expect(region).toContainText(
      'The invoice email was not sent: the customer has no Billing To contact. Add one on the customer’s page, then retry the Sync issue.',
    );
    await evidence('SS-PLAT-571', 'invoice-email-undelivered-no-contact-1440');

    fake.undelivered.set(UND, {
      reason: 'new_pdf_not_ready',
      action: 'retry_issue',
      issue_id: UND_ISSUE,
      issue_status: 'open',
    });
    await page.reload();
    await expect(region).toContainText(
      'The invoice email was not sent because the new PDF was not ready in time. Once the new PDF shows above, retry the Sync issue to send it.',
    );
    await evidence('SS-PLAT-571', 'invoice-email-undelivered-new-pdf-retry-1440');

    fake.undelivered.set(UND, { reason: 'new_pdf_not_ready', action: 'none' });
    await page.reload();
    await expect(region).toContainText(
      'The invoice email waits for the new PDF, which is being prepared. It is sent by itself when the PDF is ready.',
    );
    await expect(region.getByRole('link')).toHaveCount(0);
    await axe(page, 1440);
    await evidence('SS-PLAT-571', 'invoice-email-undelivered-new-pdf-waiting-1440');

    // Security re-review 4 L-l: the payment-link job failed; never "trying again by itself".
    fake.undelivered.set(UND, {
      reason: 'payment_link_failed',
      action: 'retry_issue',
      issue_id: UND_ISSUE,
      issue_status: 'open',
    });
    await page.reload();
    await expect(region).toContainText(
      'The invoice email was not sent: preparing its online payment link failed. Retry the Sync issue to prepare the link again; the email then goes out.',
    );
    await expect(region).not.toContainText('by itself');
    await expect(region.getByRole('link', { name: 'Open the Sync issue' })).toHaveAttribute(
      'href',
      `/settings/sync-issues/${UND_ISSUE}`,
    );
    await axe(page, 1440);
    await evidence('SS-PLAT-571', 'invoice-email-undelivered-payment-link-1440');

    // Waiting for a confirmation: the held-email panel says so; no second panel.
    await open(page, `/sales/invoices/${HELD}`, 1440);
    await expect(page.getByRole('region', { name: 'Held invoice email' })).toBeVisible();
    await expect(undeliveredRegion(page)).toHaveCount(0);
    expect(fake.errors).toEqual([]);
  });
});
