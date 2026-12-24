/**
 * SS-PLAT-468..471, 476..478 — the BAS preparation screen after the T-0457 reviews (accounting
 * review 1: C1, C2, M3, M5, m3; ADR-0140 amendment A5, DL-1663..DL-1665; accounting re-review 2:
 * R1, R2, r2, ADR-0140 A6, DL-1672): uncovered days that do not line up with the frequency setting
 * are named and linked as exact ranges; a double claim recorded in the wrong order asks the
 * preparer to check the BAS as lodged; a confirmed BAS that claimed a decrease before its note was
 * held never says every note was held. The warnings about periods without
 * a lodgement record name and link those periods; the lodgement form says the preparation is stored
 * permanently; a lodged BAS says its stored figures are LedgerForce's preparation when the record
 * was made, and flags a record made after the lodgement day; two warnings of the same kind about
 * the same period both show. The API is faked with `page.route` using the response shapes of
 * apps/api BasController (asserted by apps/api/src/tax/bas.db.test.ts, SS-PLAT-474).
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

const AUG_LODGEMENT = lodgement(0x4583, '2026-08-01', '2026-08-31', '2026-09-21');
const DECREASE_2 = { ...DECREASE, source_id: id(0x4206), entry_id: id(0x4207), reference: 'BAS-8' };
const AUG = { from: '2026-08-01', to: '2026-08-31' };

/** September, not lodged: a July decrease carried past August, and an August decrease. */
const SEPTEMBER = {
  ...base('2026-09-01', '2026-09-30'),
  carried_in: [
    {
      ...DECREASE,
      entry_date: '2026-07-20',
      document_date: '2026-07-20',
      source_from: '2026-07-01',
      source_to: '2026-07-31',
      source_lodged_on: '2026-08-21',
    },
  ],
  carried_in_total: TOTALS,
  lodged_bas_warnings: [
    {
      code: 'CARRIED_PAST_UNRECORDED_PERIOD',
      message:
        '1 decrease with GST over $75.00 carried into this BAS (BAS-7 (2026-07-20, GST $75.01)) was left out of an earlier BAS, and no lodgement record covers the days 2026-08-01..2026-08-31 in between. If a BAS covering any of those days was lodged, it may already have been claimed there: record that lodgement before you lodge this BAS. Claiming it twice underpays GST (a debit error).',
      from: null,
      to: null,
      decreases: [{ ...DECREASE, entry_date: '2026-07-20', document_date: '2026-07-20' }],
      periods: [AUG],
      ...TOTALS,
    },
    {
      code: 'EARLIER_PERIOD_NOT_LODGED',
      message:
        '1 decrease with GST over $75.00 is in an earlier period with no lodgement record: 2026-08-01..2026-08-31 (1 decrease, GST $75.01) — BAS-8 (2026-08-20, GST $75.01). If the BAS for that period was lodged, record the lodgement: until then LedgerForce cannot tell whether it was claimed or left out, and nothing carries it forward (a decrease never claimed overpays GST).',
      from: null,
      to: null,
      decreases: [DECREASE_2],
      periods: [AUG],
      ...TOTALS,
    },
  ],
};

/** August, recorded on 21 Dec although lodged on 21 Sep; two attribution warnings about October. */
const AUGUST = {
  ...base('2026-08-01', '2026-08-31'),
  held_on: '2026-09-21',
  lodgement: AUG_LODGEMENT,
  snapshot: {
    snapshot_id: id(0x4593),
    lodgement_id: AUG_LODGEMENT.lodgement_id,
    origin: 'at_lodgement',
    labels: LABELS,
    decreases: [],
    recorded_by: ME.accountant.user_id,
    recorded_at: '2026-12-21T03:00:00.000000Z',
    recorded_on: '2026-12-21',
  },
  lodged_bas_warnings: [
    {
      code: 'LODGED_ATTRIBUTION_DIFFERS',
      message:
        '1 decrease with GST over $75.00 (BAS-7 (2026-08-20, GST $75.01)) was left out of this BAS; the law attributes it to the BAS for 2026-10-01..2026-10-31, which by its lodgement record did not claim it (a credit error); the later BAS for 2026-11-01..2026-11-30 claimed it and corrects it. Nothing to correct: no further action except records.',
      from: '2026-10-01',
      to: '2026-10-31',
      decreases: [DECREASE],
      periods: [],
      ...TOTALS,
    },
    {
      code: 'LODGED_ATTRIBUTION_DIFFERS',
      message:
        '1 decrease with GST over $75.00 (BAS-8 (2026-08-20, GST $75.01)) was left out of this BAS; the law attributes it to the BAS for 2026-10-01..2026-10-31, and no lodgement record shows a claim of it.',
      from: '2026-10-01',
      to: '2026-10-31',
      decreases: [DECREASE_2],
      periods: [],
      ...TOTALS,
    },
  ],
};

const OCT_LODGEMENT = lodgement(0x4584, '2026-10-01', '2026-10-31', '2026-11-21');
const DECREASE_3 = {
  ...DECREASE,
  source_id: id(0x4208),
  entry_id: id(0x4209),
  reference: 'BAS-9',
  document_date: '2026-10-12',
  entry_date: '2026-10-12',
};

/**
 * October, confirmed by the preparer: it claimed BAS-9 before the note was held (r2), and a July
 * decrease it was recorded after November claimed (R2). November–December had a quarterly setting
 * and the BAS is prepared for 15 Dec–31 Dec in the R1 fixture below.
 */
const OCTOBER = {
  ...base('2026-10-01', '2026-10-31'),
  held_on: '2026-11-21',
  lodgement: OCT_LODGEMENT,
  snapshot: {
    snapshot_id: id(0x4594),
    lodgement_id: OCT_LODGEMENT.lodgement_id,
    origin: 'preparer_confirmed',
    labels: null,
    decreases: [
      {
        source_type: DECREASE_3.source_type,
        source_id: DECREASE_3.source_id,
        treatment: 'claimed_in_period',
      },
    ],
    recorded_by: ME.accountant.user_id,
    recorded_at: '2026-12-21T03:00:00.000000Z',
    recorded_on: '2026-12-21',
  },
  claimed_before_note_held: [DECREASE_3],
  lodged_bas_warnings: [
    {
      code: 'LODGED_ATTRIBUTION_DIFFERS',
      message:
        '1 decrease with GST over $75.00 (BAS-9 (2026-10-12, GST $75.01)) was claimed in this BAS before the adjustment note was held (GST Act s 29-20(3)): no BAS lodged so far held the note. Under the ATO’s correcting GST errors rules, a decrease claimed in a BAS it did not belong to is a debit error.',
      from: '2026-10-01',
      to: '2026-10-31',
      decreases: [DECREASE_3],
      periods: [],
      ...TOTALS,
    },
    {
      code: 'LODGED_ATTRIBUTION_DIFFERS',
      message:
        '1 decrease with GST over $75.00 (BAS-7 (2026-07-20, GST $75.01)) was attributable to this BAS (the first lodged while the adjustment note was held), and the later BAS for 2026-11-01..2026-11-30 claimed it. LedgerForce has no record of a claim of it in this BAS, but cannot rely on that: this BAS was recorded as lodged after the BAS for 2026-11-01..2026-11-30 claimed it. Check this BAS as lodged: a decrease claimed in two BASs underpays GST (a debit error).',
      from: '2026-11-01',
      to: '2026-11-30',
      decreases: [{ ...DECREASE, entry_date: '2026-07-20', document_date: '2026-07-20' }],
      periods: [],
      ...TOTALS,
    },
  ],
};

/** 15–31 December under a quarterly setting: the carried decrease names 1 Nov–14 Dec (R1). */
/**
 * July to September prepared on 23 December after July was recorded (S2), carrying a decrease while
 * October and November have no lodgement record (S1). Response shape of re-review 3.
 */
const QUARTER_AFTER_JULY = {
  ...base('2026-07-01', '2026-09-30'),
  bas_frequency: 'quarterly',
  carried_in: [],
  lodged_bas_warnings: [
    {
      code: 'LATER_PERIOD_NOT_RECORDED',
      message:
        '1 decrease with GST over $75.00 carried into this BAS (BAS-7 (2026-08-20, GST $75.01)) is claimed here, and no lodgement record covers the days 2026-10-01..2026-11-30 after it. If a BAS covering any of those days was lodged, it may already have claimed it: record that lodgement before you lodge this BAS. Claiming it twice underpays GST (a debit error); if it was claimed there, leave it out here.',
      from: null,
      to: null,
      decreases: [DECREASE],
      periods: [{ from: '2026-10-01', to: '2026-11-30' }],
      ...TOTALS,
    },
    {
      code: 'PERIOD_OVERLAPS_LODGEMENT',
      message:
        'The days 2026-07-01..2026-07-31 of this BAS are already in the BAS for 2026-07-01..2026-07-31, recorded as lodged on 2026-08-21: everything dated on those days was reported there. Lodging this BAS as well reports it twice. Prepare the BAS for days no lodgement record covers instead.',
      from: '2026-07-01',
      to: '2026-07-31',
      decreases: [],
      periods: [{ from: '2026-07-01', to: '2026-07-31' }],
      ...NIL,
    },
  ],
};

/**
 * September prepared after July and August were recorded in one batch on 23 December (re-review 4
 * T1): August is stored as claiming the July decrease, which rests on July's late record.
 */
const SEPTEMBER_AFTER_BATCH = {
  ...base('2026-11-01', '2026-11-30'),
  carried_in: [],
  lodged_bas_warnings: [
    {
      code: 'STORED_CLAIM_AFTER_LODGEMENT_DAY',
      message:
        'GST of $75.01 may never have been claimed (GST overpaid, a credit error). It is for the BAS-7 decrease of 20 Jul 2026. Check the BAS for August 2026 as lodged. If neither that BAS nor any other has claimed this decrease, add $75.01 to 1B on this BAS and keep a note. Claim it once only. Why: the BAS for August 2026 was lodged on 21 Sep 2026 and recorded on 23 Dec 2026. It is stored as claiming this decrease, but LedgerForce would not have claimed it on the lodgement day, because the BAS for July 2026 was not recorded until 23 Dec 2026.',
      from: '2026-08-01',
      to: '2026-08-31',
      decreases: [{ ...DECREASE, entry_date: '2026-07-20' }],
      periods: [],
      ...TOTALS,
    },
  ],
};

/**
 * June prepared late (T-0488, re-review 5 U1): July is stored as claiming the May decrease, which
 * rests on May's late record. June lies between the two: not claimed here either way.
 */
const JUNE_BETWEEN = {
  ...base('2026-06-01', '2026-06-30'),
  carried_in: [],
  lodged_bas_warnings: [
    {
      code: 'STORED_CLAIM_AFTER_LODGEMENT_DAY',
      message:
        'GST of $75.01 may never have been claimed (GST overpaid, a credit error). It is for the BAS-7 decrease of 20 May 2026. It is not claimed in this BAS either way. Check the BAS for July 2026 as lodged. If neither that BAS nor any other has claimed this decrease, add $75.01 to 1B on a BAS for a later period than July 2026 and keep a note. Claim it once only. Why: the BAS for July 2026 was lodged on 21 Aug 2026 and recorded on 23 Dec 2026. It is stored as claiming this decrease, but LedgerForce would not have claimed it on the lodgement day, because the BAS for May 2026 was not recorded until 23 Dec 2026.',
      from: '2026-07-01',
      to: '2026-07-31',
      decreases: [{ ...DECREASE, entry_date: '2026-05-20' }],
      periods: [],
      ...TOTALS,
    },
  ],
};

const LATE_DECEMBER = {
  ...base('2026-12-15', '2026-12-31'),
  bas_frequency: 'quarterly',
  carried_in: [
    {
      ...DECREASE,
      source_from: '2026-10-01',
      source_to: '2026-10-31',
      source_lodged_on: '2026-11-21',
    },
  ],
  carried_in_total: TOTALS,
  lodged_bas_warnings: [
    {
      code: 'CARRIED_PAST_UNRECORDED_PERIOD',
      message:
        '1 decrease with GST over $75.00 carried into this BAS (BAS-7 (2026-08-20, GST $75.01)) was left out of an earlier BAS, and no lodgement record covers the days 2026-11-01..2026-12-14 in between. If a BAS covering any of those days was lodged, it may already have been claimed there: record that lodgement before you lodge this BAS. Claiming it twice underpays GST (a debit error).',
      from: null,
      to: null,
      decreases: [DECREASE],
      periods: [{ from: '2026-11-01', to: '2026-12-14' }],
      ...TOTALS,
    },
  ],
};

async function fakeApi(page: Page, who: keyof typeof ME): Promise<{ errors: string[] }> {
  const f = { errors: [] as string[] };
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
      const url = new URL(route.request().url());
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
        if (url.searchParams.get('from') === '2026-08-01') return send(route, 200, AUGUST);
        if (url.searchParams.get('from') === '2026-10-01') return send(route, 200, OCTOBER);
        if (url.searchParams.get('from') === '2026-12-15') return send(route, 200, LATE_DECEMBER);
        if (url.searchParams.get('from') === '2026-11-01')
          return send(route, 200, SEPTEMBER_AFTER_BATCH);
        if (url.searchParams.get('from') === '2026-06-01') return send(route, 200, JUNE_BETWEEN);
        if (
          url.searchParams.get('from') === '2026-07-01' &&
          url.searchParams.get('to') === '2026-09-30'
        )
          return send(route, 200, QUARTER_AFTER_JULY);
        return send(route, 200, SEPTEMBER);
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

const URL_SEP = '/reports/bas?from=2026-09-01&to=2026-09-30';
const URL_AUG = '/reports/bas?from=2026-08-01&to=2026-08-31';
const URL_OCT = '/reports/bas?from=2026-10-01&to=2026-10-31';
const URL_LATE_DEC = '/reports/bas?from=2026-12-15&to=2026-12-31';
const URL_Q3 = '/reports/bas?from=2026-07-01&to=2026-09-30';
const URL_NOV = '/reports/bas?from=2026-11-01&to=2026-11-30';
const URL_JUN = '/reports/bas?from=2026-06-01&to=2026-06-30';

for (const width of [1440, 390]) {
  test(`SS-PLAT-468 SS-PLAT-469 September names and links August, the period without a lodgement record @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_SEP, width);
    const carried = page.getByRole('region', {
      name: 'Carried past a period without a lodgement record',
    });
    await expect(carried).toContainText('may already have been claimed there');
    await expect(
      carried.getByRole('link', { name: 'BAS for 1 Aug 2026 to 31 Aug 2026' }),
    ).toHaveAttribute('href', '/reports/bas?from=2026-08-01&to=2026-08-31');
    const earlier = page.getByRole('region', { name: 'Earlier period without a lodgement record' });
    await expect(earlier).toContainText('record the lodgement');
    await expect(
      earlier.getByRole('link', { name: 'BAS for 1 Aug 2026 to 31 Aug 2026' }),
    ).toBeVisible();
    await expect(page.getByText('Decreases from other periods need attention')).toBeVisible();
    const form = page.getByRole('form', { name: 'Record the lodgement' });
    await expect(form).toHaveAccessibleDescription(
      /stores LedgerForce’s preparation of this period/,
    );
    await assertPage(page, width);
    await evidence('SS-PLAT-468', `bas-unrecorded-periods-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-471 a lodged August says its figures are a preparation, flags the late record and shows both warnings @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_AUG, width);
    await expect(
      page.getByText(
        'These are the figures LedgerForce prepared when the lodgement was recorded on 21 Dec 2026',
      ),
    ).toBeVisible();
    await expect(page.getByText('may differ from what was lodged')).toBeVisible();
    await expect(page.getByText('recorded after the lodgement day')).toBeVisible();
    const ws = page.getByRole('region', { name: 'Lodged BAS: attribution differs' });
    await expect(ws).toHaveCount(2);
    await expect(ws.first()).toContainText('no further action except records');
    await expect(ws.nth(1)).toContainText('BAS-8');
    await assertPage(page, width);
    await evidence('SS-PLAT-471', `bas-lodged-stored-preparation-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-476 a BAS range that does not line up with the quarterly setting names and links the exact uncovered days @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_LATE_DEC, width);
    const carried = page.getByRole('region', {
      name: 'Carried past a period without a lodgement record',
    });
    await expect(carried).toContainText(
      'no lodgement record covers the days 2026-11-01..2026-12-14',
    );
    await expect(
      carried.getByRole('link', { name: 'BAS for 1 Nov 2026 to 14 Dec 2026' }),
    ).toHaveAttribute('href', '/reports/bas?from=2026-11-01&to=2026-12-14');
    await assertPage(page, width);
    await evidence('SS-PLAT-476', `bas-uncovered-days-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-477 SS-PLAT-478 a confirmed October asks to check it as lodged and never says every note was held @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_OCT, width);
    const ws = page.getByRole('region', { name: 'Lodged BAS: attribution differs' });
    await expect(ws).toHaveCount(2);
    await expect(ws.nth(1)).toContainText('Check this BAS as lodged');
    await expect(ws.nth(1)).not.toContainText('Nothing to correct');
    await expect(
      page.getByText(
        'Every decrease with GST over $75 in this period has its adjustment note held',
      ),
    ).toHaveCount(0);
    await expect(
      page.getByText(
        'The confirmed lodgement record says this BAS claimed 1 decrease with GST over $75 before its adjustment note was held',
      ),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-477', `bas-check-as-lodged-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-480 SS-PLAT-481 a quarter prepared after July was recorded names the overlap and the unrecorded later days @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_Q3, width);
    const later = page.getByRole('region', { name: 'Later period without a lodgement record' });
    await expect(later).toContainText('may already have claimed it');
    await expect(
      later.getByRole('link', { name: 'BAS for 1 Oct 2026 to 30 Nov 2026' }),
    ).toHaveAttribute('href', '/reports/bas?from=2026-10-01&to=2026-11-30');
    const overlap = page.getByRole('region', { name: 'Overlaps a recorded lodgement' });
    await expect(overlap).toContainText('reports it twice');
    await expect(
      overlap.getByRole('link', { name: 'BAS for 1 July 2026 to 31 July 2026' }).first(),
    ).toBeVisible();
    await expect(overlap).toContainText('Days of this BAS already in a recorded lodgement');
    await expect(overlap).not.toContainText('without a lodgement record');
    await assertPage(page, width);
    await evidence('SS-PLAT-480', `bas-later-and-overlap-${String(width)}`);
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-483 SS-PLAT-485 a BAS after a batch of late records names the stored claim; the page says what LedgerForce knows and what to do when the lodged figures differ @ ${String(width)} [T-0457]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, URL_NOV, width);
    const stale = page.getByRole('region', { name: 'Check a BAS that was recorded late' });
    // Text as amended by T-0488 (U3, U4).
    await expect(stale).toContainText('may never have been claimed (GST overpaid, a credit error)');
    await expect(stale).toContainText('BAS-7');
    await expect(
      stale.getByRole('link', { name: 'BAS for 1 Aug 2026 to 31 Aug 2026' }),
    ).toHaveAttribute('href', '/reports/bas?from=2026-08-01&to=2026-08-31');
    await expect(
      page.getByText(
        'LedgerForce knows only the lodgements recorded in it: a BAS lodged with the ATO but not recorded here is not part of these figures or warnings.',
      ),
    ).toBeVisible();
    const form = page.getByRole('form', { name: 'Record the lodgement' });
    await expect(form).toHaveAccessibleDescription(
      /If the BAS you lodged differs from these figures, still record it/,
    );
    await assertPage(page, width);
    await evidence('SS-PLAT-483', `bas-stored-claim-after-batch-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

/** T-0488 (accounting re-review 5 U1 to U4): filed under T-0488's evidence. */
test.describe('T-0488 BAS warnings', () => {
  test.use({ evidenceTaskId: 'T-0488' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-505 the recording form separates a lodged BAS that was wrong from one that was right, and says nothing about when to record @ ${String(width)} [T-0488]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'accountant');
      await open(page, URL_SEP, width);
      const form = page.getByRole('form', { name: 'Record the lodgement' });
      await expect(form).toHaveAccessibleDescription(
        /If the BAS you lodged differs from these figures, still record it, and enter the day you lodged it\./,
      );
      await expect(form).toHaveAccessibleDescription(
        /If the lodged BAS was wrong: correct it with the ATO in a later BAS or a revision\./,
      );
      await expect(form).toHaveAccessibleDescription(
        /If the lodged BAS was right: nothing needs correcting, but check each later BAS, because LedgerForce assumes the figures shown here\./,
      );
      await expect(form).not.toHaveAccessibleDescription(
        /correct the difference|on the day you lodge/,
      );
      await assertPage(page, width);
      await evidence('SS-PLAT-505', `bas-recording-form-${String(width)}`);
      expect(f.errors).toEqual([]);
    });

    test(`SS-PLAT-506 a BAS between the decrease and the BAS stored as claiming it says the GST at stake first and that it is not claimed here @ ${String(width)} [T-0488]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'accountant');
      await open(page, URL_JUN, width);
      const stale = page.getByRole('region', { name: 'Check a BAS that was recorded late' });
      await expect(stale).toContainText('GST of $75.01 may never have been claimed');
      await expect(stale).toContainText('It is for the BAS-7 decrease of 20 May 2026.');
      await expect(stale).toContainText('It is not claimed in this BAS either way.');
      // Review V1 (DL-1709), re-review 1 (DL-1742), re-review 2 X1, X2, X4 (DL-1747).
      await expect(stale).toContainText(
        'If neither that BAS nor any other has claimed this decrease, add $75.01 to 1B on a BAS for a later period than July 2026',
      );
      await expect(stale).toContainText('Claim it once only.');
      await expect(
        stale.getByRole('link', { name: 'BAS for 1 July 2026 to 31 July 2026' }),
      ).toHaveAttribute('href', '/reports/bas?from=2026-07-01&to=2026-07-31');
      await assertPage(page, width);
      await evidence('SS-PLAT-506', `bas-stored-claim-between-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }
});
