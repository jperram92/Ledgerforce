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
const DIGEST = 'a1'.repeat(32);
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
    lines: [line],
    net: '400.0000',
    tax: '40.0000',
    gross: '440.0000',
  },
  remittance: { account_name: 'Harbour & Co Pty Ltd', bsb: '063-000', last3: '080' },
  email_held: true,
  latest_review: null,
};

interface Fake {
  errors: string[];
  posted: { body: unknown; key: string | undefined }[];
  /** What the review POST answers next. */
  answers: { status: number; body: unknown }[];
}

async function fakeApi(page: Page, role: 'approver' | 'ar_clerk'): Promise<Fake> {
  const fake: Fake = { errors: [], posted: [], answers: [] };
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
      if (path === `/ar/invoices/${LEG}/pdf/review` && req.method() === 'GET')
        return send(route, 200, review);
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
    await expect(table).toContainText('In use — sent to the customer');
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
    const check = page.getByRole('region', { name: 'Check this PDF' });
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
    await check.getByLabel('The dates, lines and amounts are the same').check();
    await expect(match).toBeDisabled();
    await check
      .getByLabel('What you checked and found')
      .fill('Compared the June PDF: same seller, ABN, customer, lines and total.');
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
    const check = page.getByRole('region', { name: 'Check this PDF' });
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
}
