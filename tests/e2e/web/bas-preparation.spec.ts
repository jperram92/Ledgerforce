/**
 * SS-PLAT-405 — the BAS preparation screen (T-0420, ADR-0140 amendment A2 R9, RQ-0247, DL-1564):
 * Reports → BAS preparation shows the prepared labels for a period and, beside them, each lodgement
 * warning prominently: the message, the day notes are held at, the GST / net / GST-inclusive totals
 * to add back or defer, and a link to the listed decreases. Each listed decrease opens its customer's
 * ledger lines on its entry date (P1). The lodgement is shown once recorded, and can be recorded
 * from the screen (POST /tax/bas/lodgements with an Idempotency-Key). Every figure is the API's
 * decimal string; nothing is added up in the browser. The API is faked with `page.route` using the
 * response shapes of apps/api BasController (asserted by apps/api/src/tax/bas.db.test.ts).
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
const CO = id(0x4201);
const ACME = id(0x4202);
const CONTRACT = id(0x4203);
const VARIATION = id(0x4204);
const ENTRY = id(0x4205);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0420', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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
  apClerk: { user_id: id(0x4212), display_name: 'Tom Walsh', role: 'ap_clerk' as const },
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
  reference: 'BAS-1',
  party_id: ACME,
  document_date: '2026-10-20',
  entry_id: ENTRY,
  entry_date: '2026-10-20',
  decrease_net: '1000.0000',
  decrease_tax: '100.0000',
};

const TOTALS = {
  decrease_net: '1000.0000',
  decrease_tax: '100.0000',
  decrease_gross: '1100.0000',
};

const LODGEMENT = {
  lodgement_id: id(0x4221),
  company_id: CO,
  from: '2026-10-01',
  to: '2026-10-31',
  lodged_on: '2026-11-21',
  reference: 'ATO receipt 4711',
  recorded_by: ME.accountant.user_id,
  recorded_at: '2026-11-21T03:00:00.000000Z',
  replayed: false,
};

/** October 2026 prepared on 15 November, not lodged (GET /tax/bas/single-supply). */
const PREPARED = {
  company_id: CO,
  from: '2026-10-01',
  to: '2026-10-31',
  basis: 'accrual',
  bas_frequency: 'monthly',
  as_at: '2026-11-15',
  held_on: '2026-11-15',
  labels: LABELS,
  lodgement: null,
  missing_adjustment_notes: [DECREASE],
  missing_adjustment_notes_total: TOTALS,
  // T-0427 (ADR-0140 R6): nothing carried in; the decrease is left out of the labels.
  carried_in: [],
  carried_in_total: { decrease_net: '0.0000', decrease_tax: '0.0000', decrease_gross: '0.0000' },
  gst_reconciliation: {
    gst_control: '800.0000',
    excluded_tax: '100.0000',
    carried_in_tax: '0.0000',
    control_after_moves: '900.0000',
    reported_1a: '900.0000',
    unexplained: '0.0000',
    moved: [{ direction: 'excluded', ...DECREASE, source_from: null, source_to: null }],
  },
  lodgement_warnings: [
    {
      code: 'ADJUSTMENT_NOTES_NOT_HELD',
      message:
        '1 decreasing adjustment with GST over $75.00 has no adjustment note held on 2026-11-15, and the prepared figures leave it out (ADR-0140 R6): GST $100.00, net $1000.00, GST-inclusive $1100.00. A decrease with GST over $75 cannot be claimed until the note is held: the supplier must hold the note when it lodges the BAS (GST Act s 29-20(3), GSTR 2013/2). Issue the notes before you lodge, or claim them in the first BAS you lodge while you hold the note: once this BAS is recorded as lodged, the preparation of that BAS carries them in.',
      count: 1,
      as_at: '2026-11-15',
      lodged_on: null,
      ...TOTALS,
    },
  ],
};

/** The same period once its lodgement on 21 November is recorded. */
const LODGED = {
  ...PREPARED,
  held_on: '2026-11-21',
  lodgement: LODGEMENT,
  lodgement_warnings: [
    {
      ...PREPARED.lodgement_warnings[0],
      message:
        '1 decreasing adjustment with GST over $75.00 has no adjustment note held when this BAS was lodged on 2026-11-21 (a note recorded after the lodgement does not count, whatever its date), and the prepared figures leave it out (ADR-0140 R6): GST $100.00, net $1000.00, GST-inclusive $1100.00. A decrease with GST over $75 cannot be claimed until the note is held: the supplier must hold the note when it lodges the BAS (GST Act s 29-20(3), GSTR 2013/2). Issue the notes before you lodge, or claim them in the first BAS you lodge while you hold the note: once this BAS is recorded as lodged, the preparation of that BAS carries them in.',
      as_at: '2026-11-21',
      lodged_on: '2026-11-21',
    },
  ],
};

interface Fake {
  errors: string[];
  calls: string[];
  posts: { key: string | null; body: unknown }[];
  lodged: boolean;
  clean: boolean;
}

async function fakeApi(page: Page, who: keyof typeof ME): Promise<Fake> {
  const f: Fake = { errors: [], calls: [], posts: [], lodged: false, clean: false };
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
        f.calls.push(`${path}${url.search}`);
        if (f.clean)
          return send(route, 200, {
            ...PREPARED,
            missing_adjustment_notes: [],
            missing_adjustment_notes_total: {
              decrease_net: '0.0000',
              decrease_tax: '0.0000',
              decrease_gross: '0.0000',
            },
            lodgement_warnings: [],
          });
        return send(route, 200, f.lodged ? LODGED : PREPARED);
      }
      if (path === '/tax/bas/lodgements' && req.method() === 'POST') {
        if (!perms.includes('tax.bas.prepare')) return send(route, 403, { error: 'forbidden' });
        f.posts.push({ key: req.headers()['idempotency-key'] ?? null, body: req.postDataJSON() });
        f.lodged = true;
        return send(route, 201, LODGEMENT);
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

for (const width of [1440, 390]) {
  test(`SS-PLAT-405 BAS preparation shows the lodgement warning beside the labels, with its totals and the decreases @ ${String(width)} [T-0420]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_OCT, width);
    await expect(page.getByRole('heading', { level: 1, name: 'BAS preparation' })).toBeVisible();
    await expect(page.getByLabel('From')).toHaveValue('2026-10-01');
    await expect(page.getByLabel('To')).toHaveValue('2026-10-31');
    expect(f.calls).toEqual([
      `/tax/bas/single-supply?company_id=${CO}&from=2026-10-01&to=2026-10-31`,
    ]);

    const warning = page.getByRole('region', { name: 'Adjustment notes not held' });
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('has no adjustment note held on 2026-11-15');
    await expect(warning).toContainText('the supplier must hold the note when it lodges the BAS');
    await expect(warning).toContainText('Held on 15 Nov 2026');
    expect(await amounts(warning)).toEqual(['100.00', '1000.00', '1100.00']);
    // The warning comes before the labels it qualifies.
    const labels = page.getByRole('table', { name: 'BAS labels' });
    const [wTop, lTop] = await Promise.all([
      warning.evaluate((e) => e.getBoundingClientRect().top),
      labels.evaluate((e) => e.getBoundingClientRect().top),
    ]);
    expect(wTop).toBeLessThan(lTop);
    await expect(labels.getByRole('row', { name: /G1 Total sales/ })).toContainText('9,900.00');
    await expect(labels.getByRole('row', { name: /1A GST on sales/ })).toContainText('900.00');

    await expect(page.getByText('Not recorded as lodged.')).toBeVisible();
    const decreases = page.getByRole('table', {
      name: 'Decreases without an adjustment note held',
    });
    await expect(decreases.locator('tbody tr')).toHaveCount(1);
    await expect(decreases.locator('tbody tr').first()).toContainText('BAS-1');
    await expect(decreases.locator('tbody tr').first()).toContainText('Contract variation');
    expect(await amounts(decreases)).toEqual(['1000.00', '100.00']);

    await assertPage(page, width);
    await evidence('SS-PLAT-405', `bas-preparation-warning-${String(width)}`);

    // The warning's link goes to the listed decreases; each opens the customer's ledger lines.
    await warning.getByRole('link', { name: 'See the 1 decrease' }).click();
    await expect(page).toHaveURL(/#notes-not-held$/);
    await expect(decreases.getByRole('link', { name: 'BAS-1' })).toHaveAttribute(
      'href',
      `/reports/gl-detail?from=2026-10-20&to=2026-10-20&party_id=${ACME}`,
    );
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-405 recording the lodgement shows it, and the warning then names the lodgement day @ ${String(width)} [T-0420]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_OCT, width);
    const form = page.getByRole('form', { name: 'Record the lodgement' });
    await form.getByLabel('Lodged on').fill('2026-11-21');
    await form.getByLabel('Reference (optional)').fill('ATO receipt 4711');
    await form.getByRole('button', { name: 'Record lodgement' }).click();
    await expect(page.getByText('Lodged on 21 Nov 2026 (ATO receipt 4711).')).toBeVisible();
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.key).toMatch(/^bas-lodge-/);
    expect(f.posts[0]?.body).toEqual({
      company_id: CO,
      from: '2026-10-01',
      to: '2026-10-31',
      lodged_on: '2026-11-21',
      reference: 'ATO receipt 4711',
    });
    const warning = page.getByRole('region', { name: 'Adjustment notes not held' });
    await expect(warning).toContainText('when this BAS was lodged on 2026-11-21');
    await expect(warning).toContainText('Held on 21 Nov 2026, the lodgement day');
    await expect(page.getByRole('form', { name: 'Record the lodgement' })).toHaveCount(0);
    await assertPage(page, width);
    await evidence('SS-PLAT-405', `bas-preparation-lodged-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-405 a period with every note held shows no warning [T-0420]', async ({ page }) => {
  const f = await fakeApi(page, 'accountant');
  f.clean = true;
  await open(page, URL_OCT, 1440);
  await expect(page.getByRole('table', { name: 'BAS labels' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Adjustment notes not held' })).toHaveCount(0);
  await expect(
    page.getByText('Every decrease with GST over $75 in this period has its adjustment note held.'),
  ).toBeVisible();
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-405 someone without tax.read is told who can prepare the BAS, and sees no figures [T-0420]', async ({
  page,
}) => {
  expect(ROLE_TEMPLATES.ap_clerk.permissions).not.toContain('tax.read');
  const f = await fakeApi(page, 'apClerk');
  await open(page, URL_OCT, 1440);
  await expect(page.getByText(/You do not have access to BAS preparation/)).toBeVisible();
  await expect(page.getByRole('table', { name: 'BAS labels' })).toHaveCount(0);
  expect(f.calls).toEqual([]);
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-405 the Reports page lists BAS preparation [T-0420]', async ({ page }) => {
  const f = await fakeApi(page, 'accountant');
  await open(page, '/reports', 1440);
  const nav = page.getByRole('navigation', { name: 'In Reports' });
  await expect(nav.getByRole('link', { name: 'BAS preparation', exact: true })).toBeVisible();
  expect(f.errors).toEqual([]);
});
