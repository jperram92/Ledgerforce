/**
 * T-0470 security review L-4 (DL-1697, ADR-0143 amendment 3): what a person sees when the stored PDF
 * prints a remittance account that is no longer in force. Same harness as invoice-pdf.spec.ts: the
 * app is served by Vite in-process and the API is faked; the PDF route is a Vite middleware that
 * answers like `GET /ar/invoices/:id/pdf` (409 JSON for the app's fetch, then the PDF), and the page
 * a browser navigation gets (the Salesforce link) is the API's own `pdfUnavailablePage`.
 *
 * SS-PLAT-498 — the invoice page's "Download PDF" shows the API's message and a "Try again" button
 *   on 409 instead of saving an error as a file, and the retry downloads the corrected PDF; a stalled
 *   reissue (no renderer, or rendering keeps failing) and a PDF that needs review say what to do;
 *   the Salesforce link's page is readable HTML with a way to try again.
 * At 1440 and 390 with axe WCAG 2.2 AA; screenshots in .agent/evidence/T-0470/.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import {
  pdfUnavailableBody,
  pdfUnavailablePage,
  type PdfUnavailableKind,
} from '../../../apps/api/src/ar/pdf-unavailable.ts';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x470c1);
const ACME = id(0x470a1);
const POSTED = id(0x47002);
const PDF = Buffer.from('%PDF-1.7\n% T-0470 reissued\n1 0 obj << >> endobj\n%%EOF\n');

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';
/** What the fake PDF route answers next: a 409 of this kind, or the PDF. */
const script: (PdfUnavailableKind | 'pdf')[] = [];

test.use({ evidenceTaskId: 'T-0470', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: 'fake-invoice-pdf-outdated',
        configureServer(s) {
          s.middlewares.use((req, res, next) => {
            const url = new URL(req.url ?? '/', 'http://x');
            const page = /^\/sf-page\/(preparing|stalled|needs_review)$/.exec(url.pathname);
            if (page) {
              // The page the API returns to a browser navigation (the Salesforce link).
              const kind = page[1] as PdfUnavailableKind;
              res.writeHead(409, {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'no-store',
              });
              res.end(pdfUnavailablePage(kind, `/ar/invoices/${POSTED}/pdf?company_id=${CO}`));
              return;
            }
            if (url.pathname !== `/ar/invoices/${POSTED}/pdf`) {
              next();
              return;
            }
            const next1 = script.shift() ?? 'pdf';
            if (next1 === 'pdf') {
              res.writeHead(200, {
                'content-type': 'application/pdf',
                'content-length': String(PDF.length),
                'content-disposition': 'attachment; filename="INV-000470.pdf"',
                'cache-control': 'no-store',
              });
              res.end(PDF);
              return;
            }
            res.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify(pdfUnavailableBody(next1)));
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

const detail = {
  id: POSTED,
  invoice_no: 'INV-000470',
  status: 'posted',
  kind: 'standard',
  pricing: 'exclusive',
  party_id: ACME,
  party_name: 'Acme Pty Ltd',
  issue_date: '2026-11-01',
  due_date: '2026-11-15',
  entry_id: id(0x470e1),
  net_total: '400.0000',
  tax_total: '40.0000',
  gross_total: '440.0000',
  warnings: [],
  lines: [
    {
      line_no: 1,
      description: 'Professional services',
      quantity: '1.0000',
      unit_price: '400.0000',
      tax_code: 'GST',
      net: '400.0000',
      tax: '40.0000',
      gross: '440.0000',
    },
  ],
};

async function fakeApi(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404|409)/.test(m.text()))
      errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES.ar_clerk.permissions;
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|ar)(\/|$)/.test(url.pathname) &&
      !url.pathname.endsWith('/pdf'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x47011),
          display_name: 'Lena Ortiz',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['ar_clerk'], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === `/ar/invoices/${POSTED}`) return send(route, 200, detail);
      return send(route, 404, { error: 'not_found' });
    },
  );
  return errors;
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

for (const width of [1440, 390]) {
  test(`SS-PLAT-498: an outdated PDF shows the reason and a retry on the invoice page @ ${String(width)} [T-0470]`, async ({
    page,
    evidence,
  }) => {
    const errors = await fakeApi(page);
    await open(page, `/sales/invoices/${POSTED}`, width);
    const docs = page.getByRole('region', { name: 'Documents' });
    script.splice(0, script.length, 'preparing', 'pdf');
    await docs.getByRole('link', { name: 'Download PDF' }).click();
    const alert = docs.getByRole('alert');
    await expect(alert).toContainText(pdfUnavailableBody('preparing').message);
    await expect(docs.getByRole('button', { name: 'Try again' })).toBeVisible();
    await axe(page, width);
    expect(await page.evaluate(genericnessProbe)).toMatchObject({ shadows: [], purple: [] });
    await evidence('SS-PLAT-498', `invoice-pdf-outdated-${String(width)}`);

    const download = page.waitForEvent('download');
    await docs.getByRole('button', { name: 'Try again' }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('INV-000470.pdf');
    expect(readFileSync(await file.path()).equals(PDF)).toBe(true);
    await file.delete();
    await expect(docs.getByRole('alert')).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  for (const kind of ['stalled', 'needs_review'] as const) {
    test(`SS-PLAT-498: a ${kind} PDF says what to do on the invoice page @ ${String(width)} [T-0470]`, async ({
      page,
      evidence,
    }) => {
      const errors = await fakeApi(page);
      await open(page, `/sales/invoices/${POSTED}`, width);
      const docs = page.getByRole('region', { name: 'Documents' });
      script.splice(0, script.length, kind);
      await docs.getByRole('link', { name: 'Download PDF' }).click();
      await expect(docs.getByRole('alert')).toContainText(pdfUnavailableBody(kind).message);
      await axe(page, width);
      await evidence('SS-PLAT-498', `invoice-pdf-${kind}-${String(width)}`);
      expect(errors).toEqual([]);
    });
  }

  for (const kind of ['preparing', 'stalled', 'needs_review'] as const) {
    test(`SS-PLAT-498: the Salesforce link shows a readable ${kind} page @ ${String(width)} [T-0470]`, async ({
      page,
      evidence,
    }) => {
      await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
      const res = await page.goto(`${origin}/sf-page/${kind}`);
      expect(res?.status()).toBe(409);
      await expect(page.locator('h1')).toHaveCount(1);
      expect((await page.title()).trim()).not.toBe('');
      await expect(page.locator('body')).toContainText(pdfUnavailableBody(kind).message);
      if (kind !== 'needs_review') {
        await expect(page.getByRole('link', { name: 'Try again' })).toHaveAttribute(
          'href',
          `/ar/invoices/${POSTED}/pdf?company_id=${CO}`,
        );
      }
      await axe(page, width);
      await evidence('SS-PLAT-498', `salesforce-pdf-${kind}-${String(width)}`);
    });
  }
}
