/**
 * Failed Stripe payouts on the reconciliation report (T-0447, T-0446; RQ-0251, SS-PLAT-436). Payout
 * PO (600.00, arrived 5 Nov, failed 9 Nov) never reached the bank: its GP-027 (JE-000201, money in)
 * and GP-061 (JE-000207, money out) are both outstanding. The report lists it with both entries and
 * says nothing is posted. The Accountant presses "Reconcile as a pair": the first answer is
 * `401 step_up_required`, so the screen asks to confirm the sign-in (nothing done); after that the
 * pair is reconciled (`POST /bank-rec/accounts/:id/failed-payouts/:payoutId/reconcile` with an
 * Idempotency-Key) and shows under "Reconciled as a pair", where "Undo" reverses it
 * (`.../undo`). The Auditor sees the list without actions. The API is faked with `page.route` using
 * the routes' response shapes (apps/api/src/bank/bank-rec.controller.ts).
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

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const WEB = resolve(ROOT, 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x447c1);
const BANK = id(0x447b1);
const NOV = id(0x44711);
const E27 = id(0x447d1);
const E61 = id(0x447d2);
const OFFSET = id(0x447a1);
const PO = 'po_1T0447UiPayP001';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';

test.use({ evidenceTaskId: 'T-0447', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

// The worker's Vite cache is removed after its tests; left behind it fills the disk (DL-0820).
let cacheDir = '';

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

interface Call {
  path: string;
  key: string | null;
  body: Record<string, unknown>;
}

const pair = {
  stripe_payout_id: PO,
  failed_on: '2026-11-09',
  amount: '600.0000',
  payout_entry: {
    entry_id: E27,
    entry_no: 'JE-000201',
    entry_date: '2026-11-05',
    amount: '600.0000',
  },
  failure_entry: {
    entry_id: E61,
    entry_no: 'JE-000207',
    entry_date: '2026-11-09',
    amount: '-600.0000',
  },
};

function report(paired: boolean) {
  return {
    company_id: CO,
    bank_account_id: BANK,
    statement_id: NOV,
    gl_account_id: id(0x44791),
    currency: 'AUD',
    as_of: '2026-11-10',
    start_date: '2026-11-04',
    statement_closing_balance: '3.0000',
    book_balance: '0.0000',
    unreconciled_lines: [
      {
        id: id(0x44721),
        statement_id: NOV,
        posted_on: '2026-11-04',
        description: 'INTEREST',
        reference: null,
        status: 'unmatched',
        amount: '1.0000',
      },
      {
        id: id(0x44722),
        statement_id: NOV,
        posted_on: '2026-11-10',
        description: 'INTEREST 2',
        reference: null,
        status: 'unmatched',
        amount: '2.0000',
      },
    ],
    unreconciled_lines_total: '3.0000',
    unreconciled_book_items: paired
      ? []
      : [
          {
            entry_id: E27,
            entry_no: 'JE-000201',
            entry_date: '2026-11-05',
            source_type: 'payments_stripe_payout',
            memo: 'Stripe payout',
            amount: '600.0000',
          },
          {
            entry_id: E61,
            entry_no: 'JE-000207',
            entry_date: '2026-11-09',
            source_type: 'payments_stripe_payout_failure',
            memo: 'Stripe payout failed',
            amount: '-600.0000',
          },
        ],
    unreconciled_book_total: '0.0000',
    failed_payout_pairs: paired ? [] : [pair],
    reconciled_pairs: paired
      ? [{ offset_id: OFFSET, matched_at: '2026-11-21T01:00:00Z', ...pair }]
      : [],
    adjusted_statement_balance: '0.0000',
    difference: '0.0000',
    balanced: true,
    unreconciled_count: paired ? 2 : 4,
    reconciliation_id: null,
  };
}

async function fakeApi(page: Page, role: 'accountant' | 'auditor') {
  const f = { errors: [] as string[], posts: [] as Call[], paired: false, stepUpOnce: true };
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
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const perms: readonly string[] = ROLE_TEMPLATES[role].permissions;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x44701),
          display_name: role === 'auditor' ? 'Dee Audit' : 'Ada Count',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: [role], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === '/bank-rec/accounts')
        return send(route, 200, {
          accounts: [
            {
              id: BANK,
              name: 'Operating',
              bsb: '062-000',
              account_name: 'Harbour & Co Pty Ltd',
              account_number: '***678',
              currency: 'AUD',
              status: 'active',
            },
          ],
        });
      if (path === `/bank-rec/accounts/${BANK}/statements`)
        return send(route, 200, {
          statements: [
            {
              id: NOV,
              file_name: 'harbour-nov.csv',
              format: 'csv',
              period_start: null,
              period_end: null,
              opening_balance: null,
              closing_balance: '3.0000',
              lines_total: 2,
              lines_unmatched: 2,
              imported_at: '2026-11-11T22:05:00.000Z',
              reconciliation_id: null,
            },
          ],
        });
      if (path === `/bank-rec/statements/${NOV}/report`) return send(route, 200, report(f.paired));
      if (req.method() === 'POST') {
        const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
        f.posts.push({ path, key: req.headers()['idempotency-key'] ?? null, body });
        const result = {
          offset_id: OFFSET,
          stripe_payout_id: PO,
          payout_entry_id: E27,
          failure_entry_id: E61,
          replayed: false,
        };
        if (path === `/bank-rec/accounts/${BANK}/failed-payouts/${PO}/reconcile`) {
          if (f.stepUpOnce) {
            f.stepUpOnce = false;
            return send(route, 401, { error: 'step_up_required', max_age: 300 });
          }
          f.paired = true;
          return send(route, 201, result);
        }
        if (path === `/bank-rec/accounts/${BANK}/failed-payouts/${PO}/undo`) {
          f.paired = false;
          return send(route, 200, result);
        }
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

const PAGE = `/bank/reconciliation?account=${BANK}&statement=${NOV}`;

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${PAGE}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Reconciliation report' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { level: 2, name: 'Failed Stripe payouts' }),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function assertPage(page: Page, width: number, primaries = 1) {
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
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(primaries);
}

const KEY = expect.stringMatching(/^.{8,}$/) as unknown;

for (const width of [1440, 390]) {
  test(`SS-PLAT-436: the Accountant reconciles a failed Stripe payout as a pair and undoes it @ ${String(width)} [T-0447]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    const w = String(width);
    await open(page, width);
    const entries = page.getByRole('table', { name: `Entries of payout ${PO}`, exact: true });
    await expect(entries).toBeVisible();
    await expect(entries.getByRole('row', { name: /JE-000201/ })).toContainText('5 Nov 2026');
    await expect(entries.getByRole('row', { name: /JE-000201/ })).toContainText('600.00');
    await expect(entries.getByRole('row', { name: /JE-000207/ })).toContainText('9 Nov 2026');
    await expect(entries.getByRole('row', { name: /JE-000207/ })).toContainText('600.00');
    await expect(page.getByText('Nothing is posted', { exact: false })).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-436', `failed-payout-pair-offered-${w}`);

    // Keyboard path. The first answer asks for a fresh sign-in: nothing is done.
    const pairButton = page.getByRole('button', { name: `Reconcile as a pair, payout ${PO}` });
    await pairButton.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeVisible();
    await assertPage(page, width, 2);
    await evidence('SS-PLAT-436', `failed-payout-pair-step-up-${w}`);
    await page.getByRole('button', { name: 'Not now' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toHaveCount(0);

    await page.getByRole('button', { name: `Reconcile as a pair, payout ${PO}` }).click();
    await expect(page.getByRole('status')).toContainText(
      `Payout ${PO} is reconciled as a pair. Nothing was posted.`,
    );
    const reconciled = page.getByRole('table', { name: `Reconciled entries of payout ${PO}` });
    await expect(reconciled).toBeVisible();
    await expect(
      page.getByRole('table', { name: `Entries of payout ${PO}`, exact: true }),
    ).toHaveCount(0);
    await assertPage(page, width);
    await evidence('SS-PLAT-436', `failed-payout-pair-reconciled-${w}`);

    await page.getByRole('button', { name: `Undo, pair of payout ${PO}` }).click();
    await expect(page.getByRole('status')).toContainText(
      `The pair of payout ${PO} is undone: both entries are outstanding again.`,
    );
    await expect(
      page.getByRole('table', { name: `Entries of payout ${PO}`, exact: true }),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-436', `failed-payout-pair-undone-${w}`);

    const path = `/bank-rec/accounts/${BANK}/failed-payouts/${PO}`;
    expect(f.posts).toEqual([
      { path: `${path}/reconcile`, key: KEY, body: { company_id: CO } },
      { path: `${path}/reconcile`, key: KEY, body: { company_id: CO } },
      { path: `${path}/undo`, key: KEY, body: { company_id: CO } },
    ]);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-436: the Auditor sees the failed payout and its entries without actions @ 1440 [T-0447]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'auditor');
  await open(page, 1440);
  await expect(
    page.getByRole('table', { name: `Entries of payout ${PO}`, exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /as a pair/ })).toHaveCount(0);
  await expect(
    page.getByText('The Owner, Finance Admin or Accountant reconciles', { exact: false }),
  ).toBeVisible();
  await assertPage(page, 1440);
  await evidence('SS-PLAT-436', 'failed-payout-pair-read-only-1440');
  expect(f.posts).toEqual([]);
  expect(f.errors).toEqual([]);
});
