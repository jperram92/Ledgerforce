/**
 * SS-PLAT-455 (T-0462, DL-1645; T-0441 security review I-3): the invoice page and the rest of the
 * app agree on the company. When the page URL's `company_id` hint names another of the user's
 * companies than the one every other page uses (the first), the page says which company the
 * invoice is in and which one the other pages show, before any action (Approve, Download PDF)
 * that runs in the hinted company. Without a hint, or with the default company's id, or an id
 * that is not the user's, nothing is added and the first company is used, as before.
 * Same harness as invoice-pdf.spec.ts (Vite in-process, the API faked with `page.route`).
 * At 1440 and 390 with axe WCAG 2.2 AA; screenshots in .agent/evidence/T-0462/.
 */
import { mkdtempSync, rmSync } from 'node:fs';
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
const CO = id(0x441c1);
const CO2 = id(0x441c2);
const ACME = id(0x441a1);
const POSTED = id(0x44102);
const DRAFT = id(0x44101);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0462', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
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
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|ar)(\/|$)/.test(url.pathname),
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

const NOTE =
  'This invoice is in Harbour Services Pty Ltd, opened from its link. Other pages show Harbour & Co Pty Ltd.';

for (const width of [1440, 390]) {
  test(`SS-PLAT-455: the invoice page names the hinted company when other pages show another @ ${String(width)} [T-0462]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, { companies: [CO, CO2] });
    await open(page, `/sales/invoices/${POSTED}?company_id=${CO2}`, width);
    await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000122' })).toBeVisible();
    const note = page.getByRole('note', { name: 'Company' });
    await expect(note).toHaveText(NOTE);
    // The note comes before the regions whose actions run in that company.
    const order = await page.evaluate(() => {
      const n = document.querySelector('[role="note"]');
      const lines = document.querySelector('section[aria-labelledby], [role="region"]');
      return n && lines ? n.compareDocumentPosition(lines) & Node.DOCUMENT_POSITION_FOLLOWING : 0;
    });
    expect(order).not.toBe(0);
    await expect(
      page.getByRole('region', { name: 'Documents' }).getByRole('link', { name: 'Download PDF' }),
    ).toHaveAttribute('href', `/ar/invoices/${POSTED}/pdf?company_id=${CO2}`);
    expect(new Set(f.companies)).toEqual(new Set([CO2]));
    await assertPage(page, width);
    await evidence('SS-PLAT-455', `invoice-company-hint-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-455: no note without a hint, with the default company, or with a foreign company [T-0462]', async ({
  page,
}) => {
  const f = await fakeApi(page, { companies: [CO, CO2] });
  for (const path of [
    `/sales/invoices/${POSTED}`,
    `/sales/invoices/${POSTED}?company_id=${CO}`,
    `/sales/invoices/${POSTED}?company_id=${id(0x999)}`,
  ]) {
    f.companies.length = 0;
    await open(page, path, 1440);
    await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000122' })).toBeVisible();
    await expect(page.getByRole('note', { name: 'Company' }), path).toHaveCount(0);
    expect(new Set(f.companies), path).toEqual(new Set([CO]));
  }
  expect(f.errors).toEqual([]);
});
