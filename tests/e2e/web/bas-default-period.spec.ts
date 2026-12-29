/**
 * SS-PLAT-536 — the BAS screen opens on the last full BAS period of the frequency in force
 * (T-0481, release condition; DL-1744, DL-1745). With no from or to, Reports → BAS preparation asks
 * `GET /tax/bas/default-period` (today in the tenant's report time zone) and prepares that period:
 * a quarterly company on 1 October in Sydney opens on July to September, with a note saying so.
 * Explicit from/to in the address still win, and the default is then not asked for. With no
 * frequency in force the screen opens on the last month and says why.
 *
 * Accounting review 1 (DL-1759): a first quarter not yet ended opens on that quarter and says it
 * has not ended (P1); when the route fails, the screen shows the error with "Try again", prepares
 * nothing and leaves the dates empty, and dates chosen by hand still prepare (P3). The API is faked with
 * `page.route` using the response shapes of apps/api BasController (asserted by
 * apps/api/src/tax/bas-default-period.db.test.ts and bas.db.test.ts).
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
const CO = id(0x4811);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0481', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

const ZERO = '0.0000';
const LABELS = Object.fromEntries(
  ['G1', 'G2', 'G3', 'G4', 'G7', 'G10', 'G11', 'G13', 'G14', 'G18', '1A', '1B', 'W1', 'W2'].map(
    (k) => [k, ZERO],
  ),
);
const NONE = { decrease_net: ZERO, decrease_tax: ZERO, decrease_gross: ZERO };
const QUARTER = {
  from: '2026-07-01',
  to: '2026-09-30',
  frequency: 'quarterly',
  ended: true,
  part_of_period: false,
  settings_change_on: null,
  settings_start_on: null,
  today: '2026-10-01',
  time_zone: 'Australia/Sydney',
};
const FIRST_QUARTER = {
  ...QUARTER,
  from: '2026-10-01',
  to: '2026-12-31',
  ended: false,
  today: '2026-11-15',
};
const LAST_MONTH = { ...QUARTER, from: '2026-09-01', to: '2026-09-30', frequency: null };

const prepared = (from: string, to: string, freq: string) => ({
  company_id: CO,
  from,
  to,
  basis: 'accrual',
  bas_frequency: freq,
  as_at: '2026-10-01',
  held_on: '2026-10-01',
  labels: { ...LABELS, G1: '22000.0000', '1A': '2000.0000' },
  lodgement: null,
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: NONE,
  carried_in: [],
  carried_in_total: NONE,
  gst_reconciliation: {
    gst_control: '2000.0000',
    excluded_tax: ZERO,
    carried_in_tax: ZERO,
    control_after_moves: '2000.0000',
    reported_1a: '2000.0000',
    unexplained: ZERO,
    moved: [],
  },
  lodgement_warnings: [],
  snapshot: null,
  confirmation_candidates: [],
  lodged_bas_warnings: [],
});

async function fakeApi(
  page: Page,
  dflt: Record<string, unknown> | number,
  extra: Record<string, unknown> = {},
) {
  const f = { errors: [] as string[], calls: [] as string[] };
  page.on('console', (m) => {
    if (m.type() === 'error' && !(typeof dflt === 'number' && /status of 503/.test(m.text())))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES.accountant.permissions;
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x4821),
          display_name: 'Priya Natarajan',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['accountant'], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      // T-0503: the BAS screen also asks for the oldest unrecorded period (a link only); every
      // period here is recorded, so there is none. Not part of the default-period sequence below.
      if (path === '/tax/bas/oldest-unrecorded-period')
        return send(route, 200, {
          period: null,
          today: '2026-10-15',
          time_zone: 'Australia/Sydney',
        });
      if (path.startsWith('/tax/bas/')) f.calls.push(`${path}${url.search}`);
      if (path === '/tax/bas/default-period')
        return typeof dflt === 'number'
          ? send(route, dflt, { error: 'unavailable', message: 'The service is unavailable.' })
          : send(route, 200, dflt);
      if (path === '/tax/bas/single-supply') {
        const from = url.searchParams.get('from') ?? '';
        const to = url.searchParams.get('to') ?? '';
        return send(route, 200, {
          ...prepared(
            from,
            to,
            typeof dflt !== 'number' && dflt['frequency'] === null ? 'monthly' : 'quarterly',
          ),
          ...extra,
        });
      }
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
}

const DEFAULT_CALL = `/tax/bas/default-period?company_id=${CO}`;

for (const width of [1440, 390]) {
  test(`SS-PLAT-536 a quarterly company opens on the last full quarter, as at today in Sydney @ ${String(width)} [T-0481]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, QUARTER);
    await open(page, '/reports/bas', width);
    await expect(page.getByLabel('From')).toHaveValue('2026-07-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-09-30');
    await expect(
      page.getByText(
        'Opened on the last full quarter for the BAS frequency in force, as at 1 Oct 2026 (Australia/Sydney).',
      ),
    ).toBeVisible();
    await expect(page.getByText(/, 1 July? 2026 to 30 Sept? 2026, accruals basis/)).toBeVisible();
    expect(f.calls).toEqual([
      DEFAULT_CALL,
      `/tax/bas/single-supply?company_id=${CO}&from=2026-07-01&to=2026-09-30`,
    ]);
    await assertPage(page, width);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-536', `bas-default-quarter-${String(width)}`);
  });

  test(`SS-PLAT-536 explicit from/to win, and no frequency opens the last month with a note @ ${String(width)} [T-0481]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, QUARTER);
    await open(page, '/reports/bas?from=2026-08-01&to=2026-08-31', width);
    await expect(page.getByLabel('From')).toHaveValue('2026-08-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-08-31');
    await expect(page.getByText(/Opened on the last full/)).toHaveCount(0);
    await expect(page.getByRole('table', { name: 'BAS labels' })).toBeVisible();
    expect(f.calls).toEqual([
      `/tax/bas/single-supply?company_id=${CO}&from=2026-08-01&to=2026-08-31`,
    ]);
    await assertPage(page, width);
    await evidence('SS-PLAT-536', `bas-default-explicit-${String(width)}`);

    await page.unrouteAll({ behavior: 'ignoreErrors' });
    const g = await fakeApi(page, LAST_MONTH);
    await open(page, '/reports/bas', width);
    await expect(page.getByLabel('From')).toHaveValue('2026-09-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-09-30');
    await expect(
      page.getByText(
        'No BAS frequency is in force, so this opened on the last full month, as at 1 Oct 2026 (Australia/Sydney).',
      ),
    ).toBeVisible();
    await assertPage(page, width);
    expect([...f.errors, ...g.errors]).toEqual([]);
    await evidence('SS-PLAT-536', `bas-default-no-frequency-${String(width)}`);
  });

  test(`SS-PLAT-536 a first quarter not yet ended opens on that quarter and says so @ ${String(width)} [T-0481 review 1]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, FIRST_QUARTER);
    await open(page, '/reports/bas', width);
    await expect(page.getByLabel('From')).toHaveValue('2026-10-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-12-31');
    await expect(
      page.getByText(
        'Your first BAS period in LedgerForce, 1 Oct 2026 to 31 Dec 2026, has not ended yet. A lodgement can be recorded once it has ended.',
      ),
    ).toBeVisible();
    await expect(page.getByText(/No BAS frequency/)).toHaveCount(0);
    await assertPage(page, width);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-536', `bas-default-first-quarter-${String(width)}`);
  });

  test(`SS-PLAT-536 the default route fails: an error with Try again, nothing prepared, dates by hand still work @ ${String(width)} [T-0481 review 1]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 503);
    await open(page, '/reports/bas', width);
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('We could not show the BAS period to open');
    await expect(alert.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(
      page.getByText(
        'Nothing is prepared until the dates are known: try again, or choose the dates above.',
      ),
    ).toBeVisible();
    await expect(page.getByLabel('From')).toHaveValue('');
    await expect(page.getByLabel('To')).toHaveValue('');
    await expect(page.getByRole('table', { name: 'BAS labels' })).toHaveCount(0);
    expect(f.calls).toEqual([DEFAULT_CALL]);
    await assertPage(page, width);
    await evidence('SS-PLAT-536', `bas-default-route-failed-${String(width)}`);
    await alert.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => f.calls.length).toBe(2);
    expect(f.calls).toEqual([DEFAULT_CALL, DEFAULT_CALL]);
    await page.getByLabel('From').fill('2026-07-01');
    await page.getByLabel('To').fill('2026-09-30');
    await page.getByRole('button', { name: 'Show report' }).click();
    await expect(page.getByRole('table', { name: 'BAS labels' })).toBeVisible();
    expect(f.calls.at(-1)).toBe(
      `/tax/bas/single-supply?company_id=${CO}&from=2026-07-01&to=2026-09-30`,
    );
    expect(f.errors).toEqual([]);
  });
}

// T-0516 accounting review 1 M1 (DL-1844): the owner chose the next BAS period as the first one;
// until it starts the screen says so and prepares nothing. Dates chosen by hand still prepare.
const NOT_STARTED = {
  ...LAST_MONTH,
  from: '2026-11-01',
  to: '2026-11-30',
  today: '2026-12-28',
  settings_first_from: '2027-01-01',
};
test.describe('T-0516 the first BAS period has not started', () => {
  test.use({ evidenceTaskId: 'T-0516' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-574 the BAS screen says when LedgerForce starts preparing and prepares nothing @ ${String(width)} [T-0516 accounting review 1 M1]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, NOT_STARTED);
      await open(page, '/reports/bas', width);
      await expect(page.getByRole('status')).toHaveText(
        'LedgerForce prepares your BAS from 1 Jan 2027, the first BAS period chosen when the company was set up. Lodge any earlier BAS that is still due from your old system. Include any sale or purchase dated before that day that you entered in LedgerForce.',
      );
      await expect(page.getByRole('table', { name: 'BAS labels' })).toHaveCount(0);
      expect(f.calls).toEqual([DEFAULT_CALL]);
      await assertPage(page, width);
      expect(f.errors).toEqual([]);
      await evidence('SS-PLAT-574', `bas-first-period-not-started-${String(width)}`);
    });
  }
});

test.describe('T-0528 the books start inside the BAS period', () => {
  test.use({ evidenceTaskId: 'T-0528' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-584 the BAS says which sales and purchases are missing and what to do @ ${String(width)} [T-0528]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, FIRST_QUARTER, {
        books_start: {
          kind: 'opening_balance',
          starts_on: '2026-12-01',
          missing_from: '2026-10-01',
          missing_to: '2026-11-30',
        },
      });
      await open(page, '/reports/bas', width);
      const warning = page.getByRole('region', {
        name: 'Sales and purchases missing from this BAS',
      });
      await expect(warning).toContainText(
        'Your books in LedgerForce start on 1 Dec 2026, so sales and purchases from 1 Oct 2026 to 30 Nov 2026 are not in this BAS. Lodge one BAS for the whole period: add the figures for those days from your old system to the figures here.',
      );
      // A warning, not a refusal: the figures are still shown.
      await expect(page.getByRole('table', { name: 'BAS labels' })).toHaveCount(1);
      await assertPage(page, width);
      expect(f.errors).toEqual([]);
      await evidence('SS-PLAT-584', `bas-books-start-inside-period-${String(width)}`);
    });
  }
  test('SS-PLAT-584 the warning kept with a recorded BAS is shown although the books changed since [T-0528 AC-3]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, FIRST_QUARTER, {
      books_start: null,
      books_start_recorded: {
        kind: 'opening_balance',
        starts_on: '2026-12-01',
        missing_from: '2026-10-01',
        missing_to: '2026-11-30',
      },
    });
    await open(page, '/reports/bas', 1440);
    await expect(
      page.getByRole('region', { name: 'Sales and purchases missing from this BAS' }),
    ).toContainText(
      'When this BAS was recorded: Your books in LedgerForce start on 1 Dec 2026, so sales and purchases from 1 Oct 2026 to 30 Nov 2026 are not in this BAS.',
    );
    await assertPage(page, 1440);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-584', 'bas-books-start-recorded-1440');
  });

  test('SS-PLAT-584 no warning when books_start is null [T-0528]', async ({ page }) => {
    const f = await fakeApi(page, FIRST_QUARTER, { books_start: null });
    await open(page, '/reports/bas', 1440);
    await expect(page.getByRole('table', { name: 'BAS labels' })).toHaveCount(1);
    await expect(
      page.getByRole('region', { name: 'Sales and purchases missing from this BAS' }),
    ).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });
});
