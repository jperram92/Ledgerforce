/**
 * The unconfirmed statement time zone where people match and reconcile (T-0500 bank review F4,
 * SS-PLAT-558, ADR-0148). A Bankwest account added before T-0500 keeps Sydney, not confirmed, while
 * Perth is suggested for its bank: the match screen and the reconciliation report each say so once.
 * When the zone is confirmed, or the stored zone is the suggestion, neither says anything. Vite
 * serves the app; the API is faked with `page.route` using the routes' response shapes
 * (apps/api/src/bank/bank-rec.controller.ts).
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
const CO = id(0x500d1);
const BANK = id(0x500d2);
const NOV = id(0x500d3);
const LINE = id(0x500d4);
const GL_BANK = id(0x500d5);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0500', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

const PERTH_WHY =
  'Bankwest states its statement cut-off in Perth time, so Perth is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.';

const NOTICE =
  'The statement time zone of Bankwest Operating is not confirmed: it uses Sydney time (New South Wales), but Perth time (Western Australia) is suggested for its bank. Until someone confirms it on Settings > Bank accounts, a failed Stripe payout matched on this account may be compared on the wrong date.';

async function fakeApi(page: Page, zone: { stored: string; confirmed: boolean }) {
  const f = { errors: [] as string[] };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|bank-rec)(\/|$)/.test(url.pathname),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      const perms: readonly string[] = ROLE_TEMPLATES.accountant.permissions;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x500d9),
          display_name: 'Ada Count',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['accountant'], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === '/bank-rec/accounts')
        return send(route, 200, {
          accounts: [
            {
              id: BANK,
              name: 'Bankwest Operating',
              bsb: '302-100',
              account_name: 'Harbour & Co Pty Ltd',
              account_number: '***678',
              currency: 'AUD',
              status: 'active',
              statement_timezone: zone.stored,
              statement_timezone_confirmed: zone.confirmed,
              statement_timezone_suggestion: { zone: 'Australia/Perth', reason: PERTH_WHY },
            },
          ],
        });
      if (path === `/bank-rec/accounts/${BANK}/statements`)
        return send(route, 200, {
          statements: [
            {
              id: NOV,
              file_name: 'bankwest-2026-11.csv',
              format: 'csv',
              period_start: '2026-11-01',
              period_end: '2026-11-30',
              opening_balance: '0.0000',
              closing_balance: '107.0000',
              lines_total: 1,
              lines_unmatched: 1,
              imported_at: '2026-12-01T22:05:00.000Z',
              reconciliation_id: null,
            },
          ],
        });
      if (path === `/bank-rec/accounts/${BANK}/lines`)
        return send(route, 200, {
          lines: [
            {
              id: LINE,
              statement_id: NOV,
              line_no: 1,
              posted_on: '2026-11-06',
              amount: '107.0000',
              description: 'Stripe payout',
              reference: 'po_1T0500PerP7001',
              status: 'unmatched',
              match: null,
              suggestions: [],
            },
          ],
        });
      if (path === `/bank-rec/statements/${NOV}/report`)
        return send(route, 200, {
          company_id: CO,
          bank_account_id: BANK,
          statement_id: NOV,
          gl_account_id: GL_BANK,
          currency: 'AUD',
          as_of: '2026-11-30',
          start_date: '2026-11-01',
          statement_closing_balance: '107.0000',
          book_balance: '0.0000',
          unreconciled_lines: [
            {
              id: LINE,
              statement_id: NOV,
              posted_on: '2026-11-06',
              description: 'Stripe payout',
              reference: 'po_1T0500PerP7001',
              status: 'unmatched',
              amount: '107.0000',
            },
          ],
          unreconciled_lines_total: '107.0000',
          unreconciled_book_items: [],
          unreconciled_book_total: '0.0000',
          failed_payout_pairs: [],
          reconciled_pairs: [],
          adjusted_statement_balance: '0.0000',
          difference: '0.0000',
          balanced: true,
          unreconciled_count: 1,
          reconciliation_id: null,
        });
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

const MATCH = `/bank/match?account=${BANK}&statement=${NOV}`;
const REPORT = `/bank/reconciliation?account=${BANK}&statement=${NOV}`;

async function open(page: Page, width: number, path: string, heading: string) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${path}`);
  await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function assertPage(page: Page, width: number) {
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

/** Bank re-review 2 R4: the notice's box starts where the page's heading and text start. */
async function alignedWithPage(page: Page) {
  const box = await page.getByRole('note').filter({ hasText: NOTICE }).boundingBox();
  const h1 = await page.locator('h1').boundingBox();
  expect(Math.round(box?.x ?? -1)).toBe(Math.round(h1?.x ?? -2));
}

for (const width of [1440, 390]) {
  test(`SS-PLAT-558: the match screen and the reconciliation report each say once that the zone is not confirmed @ ${String(width)} [T-0500]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, { stored: 'Australia/Sydney', confirmed: false });
    const w = String(width);
    await open(page, width, MATCH, 'Match statement lines');
    await expect(page.getByRole('table', { name: 'Statement lines' })).toBeVisible();
    await expect(page.getByRole('note').filter({ hasText: NOTICE })).toHaveCount(1);
    await expect(page.getByText('is not confirmed')).toHaveCount(1);
    await alignedWithPage(page);
    await assertPage(page, width);
    await evidence('SS-PLAT-558', `bank-zone-notice-match-${w}`);

    await open(page, width, REPORT, 'Reconciliation report');
    await expect(page.getByRole('note').filter({ hasText: NOTICE })).toHaveCount(1);
    await expect(page.getByText('is not confirmed')).toHaveCount(1);
    await alignedWithPage(page);
    await assertPage(page, width);
    await evidence('SS-PLAT-558', `bank-zone-notice-reconcile-${w}`);
    expect(f.errors).toEqual([]);
  });
}

for (const zone of [
  { stored: 'Australia/Sydney', confirmed: true },
  { stored: 'Australia/Perth', confirmed: false },
]) {
  test(`SS-PLAT-558: no notice when the zone is ${zone.confirmed ? 'confirmed' : 'the suggestion'} [T-0500]`, async ({
    page,
  }) => {
    const f = await fakeApi(page, zone);
    await open(page, 1440, MATCH, 'Match statement lines');
    await expect(page.getByRole('table', { name: 'Statement lines' })).toBeVisible();
    await expect(page.getByText('is not confirmed')).toHaveCount(0);
    await open(page, 1440, REPORT, 'Reconciliation report');
    await expect(page.getByLabel('Closing balance on the statement')).toBeVisible();
    await expect(page.getByText('is not confirmed')).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });
}
