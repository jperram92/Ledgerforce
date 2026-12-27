/**
 * SS-PLAT-447 — the BAS preparation screen shows what a lodged BAS stored and the lodged-BAS
 * warnings, and asks the preparer to confirm the decreases of a lodgement recorded without a
 * snapshot (T-0457, RQ-0254, ADR-0140 amendment A4, DL-1635, DL-1636). The API is faked with
 * `page.route` using the response shapes of apps/api BasController (asserted by
 * apps/api/src/tax/bas.db.test.ts, SS-PLAT-447).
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
const CO = id(0x4571);
const ACME = id(0x4202);
const CONTRACT = id(0x4203);
const VARIATION = id(0x4204);
const ENTRY = id(0x4205);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0457', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

const ME = {
  accountant: { user_id: id(0x4211), display_name: 'Priya Natarajan', role: 'accountant' as const },
  auditor: { user_id: id(0x4213), display_name: 'Mei Chen', role: 'auditor' as const },
};

const LABELS = {
  G1: '9900.0000',
  G2: '0.0000',
  G3: '0.0000',
  G4: '0.0000',
  G7: '0.0000',
  G10: '0.0000',
  G11: '0.0000',
  G13: '0.0000',
  G14: '0.0000',
  G18: '0.0000',
  '1A': '900.0000',
  '1B': '0.0000',
  W1: '0.0000',
  W2: '0.0000',
};

const DECREASE = {
  source_type: 'single_supply_variation',
  source_id: VARIATION,
  contract_id: CONTRACT,
  reference: 'BAS-7',
  party_id: ACME,
  document_date: '2026-08-20',
  entry_id: ENTRY,
  entry_date: '2026-08-20',
  decrease_net: '750.1000',
  decrease_tax: '75.0100',
};
const TOTALS = { decrease_net: '750.1000', decrease_tax: '75.0100', decrease_gross: '825.1100' };
const NIL = { decrease_net: '0.0000', decrease_tax: '0.0000', decrease_gross: '0.0000' };

const lodgement = (n: number, from: string, to: string, lodgedOn: string) => ({
  lodgement_id: id(n),
  company_id: CO,
  from,
  to,
  lodged_on: lodgedOn,
  reference: null,
  recorded_by: ME.accountant.user_id,
  recorded_at: '2026-12-21T03:00:00.000000Z',
  replayed: false,
});

const base = (from: string, to: string) => ({
  company_id: CO,
  from,
  to,
  basis: 'accrual',
  bas_frequency: 'monthly',
  as_at: '2026-12-21',
  held_on: '2026-12-21',
  labels: LABELS,
  lodgement: null,
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: NIL,
  lodgement_warnings: [],
  carried_in: [],
  carried_in_total: NIL,
  gst_reconciliation: {
    gst_control: '900.0000',
    excluded_tax: '0.0000',
    carried_in_tax: '0.0000',
    control_after_moves: '900.0000',
    reported_1a: '900.0000',
    unexplained: '0.0000',
    moved: [],
  },
  snapshot: null,
  confirmation_candidates: [],
  lodged_bas_warnings: [],
});

const OCT_LODGEMENT = lodgement(0x4581, '2026-10-01', '2026-10-31', '2026-12-21');
/** October, lodged first and snapshotted; August recorded later attributes the decrease to it. */
const OCTOBER = {
  ...base('2026-10-01', '2026-10-31'),
  held_on: '2026-12-21',
  lodgement: OCT_LODGEMENT,
  snapshot: {
    snapshot_id: id(0x4591),
    lodgement_id: OCT_LODGEMENT.lodgement_id,
    origin: 'at_lodgement',
    labels: LABELS,
    decreases: [],
    recorded_by: ME.accountant.user_id,
    recorded_at: '2026-12-21T03:00:00.000000Z',
  },
  lodged_bas_warnings: [
    {
      code: 'LODGED_ATTRIBUTION_DIFFERS',
      message:
        "1 decrease with GST over $75.00 (BAS-7 (2026-08-20, GST $75.01)) was attributable to this BAS (the first lodged while the adjustment note was held, after the BAS for 2026-08-01..2026-08-31 left it out), but it was not claimed in it. Under the ATO's correcting GST errors rules, a decrease not claimed in the BAS it belonged to is a credit error (GST overpaid): it can be corrected in a later BAS within the 4-year period of review, and LedgerForce carries an unclaimed decrease into the next BAS you lodge. A decrease claimed in a BAS it did not belong to is a debit error (GST underpaid): it can be corrected in a later BAS only within the ATO time and value limits, otherwise revise the earlier BAS. An error is corrected once only.",
      from: '2026-08-01',
      to: '2026-08-31',
      decreases: [DECREASE],
      ...TOTALS,
    },
  ],
};

const JUL_LODGEMENT = lodgement(0x4582, '2026-07-01', '2026-07-31', '2026-08-21');
/** July, recorded as lodged before snapshots existed: the preparer confirms its decreases. */
const JULY = {
  ...base('2026-07-01', '2026-07-31'),
  held_on: '2026-08-21',
  lodgement: JUL_LODGEMENT,
  confirmation_candidates: [
    { ...DECREASE, entry_date: '2026-07-20', document_date: '2026-07-20', kind: 'own_period' },
  ],
  lodged_bas_warnings: [
    {
      code: 'LODGEMENT_NEEDS_CONFIRMATION',
      message:
        'The BAS for 2026-07-01..2026-07-31 was recorded as lodged without a record of what it reported. Confirm which of these decreases it claimed (BAS-7 (2026-07-20, GST $75.01)): until then they are carried by lodgement days (ADR-0140 R10) and could be lost or claimed twice.',
      from: '2026-07-01',
      to: '2026-07-31',
      decreases: [{ ...DECREASE, entry_date: '2026-07-20', document_date: '2026-07-20' }],
      ...TOTALS,
    },
  ],
};

const JULY_CONFIRMED = {
  ...JULY,
  confirmation_candidates: [],
  lodged_bas_warnings: [],
  snapshot: {
    snapshot_id: id(0x4592),
    lodgement_id: JUL_LODGEMENT.lodgement_id,
    origin: 'preparer_confirmed',
    labels: null,
    decreases: [
      {
        source_type: 'single_supply_variation',
        source_id: VARIATION,
        entry_id: ENTRY,
        treatment: 'claimed_in_period',
        decrease_net: '750.1000',
        decrease_tax: '75.0100',
      },
    ],
    recorded_by: ME.accountant.user_id,
    recorded_at: '2026-12-21T04:00:00.000000Z',
  },
};

interface Fake {
  errors: string[];
  posts: { path: string; key: string | null; body: unknown }[];
  confirmed: boolean;
}

async function fakeApi(page: Page, who: keyof typeof ME): Promise<Fake> {
  const f: Fake = { errors: [], posts: [], confirmed: false };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (400|401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      const me = ME[who];
      const perms: readonly string[] = ROLE_TEMPLATES[me.role].permissions;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: me.user_id,
          display_name: me.display_name,
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: [me.role], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === '/tax/bas/single-supply') {
        if (!perms.includes('tax.read')) return send(route, 403, { error: 'forbidden' });
        if (url.searchParams.get('from') === '2026-07-01')
          return send(route, 200, f.confirmed ? JULY_CONFIRMED : JULY);
        return send(route, 200, OCTOBER);
      }
      if (path === `/tax/bas/lodgements/${JUL_LODGEMENT.lodgement_id}/confirmation`) {
        if (!perms.includes('tax.bas.prepare')) return send(route, 403, { error: 'forbidden' });
        f.posts.push({
          path,
          key: req.headers()['idempotency-key'] ?? null,
          body: req.postDataJSON(),
        });
        f.confirmed = true;
        return send(route, 201, { ...JULY_CONFIRMED.snapshot, replayed: false });
      }
      if (path === '/gl/detail') return send(route, 200, { accounts: [] });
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
  for (const cell of await page.locator('main [data-amount]').all())
    expect(await cell.getAttribute('data-amount')).toMatch(/^-?\d+\.\d{2}$/);
}

// DL-1815: evaluateAll does not wait. Wait for the scope's first amount (the report has loaded)
// before reading, or a slow response reads an empty list.
const amounts = async (scope: ReturnType<Page['getByRole']>) => {
  const cells = scope.locator('[data-amount]');
  await expect(cells.first()).toBeAttached();
  return cells.evaluateAll((els) => els.map((e) => e.getAttribute('data-amount')));
};

const URL_OCT = '/reports/bas?from=2026-10-01&to=2026-10-31';
const URL_JUL = '/reports/bas?from=2026-07-01&to=2026-07-31';

for (const width of [1440, 390]) {
  test(`SS-PLAT-447 a lodged October shows what it stored and the attribution warning naming August @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_OCT, width);
    await expect(
      page.getByText('These are the figures LedgerForce prepared when the lodgement was recorded'),
    ).toBeVisible();
    const w = page.getByRole('region', { name: 'Lodged BAS: attribution differs' });
    await expect(w).toContainText('but it was not claimed in it');
    await expect(w).toContainText('correcting GST errors');
    await expect(
      w.getByRole('link', { name: 'BAS for 1 Aug 2026 to 31 Aug 2026' }),
    ).toHaveAttribute('href', '/reports/bas?from=2026-08-01&to=2026-08-31');
    const t = w.getByRole('table', { name: 'Decreases named in this warning' });
    await expect(t.locator('tbody tr')).toHaveCount(1);
    await expect(t.locator('tbody tr').first()).toContainText('BAS-7');
    expect(await amounts(t)).toEqual(['750.10', '75.01']);
    await assertPage(page, width);
    await evidence('SS-PLAT-447', `bas-lodged-attribution-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-447 July lodged before snapshots asks the preparer to confirm its decreases @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_JUL, width);
    const w = page.getByRole('region', { name: 'Lodged BAS: confirm its decreases' });
    await expect(w).toContainText('was recorded as lodged without a record of what it reported');
    const form = w.getByRole('form', { name: 'Confirm the decreases this BAS claimed' });
    const box = form.getByRole('checkbox', { name: /BAS-7.*claimed in this BAS/ });
    await expect(box).not.toBeChecked();
    await box.check();
    await assertPage(page, width);
    await evidence('SS-PLAT-447', `bas-lodged-confirm-${String(width)}`);
    await form.getByRole('button', { name: 'Confirm decreases' }).click();
    await expect(page.getByText('Decreases confirmed by the preparer')).toBeVisible();
    expect(f.posts).toEqual([
      {
        path: `/tax/bas/lodgements/${JUL_LODGEMENT.lodgement_id}/confirmation`,
        key: expect.stringMatching(/^bas-confirm-/) as unknown as string,
        body: {
          company_id: CO,
          claimed: [{ source_type: 'single_supply_variation', source_id: VARIATION }],
        },
      },
    ]);
    await expect(
      page.getByRole('region', { name: 'Lodged BAS: confirm its decreases' }),
    ).toHaveCount(0);
    await assertPage(page, width);
    await evidence('SS-PLAT-447', `bas-lodged-confirmed-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-447 an auditor (tax.read only) sees the confirmation warning without the form @ ${String(width)} [T-0457]`, async ({
    page,
  }) => {
    const f = await fakeApi(page, 'auditor');
    await open(page, URL_JUL, width);
    await expect(
      page.getByRole('region', { name: 'Lodged BAS: confirm its decreases' }),
    ).toBeVisible();
    await expect(
      page.getByRole('form', { name: 'Confirm the decreases this BAS claimed' }),
    ).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });
}
