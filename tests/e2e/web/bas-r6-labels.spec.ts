/**
 * SS-PLAT-437 / SS-PLAT-439 — the BAS preparation screen under ADR-0140 R6 (T-0427, RQ-0253,
 * DL-1616, DL-1617): the labels leave out a decrease whose adjustment note is not held, the screen
 * lists the decreases carried in from an earlier lodged BAS with that period, and it reconciles the
 * GST collected control account to 1A with every moved decrease listed. The API is faked with
 * `page.route` using the response shapes of apps/api BasController (asserted by
 * apps/api/src/tax/bas.db.test.ts).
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
const CO = id(0x4271);
const ACME = id(0x4202);
const CONTRACT = id(0x4203);
const VARIATION = id(0x4204);
const ENTRY = id(0x4205);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0427', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

/** November 2026 prepared on 15 December, not lodged: October's decrease is carried in (T-0427). */
const NOVEMBER = {
  ...PREPARED,
  from: '2026-11-01',
  to: '2026-11-30',
  as_at: '2026-12-15',
  held_on: '2026-12-15',
  labels: { ...LABELS, G1: '8800.0000', '1A': '800.0000' },
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: {
    decrease_net: '0.0000',
    decrease_tax: '0.0000',
    decrease_gross: '0.0000',
  },
  lodgement_warnings: [],
  carried_in: [
    {
      ...DECREASE,
      source_from: '2026-10-01',
      source_to: '2026-10-31',
      source_lodged_on: '2026-11-21',
    },
  ],
  carried_in_total: TOTALS,
  gst_reconciliation: {
    gst_control: '900.0000',
    excluded_tax: '0.0000',
    carried_in_tax: '100.0000',
    control_after_moves: '800.0000',
    reported_1a: '800.0000',
    unexplained: '0.0000',
    moved: [
      { direction: 'carried_in', ...DECREASE, source_from: '2026-10-01', source_to: '2026-10-31' },
    ],
  },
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

// T-0456 (SS-PLAT-541, DL-1750): `credit_note_bas = ato_adjustment` — the carried decrease is a 1B
// adjustment (G1 and 1A unchanged); GST collected includes it, so 1A less the 1B part reconciles.
const TOTALS_ZERO = { decrease_net: '0.0000', decrease_tax: '0.0000', decrease_gross: '0.0000' };

const ATO_DECEMBER = {
  ...NOVEMBER,
  from: '2026-12-01',
  to: '2026-12-31',
  as_at: '2027-01-15',
  held_on: '2027-01-15',
  labels: { ...LABELS, G1: '0.0000', '1A': '0.0000', '1B': '100.0000' },
  gst_reconciliation: {
    gst_control: '0.0000',
    excluded_tax: '0.0000',
    carried_in_tax: '100.0000',
    control_after_moves: '-100.0000',
    reported_1a: '0.0000',
    adjustment_1b: '100.0000',
    unexplained: '0.0000',
    moved: NOVEMBER.gst_reconciliation.moved,
  },
};

// T-0456 accounting review m1 (DL-1766): on the cash basis an unpaid invoice's GST is in the
// control account but not yet in 1A, so it shows in the difference; the page says so.
const CASH_JANUARY = {
  ...PREPARED,
  from: '2027-01-01',
  to: '2027-01-31',
  basis: 'cash',
  as_at: '2027-02-15',
  held_on: '2027-02-15',
  labels: { ...LABELS, G1: '0.0000', '1A': '0.0000' },
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: TOTALS_ZERO,
  lodgement_warnings: [],
  carried_in: [],
  carried_in_total: TOTALS_ZERO,
  gst_reconciliation: {
    // A cash final invoice with GST 580.00 issued this month and not yet paid.
    gst_control: '580.0000',
    excluded_tax: '0.0000',
    carried_in_tax: '0.0000',
    control_after_moves: '580.0000',
    reported_1a: '0.0000',
    adjustment_1b: '0.0000',
    unexplained: '-580.0000',
    moved: [],
  },
};

// T-0499 (SS-PLAT-548, ADR-0146 Proposed): accruals until September, cash from 1 October; an
// invoice of 1,375.00 (GST 125.00) and a bill of 2,750.00 (GST 250.00) dated in September and open
// at the change. The page names them and the form needs the preparer's statement.
const BASIS_OCTOBER = {
  ...PREPARED,
  basis: 'cash',
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: TOTALS_ZERO,
  lodgement_warnings: [],
  basis_change: { effective_from: '2026-10-01', from_basis: 'accrual', to_basis: 'cash' },
  basis_change_items: [
    {
      entry_id: id(0x4991),
      entry_no: 'INV-000123',
      source_type: 'ar_invoice',
      entry_date: '2026-09-05',
      party_id: ACME,
      entry_basis: 'accrual',
      effect: 'reported_again',
      original_gross: '1375.0000',
      open_at_change: '825.0000',
      gst_open_at_change: { '1A': '75.0000', '1B': '0.0000' },
      settled_in_period: { G1: '825.0000', '1A': '75.0000', '1B': '0.0000' },
    },
    {
      entry_id: id(0x4992),
      entry_no: 'BILL-000045',
      source_type: 'ap_bill',
      entry_date: '2026-09-03',
      party_id: ACME,
      entry_basis: 'accrual',
      effect: 'reported_again',
      original_gross: '-2750.0000',
      open_at_change: '-2750.0000',
      gst_open_at_change: { '1A': '0.0000', '1B': '250.0000' },
      settled_in_period: { G1: '0.0000', '1A': '0.0000', '1B': '0.0000' },
    },
  ],
};

interface Fake {
  errors: string[];
  calls: string[];
  posts: { key: string | null; body: unknown }[];
  lodged: boolean;
  clean: boolean;
  basisChange: boolean;
}

async function fakeApi(page: Page, who: keyof typeof ME): Promise<Fake> {
  const f: Fake = {
    errors: [],
    calls: [],
    posts: [],
    lodged: false,
    clean: false,
    basisChange: false,
  };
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
        if (url.searchParams.get('from') === '2026-11-01') return send(route, 200, NOVEMBER);
        if (url.searchParams.get('from') === '2026-12-01') return send(route, 200, ATO_DECEMBER);
        if (url.searchParams.get('from') === '2027-01-01') return send(route, 200, CASH_JANUARY);
        if (url.searchParams.get('from') === '2026-10-01' && who === 'accountant' && f.basisChange)
          return send(route, 200, BASIS_OCTOBER);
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

const amounts = (scope: ReturnType<Page['getByRole']>) =>
  scope
    .locator('[data-amount]')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-amount')));

const URL_OCT = '/reports/bas?from=2026-10-01&to=2026-10-31';
const URL_NOV = '/reports/bas?from=2026-11-01&to=2026-11-30';

for (const width of [1440, 390]) {
  test(`SS-PLAT-437 November lists the decrease carried in from the lodged October BAS, with the reconciliation @ ${String(width)} [T-0427]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_NOV, width);
    const carried = page.getByRole('table', { name: 'Decreases carried in' });
    await expect(carried.locator('tbody tr')).toHaveCount(1);
    const row = carried.locator('tbody tr').first();
    await expect(row).toContainText('BAS-1');
    await expect(row).toContainText('Contract variation');
    await expect(row).toContainText('1 Oct 2026 to 31 Oct 2026, lodged 21 Nov 2026');
    expect(await amounts(carried)).toEqual(['1000.00', '100.00']);
    await expect(page.getByRole('region', { name: 'Adjustment notes not held' })).toHaveCount(0);

    const recon = page.getByRole('table', { name: 'GST reconciliation' });
    expect(await amounts(recon)).toEqual(['900.00', '0.00', '100.00', '800.00', '800.00', '0.00']);
    await expect(
      recon.getByRole('row', { name: /Less: GST of decreases carried in/ }),
    ).toContainText('100.00');
    const moved = page.getByRole('region', { name: 'GST reconciliation' }).getByRole('listitem');
    await expect(moved).toHaveCount(1);
    await expect(moved.first()).toContainText('Carried in: BAS-1');
    await expect(moved.first()).toContainText('from the BAS for 1 Oct 2026 to 31 Oct 2026');
    await expect(carried.getByRole('link', { name: 'BAS-1' })).toHaveAttribute(
      'href',
      `/reports/gl-detail?from=2026-10-20&to=2026-10-20&party_id=${ACME}`,
    );
    await assertPage(page, width);
    await evidence('SS-PLAT-437', `bas-r6-carried-in-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-439 October shows the decrease left out and the reconciliation of GST collected to 1A @ ${String(width)} [T-0427]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_OCT, width);
    const warning = page.getByRole('region', { name: 'Adjustment notes not held' });
    await expect(warning).toContainText('the prepared figures leave it out');
    await expect(warning.getByText('GST left out of this BAS')).toBeVisible();
    await expect(page.getByRole('table', { name: 'Decreases carried in' })).toHaveCount(0);
    const recon = page.getByRole('table', { name: 'GST reconciliation' });
    expect(await amounts(recon)).toEqual(['800.00', '100.00', '0.00', '900.00', '900.00', '0.00']);
    const moved = page.getByRole('region', { name: 'GST reconciliation' }).getByRole('listitem');
    await expect(moved.first()).toContainText('Left out: BAS-1');
    await assertPage(page, width);
    await evidence('SS-PLAT-439', `bas-r6-reconciliation-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test.describe('T-0456', () => {
  test.use({ evidenceTaskId: 'T-0456' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-541 under the ATO adjustment setting the carried 1B decrease reconciles with no unexplained difference @ ${String(width)} [T-0456]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'accountant');
      await open(page, '/reports/bas?from=2026-12-01&to=2026-12-31', width);
      const recon = page.getByRole('table', { name: 'GST reconciliation' });
      expect(await amounts(recon)).toEqual([
        '0.00',
        '0.00',
        '100.00',
        '-100.00',
        '0.00',
        '100.00',
        '0.00',
      ]);
      await expect(
        recon.getByRole('row', {
          name: /Less: decreasing adjustments of GST collected reported at 1B/,
        }),
      ).toContainText('100.00');
      await expect(
        recon.getByRole('row', { name: /Difference not explained by the moved decreases/ }),
      ).toContainText('0.00');
      await expect(page.getByRole('region', { name: 'GST reconciliation' })).toContainText(
        'deducted from 1A before the difference',
      );
      await assertPage(page, width);
      await evidence('SS-PLAT-541', `bas-ato-adjustment-reconciliation-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }

  for (const width of [1440, 390]) {
    test(`SS-PLAT-541 on the cash basis the page explains that unpaid invoices show in the difference @ ${String(width)} [T-0456]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'accountant');
      await open(page, '/reports/bas?from=2027-01-01&to=2027-01-31', width);
      const region = page.getByRole('region', { name: 'GST reconciliation' });
      await expect(region).toContainText('On the cash basis the GST collected account includes');
      await expect(region).toContainText('GST on invoices not yet paid');
      await expect(
        region.getByRole('row', {
          name: /Less: decreasing adjustments of GST collected reported at 1B/,
        }),
      ).toHaveCount(0);
      await assertPage(page, width);
      await evidence('SS-PLAT-541', `bas-cash-reconciliation-note-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }
});

test.describe('T-0499', () => {
  test.use({ evidenceTaskId: 'T-0499' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-548 after a change of GST basis the page names the documents open at it and the lodgement needs the preparer's statement @ ${String(width)} [T-0499]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'accountant');
      f.basisChange = true;
      await open(page, URL_OCT, width);
      const region = page.getByRole('region', { name: 'Change of GST basis' });
      await expect(region).toContainText('changed from accruals to cash on 1 Oct 2026');
      await expect(region).toContainText(
        'Their GST was reported in full on the accruals basis, and the figures below count again',
      );
      const table = region.getByRole('table', {
        name: 'Documents open at the change of GST basis',
      });
      await expect(table.locator('tbody tr')).toHaveCount(2);
      await expect(table.locator('tbody tr').first()).toContainText('Invoice INV-000123');
      expect(await amounts(table)).toEqual([
        '825.00',
        '75.00',
        '75.00',
        '-2750.00',
        '250.00',
        '0.00',
      ]);
      const statement = page.getByRole('checkbox', {
        name: 'I adjusted the figures I lodged for the documents listed under Change of GST basis',
      });
      await expect(statement).not.toBeChecked();
      await page.getByLabel('Lodged on').fill('2026-11-20');
      await page.getByRole('button', { name: 'Record lodgement' }).click();
      expect(f.posts).toEqual([]); // the statement is required
      await assertPage(page, width);
      await evidence('SS-PLAT-548', `bas-basis-change-warning-${String(width)}`);
      await statement.check();
      await page.getByRole('button', { name: 'Record lodgement' }).click();
      await expect.poll(() => f.posts.length).toBe(1);
      expect(f.posts[0]?.body).toMatchObject({
        lodged_on: '2026-11-20',
        basis_change_adjusted: true,
      });
      expect(f.errors).toEqual([]);
    });
  }
});
