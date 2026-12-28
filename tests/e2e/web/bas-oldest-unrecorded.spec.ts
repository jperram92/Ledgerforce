/**
 * SS-PLAT-551 — the BAS screen links to the oldest ended BAS period not recorded as lodged in
 * LedgerForce (T-0503, DL-1767, DL-1768; T-0481 accounting review 1, check 2). The link is a pointer
 * only: the screen still opens on the default period. The wording says "not recorded as lodged in
 * LedgerForce" and that it may have been lodged with the ATO without being recorded here. No link
 * when every ended period is recorded, or when the oldest is the period shown. The API is faked
 * with `page.route` using the response shapes of apps/api BasController (asserted by
 * apps/api/src/tax/bas-oldest-unrecorded.db.test.ts and bas-default-period.db.test.ts).
 *
 * Accounting review 1 (DL-1826): a partly recorded period names its uncovered days and the part
 * recorded, and the page opens on exactly those days, prepares and records them (M1); the link is
 * also shown when the period on screen cannot be prepared (m2).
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
const CO = id(0x5031);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0503', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

interface OldestDays {
  from: string;
  to: string;
  frequency: string;
  bas_period: { from: string; to: string };
  recorded_in_period: { from: string; to: string }[];
  part_of_period: boolean;
  settings_change_on: string | null;
  settings_start_on: string | null;
  recorded_before: boolean;
}
type Oldest = OldestDays | null;
const days = (from: string, to: string, o: Partial<OldestDays> = {}): OldestDays => ({
  from,
  to,
  frequency: 'quarterly',
  bas_period: { from, to },
  recorded_in_period: [],
  part_of_period: false,
  settings_change_on: null,
  settings_start_on: null,
  recorded_before: true,
  ...o,
});

async function fakeApi(
  page: Page,
  oldest: Oldest,
  o: {
    /** The preparation of the default quarter is refused (422) with this code. */
    refuse?: string;
    /** The answer after a lodgement is recorded. */
    afterRecord?: Oldest;
  } = {},
) {
  const f = {
    errors: [] as string[],
    calls: [] as string[],
    posts: [] as unknown[],
    recorded: null as { from: string; to: string; lodged_on: string } | null,
  };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of 422/.test(m.text())) f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES.accountant.permissions;
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x5032),
          display_name: 'Priya Natarajan',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['accountant'], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path.startsWith('/tax/bas/')) f.calls.push(`${path}${url.search}`);
      if (path === '/tax/bas/default-period') return send(route, 200, QUARTER);
      if (path === '/tax/bas/oldest-unrecorded-period')
        return send(route, 200, {
          period: f.recorded && o.afterRecord !== undefined ? o.afterRecord : oldest,
          today: '2026-10-01',
          time_zone: 'Australia/Sydney',
        });
      if (path === '/tax/bas/single-supply') {
        const from = url.searchParams.get('from') ?? '';
        const to = url.searchParams.get('to') ?? '';
        if (o.refuse && from === QUARTER.from && to === QUARTER.to)
          return send(route, 422, {
            error: o.refuse,
            message: 'the GST basis changes inside these dates',
          });
        const r = f.recorded;
        return send(route, 200, {
          ...prepared(from, to, 'quarterly'),
          lodgement:
            r && r.from === from && r.to === to
              ? {
                  lodgement_id: id(0x5039),
                  company_id: CO,
                  from,
                  to,
                  lodged_on: r.lodged_on,
                  reference: null,
                  recorded_by: id(0x5032),
                  recorded_at: '2026-10-01T03:00:00.000000Z',
                  replayed: false,
                }
              : null,
        });
      }
      if (path === '/tax/bas/lodgements' && req.method() === 'POST') {
        const body = req.postDataJSON() as { from: string; to: string; lodged_on: string };
        f.posts.push(body);
        f.recorded = body;
        return send(route, 201, {
          lodgement_id: id(0x5039),
          company_id: CO,
          from: body.from,
          to: body.to,
          lodged_on: body.lodged_on,
          reference: null,
          recorded_by: id(0x5032),
          recorded_at: '2026-10-01T03:00:00.000000Z',
          replayed: false,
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

const OLDEST = days('2026-01-01', '2026-03-31');
const TEXT =
  'The oldest BAS period not recorded as lodged in LedgerForce is 1 Jan 2026 to 31 Mar 2026. It may have been lodged with the ATO without being recorded here.';
const LINK = 'Open 1 Jan 2026 to 31 Mar 2026';

for (const width of [1440, 390]) {
  test(`SS-PLAT-551 the link names the oldest unrecorded period and opens it; the default period stays @ ${String(width)} [T-0503]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, OLDEST);
    await open(page, '/reports/bas', width);
    await expect(page.getByLabel('From')).toHaveValue('2026-07-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-09-30');
    await expect(page.getByText(TEXT)).toBeVisible();
    await expect(page.getByText(/not lodged|unlodged/i)).toHaveCount(0);
    const link = page.getByRole('link', { name: LINK });
    await expect(link).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-link-${String(width)}`);

    await link.click();
    await expect(page.getByLabel('From')).toHaveValue('2026-01-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-03-31');
    await expect(page.getByText(/, 1 Jan 2026 to 31 Mar 2026, accruals basis/)).toBeVisible();
    await expect(page.getByRole('link', { name: LINK })).toHaveCount(0);
    expect(f.calls).toContain(
      `/tax/bas/single-supply?company_id=${CO}&from=2026-01-01&to=2026-03-31`,
    );
    await assertPage(page, width);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-opened-${String(width)}`);
  });

  test(`SS-PLAT-551 no link when every ended period is recorded @ ${String(width)} [T-0503]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, null);
    await open(page, '/reports/bas', width);
    await expect(page.getByRole('table', { name: 'BAS labels' })).toBeVisible();
    await expect.poll(() => f.calls.some((c) => c.includes('oldest-unrecorded-period'))).toBe(true);
    await expect(page.getByText(/oldest BAS period/)).toHaveCount(0);
    await expect(page.getByRole('link', { name: /^Open / })).toHaveCount(0);
    await assertPage(page, width);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-none-${String(width)}`);
  });

  test(`SS-PLAT-551 review M1: a partly recorded quarter names its uncovered days and the part recorded; the link opens exactly those days, which prepare and record, and the link moves on @ ${String(width)} [T-0503]`, async ({
    page,
    evidence,
  }) => {
    // Only January of the quarter is recorded: February to March is named.
    const part = days('2026-02-01', '2026-03-31', {
      bas_period: { from: '2026-01-01', to: '2026-03-31' },
      recorded_in_period: [{ from: '2026-01-01', to: '2026-01-31' }],
    });
    const f = await fakeApi(page, part, { afterRecord: null });
    await open(page, '/reports/bas', width);
    await expect(
      page.getByText(
        'The oldest days not recorded as lodged in LedgerForce are 1 Feb 2026 to 31 Mar 2026, in the BAS period 1 Jan 2026 to 31 Mar 2026: 1 Jan 2026 to 31 Jan 2026 of it is already recorded. Check which dates the BAS you lodged covered. If it covered the whole period, LedgerForce cannot change the recorded dates yet; do not record a BAS you did not lodge.',
        { exact: false },
      ),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-part-recorded-${String(width)}`);

    await page.getByRole('link', { name: 'Open 1 Feb 2026 to 31 Mar 2026' }).click();
    await expect(page.getByLabel('From')).toHaveValue('2026-02-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-03-31');
    await expect(page.getByText(/, 1 Feb 2026 to 31 Mar 2026, accruals basis/)).toBeVisible();
    expect(f.calls).toContain(
      `/tax/bas/single-supply?company_id=${CO}&from=2026-02-01&to=2026-03-31`,
    );
    const form = page.getByRole('form', { name: 'Record the lodgement' });
    await form.getByLabel('Lodged on').fill('2026-04-28');
    await form.getByRole('button', { name: 'Record lodgement' }).click();
    await expect(page.getByText('Lodged on 28 Apr 2026.')).toBeVisible();
    expect(f.posts).toEqual([
      { company_id: CO, from: '2026-02-01', to: '2026-03-31', lodged_on: '2026-04-28' },
    ]);
    // Every ended period is now recorded: no link.
    await expect(page.getByText(/oldest (BAS period|days)/)).toHaveCount(0);
    await assertPage(page, width);
    expect(f.errors).toEqual([]);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-part-recorded-done-${String(width)}`);
  });

  test(`SS-PLAT-551 review m2: when the period on screen cannot be prepared, the link to an older period that can is still shown @ ${String(width)} [T-0503]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, OLDEST, { refuse: 'BASIS_CHANGED_IN_PERIOD' });
    await open(page, '/reports/bas', width);
    await expect(page.getByText('The GST basis changes inside these dates.')).toBeVisible();
    await expect(page.getByText(TEXT)).toBeVisible();
    const link = page.getByRole('link', { name: LINK });
    await expect(link).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-551', `bas-oldest-unrecorded-refused-${String(width)}`);
    await link.click();
    await expect(page.getByText(/, 1 Jan 2026 to 31 Mar 2026, accruals basis/)).toBeVisible();
    expect(f.errors).toEqual([]);
  });
}
