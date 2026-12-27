/**
 * SS-PLAT-566 — the BAS preparation screen lists the decreases of earlier periods still waiting for
 * an adjustment note, with their period (T-0460, RQ-0267, DL-1791). The API is faked with
 * `page.route` using the response shapes of apps/api BasController, asserted by
 * apps/api/src/tax/bas-waiting.db.test.ts; the same screen through the real API is
 * apps/api/src/tax/bas-waiting-browser.db.test.ts.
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
const CO = id(0x4601);
const ACME = id(0x4602);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0460', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

const ME = { user_id: id(0x4611), display_name: 'Priya Natarajan', role: 'accountant' as const };
const ZERO = { decrease_net: '0.0000', decrease_tax: '0.0000', decrease_gross: '0.0000' };
const LABELS = Object.fromEntries(
  ['G1', 'G2', 'G3', 'G4', 'G7', 'G10', 'G11', 'G13', 'G14', 'G18', '1A', '1B', 'W1', 'W2'].map(
    (l) => [l, '0.0000'],
  ),
);

const decrease = (n: number, reference: string, entryDate: string, tax = '75.0100') => ({
  source_type: 'single_supply_variation',
  source_id: id(0x4620 + n),
  contract_id: id(0x4630 + n),
  reference,
  party_id: ACME,
  document_date: entryDate,
  entry_id: id(0x4640 + n),
  entry_date: entryDate,
  decrease_net: tax === '75.0100' ? '750.1000' : '1000.0000',
  decrease_tax: tax,
});

const W1 = {
  ...decrease(1, 'W-1', '2026-09-20'),
  period_from: '2026-09-01',
  period_to: '2026-09-30',
  lodged_on: '2026-10-21',
  claimed_at: 'g1_1a',
  note_no: null,
  note_issued_on: null,
};
const W2 = {
  ...decrease(2, 'W-2', '2026-10-20'),
  period_from: '2026-10-01',
  period_to: '2026-10-31',
  lodged_on: null,
  claimed_at: 'g1_1a',
  note_no: null,
  note_issued_on: null,
};
const A1 = {
  ...decrease(3, 'A-1', '2026-09-25', '100.0000'),
  period_from: '2026-09-01',
  period_to: '2026-09-30',
  lodged_on: '2026-10-21',
  claimed_at: '1b',
  note_no: null,
  note_issued_on: null,
};

const base = (from: string, to: string) => ({
  company_id: CO,
  from,
  to,
  basis: 'accrual',
  bas_frequency: 'monthly',
  as_at: '2026-12-05',
  held_on: '2026-12-05',
  labels: LABELS,
  lodgement: null,
  missing_adjustment_notes: [],
  missing_adjustment_notes_total: ZERO,
  claimed_before_note_held: [],
  lodgement_warnings: [],
  carried_in: [],
  carried_in_total: ZERO,
  gst_reconciliation: {
    gst_control: '0.0000',
    excluded_tax: '0.0000',
    carried_in_tax: '0.0000',
    control_after_moves: '0.0000',
    reported_1a: '0.0000',
    adjustment_1b: '0.0000',
    unexplained: '0.0000',
    moved: [],
  },
  snapshot: null,
  confirmation_candidates: [],
  lodged_bas_warnings: [],
  waiting_for_notes: [],
  waiting_for_notes_total: ZERO,
  waiting_notice: null,
});

/** November, not lodged: a recorded and an unrecorded earlier period, and a 1B decrease. */
const NOVEMBER = {
  ...base('2026-11-01', '2026-11-30'),
  waiting_for_notes: [W1, A1, W2],
  waiting_for_notes_total: {
    decrease_net: '2500.2000',
    decrease_tax: '250.0200',
    decrease_gross: '2750.2200',
  },
};

/** November once lodged on 10 December, with W-1's note recorded after that. */
const NOVEMBER_LODGED = {
  ...NOVEMBER,
  held_on: '2026-12-10',
  lodgement: {
    lodgement_id: id(0x4650),
    company_id: CO,
    from: '2026-11-01',
    to: '2026-11-30',
    lodged_on: '2026-12-10',
    reference: null,
    recorded_by: ME.user_id,
    recorded_at: '2026-12-10T03:00:00.000000Z',
    replayed: false,
  },
  waiting_for_notes: [{ ...W1, note_no: 'AN-000004', note_issued_on: '2026-12-12' }],
  waiting_for_notes_total: {
    decrease_net: '750.1000',
    decrease_tax: '75.0100',
    decrease_gross: '825.1100',
  },
};

const CASH_NOTICE =
  'On the cash basis, holding a refund or other decrease back until its adjustment note is held is the conservative reading of the law, not a confirmed rule (RQ-0262). Confirm it with a registered tax agent before you rely on this list.';

/** Cash basis: a refund waiting, with the notice. */
const CASH = {
  ...base('2026-12-01', '2026-12-31'),
  basis: 'cash',
  waiting_for_notes: [
    {
      ...decrease(4, 'C-1', '2026-10-20', '200.0000'),
      source_type: 'single_supply_refund',
      decrease_net: '2000.0000',
      period_from: '2026-10-01',
      period_to: '2026-10-31',
      lodged_on: '2026-11-21',
      claimed_at: 'g1_1a',
      note_no: null,
      note_issued_on: null,
    },
  ],
  waiting_for_notes_total: {
    decrease_net: '2000.0000',
    decrease_tax: '200.0000',
    decrease_gross: '2200.0000',
  },
  waiting_notice: CASH_NOTICE,
};

async function fakeApi(page: Page, answer: Record<string, unknown>): Promise<{ errors: string[] }> {
  const f = { errors: [] as string[] };
  page.on('console', (m) => {
    if (m.type() === 'error') f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const perms: readonly string[] = ROLE_TEMPLATES[ME.role].permissions;
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route: Route) => {
      const path = new URL(route.request().url()).pathname;
      const send = (status: number, body: unknown) => route.fulfill({ status, json: body });
      if (path === '/auth/me')
        return send(200, {
          tenant_id: 't-harbour',
          user_id: ME.user_id,
          display_name: ME.display_name,
        });
      if (path === '/auth/me/access') return send(200, { roles: [ME.role], permissions: perms });
      if (path === '/companies')
        return send(200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === '/tax/bas/single-supply') return send(200, answer);
      return send(404, { error: 'not_found' });
    },
  );
  return f;
}

const waiting = (page: Page) =>
  page.getByRole('table', { name: 'Earlier decreases still waiting for an adjustment note' });

for (const width of [1440, 390]) {
  test(`SS-PLAT-566 November lists earlier decreases waiting for their note, recorded and unrecorded periods, G1/1A and 1B @ ${String(width)} [T-0460]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, NOVEMBER);
    await open(page, '/reports/bas?from=2026-11-01&to=2026-11-30', width);
    const region = page.getByRole('region', {
      name: 'Earlier decreases still waiting for an adjustment note',
    });
    await expect(region).toContainText('3 decreases from earlier periods have no adjustment note');
    await expect(region).toContainText('250.02');
    const rows = waiting(page).locator('tbody tr');
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText('W-1');
    await expect(rows.nth(0)).toContainText('1 Sept 2026 to 30 Sept 2026, lodged 21 Oct 2026');
    await expect(rows.nth(0)).toContainText('G1 and 1A');
    await expect(rows.nth(1)).toContainText('A-1');
    await expect(rows.nth(1)).toContainText('1B, as an adjustment of GST on sales (G1 unchanged)');
    await expect(rows.nth(2)).toContainText('1 Oct 2026 to 31 Oct 2026, no lodgement record');
    await expect(waiting(page).getByRole('link', { name: 'W-1' })).toHaveAttribute(
      'href',
      `/reports/gl-detail?from=2026-09-20&to=2026-09-20&party_id=${ACME}`,
    );
    await expect(page.getByText(/registered tax agent/)).toHaveCount(0);
    await expect(
      page.getByText(
        'Decreases from earlier periods still wait for their note: see the list below.',
        {
          exact: false,
        },
      ),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-566', `bas-waiting-notes-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-566 on the cash basis the list carries the notice to confirm the rule with a registered tax agent @ ${String(width)} [T-0460]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, CASH);
    await open(page, '/reports/bas?from=2026-12-01&to=2026-12-31', width);
    await expect(waiting(page).locator('tbody tr')).toHaveCount(1);
    await expect(waiting(page)).toContainText('Contract refund');
    await expect(page.getByText(CASH_NOTICE)).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-566', `bas-waiting-notes-cash-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-566 a lodged BAS keeps its list: a note recorded after the lodgement is shown and counts from the next BAS @ 1440 [T-0460]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, NOVEMBER_LODGED);
  await open(page, '/reports/bas?from=2026-11-01&to=2026-11-30', 1440);
  const row = waiting(page).locator('tbody tr');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(
    'Note AN-000004 issued 12 Dec 2026, recorded after this BAS was lodged: it counts from the next BAS.',
  );
  await assertPage(page, 1440);
  await evidence('SS-PLAT-566', 'bas-waiting-notes-lodged-note-1440');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-566 with nothing waiting the section is not shown @ 1440 [T-0460]', async ({
  page,
}) => {
  const f = await fakeApi(page, base('2026-11-01', '2026-11-30'));
  await open(page, '/reports/bas?from=2026-11-01&to=2026-11-30', 1440);
  await expect(page.getByRole('heading', { name: 'Labels' })).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
  expect(f.errors).toEqual([]);
});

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
