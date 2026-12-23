/**
 * Invoice PDF download and the sign-in landing page (T-0441, UC-01/UC-02, DL-1607, DL-1608,
 * DL-1610). Same harness as invoices.spec.ts: the app is served by Vite in-process, the API is
 * faked per test with `page.route` using the response shapes of GET /companies,
 * GET /ar/invoices/:id and GET /ar/invoices/:id/pdf (apps/api, T-0131, T-0391).
 *
 * SS-PLAT-431 — a posted invoice's page offers "Download PDF"; clicking it downloads the stored
 *   PDF through a same-origin request (Chromium sends `Sec-Fetch-Site: same-origin`, which the
 *   Fetch Metadata policy of DL-1587 allows; checked against that policy here); a draft offers
 *   none.
 * SS-PLAT-429 (web part) — the sign-in page reached from a signed-out PDF link says the person
 *   comes back to the page they opened; after sign-in the invoice page opens the company named in
 *   its URL (`company_id`), not just the first company.
 * At 1440 and 390 with axe WCAG 2.2 AA; screenshots in .agent/evidence/T-0441/.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { isSameOriginOrUserNavigation } from '../../../apps/api/src/security/fetch-metadata.ts';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x441c1);
const CO2 = id(0x441c2);
const ACME = id(0x441a1);
const POSTED = id(0x44102);
const DRAFT = id(0x44101);
const PDF = Buffer.from('%PDF-1.7\n% T-0441\n1 0 obj << >> endobj\n%%EOF\n');

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
/** Each PDF request as Chromium sent it to the server. */
const pdfRequests: { company: string; headers: Record<string, string> }[] = [];
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0441', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    // The PDF is served by this server, not `page.route`: Chromium fetches an `<a download>`
    // in the browser process, which page routes do not see. It stands in for the API route.
    plugins: [
      {
        name: 'fake-invoice-pdf',
        configureServer(s) {
          s.middlewares.use((req, res, next) => {
            const url = new URL(req.url ?? '/', 'http://x');
            if (url.pathname !== `/ar/invoices/${POSTED}/pdf`) {
              next();
              return;
            }
            const h: Record<string, string> = {};
            for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') h[k] = v;
            pdfRequests.push({ company: url.searchParams.get('company_id') ?? '', headers: h });
            res.writeHead(200, {
              'content-type': 'application/pdf',
              'content-length': String(PDF.length),
              'content-disposition': 'attachment; filename="INV-000122.pdf"',
              'cache-control': 'no-store',
            });
            res.end(PDF);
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
const detail = (invoiceId: string, status: 'draft' | 'posted') => ({
  id: invoiceId,
  invoice_no: status === 'posted' ? 'INV-000122' : null,
  status,
  kind: 'standard',
  pricing: 'exclusive',
  party_id: ACME,
  party_name: 'Acme Pty Ltd',
  issue_date: '2026-11-01',
  due_date: '2026-11-15',
  entry_id: status === 'posted' ? id(0x441e1) : null,
  net_total: status === 'posted' ? '400.0000' : null,
  tax_total: status === 'posted' ? '40.0000' : null,
  gross_total: status === 'posted' ? '440.0000' : null,
  warnings: [],
  lines: [status === 'posted' ? line : { ...line, net: null, tax: null, gross: null }],
});

interface Fake {
  errors: string[];
  /** company_id of every /ar request. */
  companies: string[];
}

async function fakeApi(page: Page, opts: { companies?: string[] } = {}): Promise<Fake> {
  const f: Fake = { errors: [], companies: [] };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404)/.test(m.text())) f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES.ar_clerk.permissions;
  // Not the PDF route: since T-0470 (DL-1697) the page fetches the PDF, and the Vite middleware
  // above stands in for the API route for both the fetch and a plain navigation.
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|ar)(\/|$)/.test(url.pathname) &&
      !url.pathname.endsWith('/pdf'),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x44111),
          display_name: 'Lena Ortiz',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['ar_clerk'], permissions: perms });
      if (path === '/companies')
        return send(
          route,
          200,
          (opts.companies ?? [CO]).map((c, i) => ({
            id: c,
            name: i === 0 ? 'Harbour & Co Pty Ltd' : 'Harbour Services Pty Ltd',
            base_currency: 'AUD',
          })),
        );
      f.companies.push(url.searchParams.get('company_id') ?? '');
      if (path === `/ar/invoices/${POSTED}`) return send(route, 200, detail(POSTED, 'posted'));
      if (path === `/ar/invoices/${DRAFT}`) return send(route, 200, detail(DRAFT, 'draft'));
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function open(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${path}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

async function assertPage(page: Page, width: number) {
  expect((await page.title()).trim()).not.toBe('');
  await expect(page.locator('main')).toHaveCount(1);
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
  expect(await page.evaluate(genericnessProbe)).toEqual({
    shadows: [],
    bigRadius: [],
    caps: [],
    purple: [],
    dots: 0,
    arrows: 0,
  });
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(1);
}

for (const width of [1440, 390]) {
  test(`SS-PLAT-431: a posted invoice downloads its PDF from the invoice page @ ${String(width)} [T-0441]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page);
    await open(page, `/sales/invoices/${POSTED}`, width);
    await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000122' })).toBeVisible();
    const docs = page.getByRole('region', { name: 'Documents' });
    const link = docs.getByRole('link', { name: 'Download PDF' });
    await expect(link).toHaveAttribute('href', `/ar/invoices/${POSTED}/pdf?company_id=${CO}`);
    await expect(link).toHaveAttribute('download', '');
    await assertPage(page, width);
    await evidence('SS-PLAT-431', `invoice-download-pdf-${String(width)}`);

    // Keyboard path: focus the link and press Enter.
    pdfRequests.length = 0;
    const download = page.waitForEvent('download');
    await link.focus();
    await page.keyboard.press('Enter');
    const file = await download;
    expect(file.suggestedFilename()).toBe('INV-000122.pdf');
    const path = await file.path();
    const { readFileSync } = await import('node:fs');
    expect(readFileSync(path).equals(PDF)).toBe(true);
    await file.delete();
    expect(pdfRequests).toHaveLength(1);
    expect(pdfRequests[0]?.company).toBe(CO);
    // The page fetches the PDF (T-0470, DL-1697): Sec-Fetch-Site same-origin, Mode cors, Dest
    // empty; the API's Fetch Metadata policy (DL-1587) allows it as same-origin.
    const sent = pdfRequests[0]?.headers ?? {};
    expect(sent['sec-fetch-site']).toBe('same-origin');
    expect(isSameOriginOrUserNavigation(sent)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-429: the sign-in page from a signed-out PDF link says the person comes back @ ${String(width)} [T-0441]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page);
    const back = `/sales/invoices/${POSTED}?company_id=${CO}`;
    await open(page, `/sign-in?return_to=${encodeURIComponent(back)}`, width);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Sign in to LedgerForce' }),
    ).toBeVisible();
    await expect(page.getByRole('status')).toHaveText(
      'Sign in to continue. You will come back to the page you opened.',
    );
    await assertPage(page, width);
    await evidence('SS-PLAT-429', `sign-in-return-${String(width)}`);
    // The form sends the browser to the tenant login with the return path (the API redirects on).
    let login = '';
    await page.route(
      (url) => url.origin === origin && url.pathname.startsWith('/t/'),
      async (route) => {
        login = route.request().url();
        await route.fulfill({ status: 200, contentType: 'text/plain', body: 'IdP' });
      },
    );
    await page.getByLabel("Your organisation's sign-in name").fill('harbour-co');
    await page.getByRole('button', { name: 'Continue to sign in' }).click();
    await expect.poll(() => login).not.toBe('');
    expect(new URL(login).pathname).toBe('/t/harbour-co/auth/login');
    expect(new URL(login).searchParams.get('return_to')).toBe(back);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-429: after sign-in the invoice page opens the company named in its URL [T-0441]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, { companies: [CO, CO2] });
  await open(page, `/sales/invoices/${POSTED}?company_id=${CO2}`, 1440);
  await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000122' })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Documents' }).getByRole('link', { name: 'Download PDF' }),
  ).toHaveAttribute('href', `/ar/invoices/${POSTED}/pdf?company_id=${CO2}`);
  expect(new Set(f.companies)).toEqual(new Set([CO2]));
  await evidence('SS-PLAT-429', 'landing-invoice-company-1440');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-429: a company_id that is not one of the user companies falls back to the first [T-0441]', async ({
  page,
}) => {
  const f = await fakeApi(page, { companies: [CO, CO2] });
  await open(page, `/sales/invoices/${POSTED}?company_id=${id(0x999)}`, 1440);
  await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000122' })).toBeVisible();
  expect(new Set(f.companies)).toEqual(new Set([CO]));
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-431: a draft offers no PDF download [T-0441]', async ({ page }) => {
  const f = await fakeApi(page);
  await open(page, `/sales/invoices/${DRAFT}`, 1440);
  await expect(page.getByRole('heading', { level: 1, name: 'Draft invoice' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Download PDF' })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Documents' })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});
