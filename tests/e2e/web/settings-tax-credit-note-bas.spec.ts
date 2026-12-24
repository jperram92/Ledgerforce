/**
 * SS-PLAT-305: the Tax settings screen (setup wizard step 3) offers how credit notes show on the
 * BAS (T-0298, ADR-0131, ADR-0124, GP-029, DL-1226, DL-1367). A Finance Admin follows step 3's
 * link, reads the two choices with GP-029's explanation, chooses the ATO adjustment from a quarter
 * start and saves it; on the cash basis the ATO adjustment is disabled and the choice moves to net
 * visibly; the API's 422 refusals are said in plain words; an Accountant sees the setting
 * read-only. Vite serves the app; the API is faked with `page.route` using the ADR-0131 shapes.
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
const CO = id(0x298c1);
const TODAY = '2026-12-07';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0298', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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
  fa: { user_id: id(0x2981), display_name: 'Fran Admin', role: 'finance_admin' as const },
  accountant: { user_id: id(0x2982), display_name: 'Ada Count', role: 'accountant' as const },
};

const TITLES = [
  'Company details',
  'Chart of accounts',
  'Tax codes',
  'Bank accounts',
  'Connect Salesforce',
  'Import from Salesforce',
  'Posting profiles',
  'Numbering and billing',
  'Opening balances',
  'Users, roles and approvals',
];

const CODES = [
  ['GST', 'GST on income and expenses', 'taxable', '0.10000000'],
  ['GST-ADJ', 'GST adjustments', 'adjustment', '0.10000000'],
  ['GST-FREE', 'GST-free', 'gst_free', '0.00000000'],
].map(([code, name, kind, rate]) => ({
  code,
  name,
  kind,
  rate,
  effective_from: '2000-07-01',
  effective_to: null,
  status: 'active',
}));

// T-0499 (SS-PLAT-548): accruals until December 2026; from January 2027 cash. An invoice of
// 1,375.00 (GST 125.00) and a bill of 2,750.00 (GST 250.00) are open at the change.
const BASIS_PREVIEW = {
  company_id: CO,
  change: { effective_from: '2027-01-01', from_basis: 'accrual', to_basis: 'cash' },
  items: [
    {
      entry_id: id(0x4995),
      entry_no: 'BILL-000045',
      source_type: 'ap_bill',
      entry_date: '2026-11-03',
      party_id: null,
      effect: 'reported_again',
      open_at_change: '-2750.0000',
      gst_open_at_change: { '1A': '0.0000', '1B': '250.0000' },
    },
    {
      entry_id: id(0x4996),
      entry_no: 'INV-000123',
      source_type: 'ar_invoice',
      entry_date: '2026-11-05',
      party_id: null,
      effect: 'reported_again',
      open_at_change: '1375.0000',
      gst_open_at_change: { '1A': '125.0000', '1B': '0.0000' },
    },
  ],
  gst_open_at_change: { '1A': '125.0000', '1B': '250.0000' },
};
const NO_CHANGE = {
  company_id: CO,
  change: null,
  items: [],
  gst_open_at_change: { '1A': '0.0000', '1B': '0.0000' },
};

interface Settings {
  effective_from: string;
  gst_basis: string;
  bas_frequency: string;
  credit_note_bas: string;
}

interface Fake {
  errors: string[];
  writes: { key: string | null; body: Record<string, unknown> }[];
  settings: Settings | null;
  refuse: { status: number; body: unknown } | null;
}

async function fakeApi(page: Page, who: keyof typeof ME, settings: Settings | null): Promise<Fake> {
  const f: Fake = { errors: [], writes: [], settings, refuse: null };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (400|403|404|422)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|setup)(\/|$)/.test(url.pathname),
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
        return send(route, 200, [{ id: CO, name: 'Harbour & Co', base_currency: 'AUD' }]);
      if (req.method() === 'GET') {
        if (path === '/setup/tax')
          return send(route, 200, {
            company_id: CO,
            as_of: TODAY,
            settings: f.settings,
            codes: CODES,
          });
        // T-0499: what a change of GST basis would affect.
        if (path === '/setup/tax/basis-change') {
          if (!perms.includes('settings.tax.manage'))
            return send(route, 403, { error: 'forbidden', permission: 'settings.tax.manage' });
          const toCash =
            url.searchParams.get('gst_basis') === 'cash' &&
            url.searchParams.get('effective_from') === '2027-01-01';
          return send(route, 200, toCash ? BASIS_PREVIEW : NO_CHANGE);
        }
        if (path === '/setup/wizard')
          return send(route, 200, {
            company_id: CO,
            as_of: TODAY,
            complete: false,
            steps: TITLES.map((title, i) => ({
              step: i + 1,
              title,
              status: 'not_started',
              locked: false,
              valid: true,
              missing: [],
              outcome: null,
              reason: null,
              completed_at: null,
              completed_by: null,
            })),
          });
        return send(route, 404, { error: 'not_found' });
      }
      const body = req.postDataJSON() as Record<string, unknown>;
      f.writes.push({ key: req.headers()['idempotency-key'] ?? null, body });
      if (!perms.includes('settings.tax.manage'))
        return send(route, 403, { error: 'forbidden', permission: 'settings.tax.manage' });
      if (path === '/setup/tax' && req.method() === 'PUT') {
        if (f.refuse) {
          const r = f.refuse;
          f.refuse = null;
          return send(route, r.status, r.body);
        }
        f.settings = {
          effective_from: String(body['effective_from']),
          gst_basis: String(body['gst_basis']),
          bas_frequency: String(body['bas_frequency']),
          credit_note_bas: String(body['credit_note_bas']),
        };
        return send(route, 200, { settings: f.settings, changed: true });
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
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(1);
  if (width < 600) {
    const box = await page.locator('main h1').boundingBox();
    expect(box?.x).toBe(16);
  }
}

const QUARTERLY_NET: Settings = {
  effective_from: '2026-07-01',
  gst_basis: 'accrual',
  bas_frequency: 'quarterly',
  credit_note_bas: 'net',
};

const cnbGroup = (page: Page) =>
  page.getByRole('group', { name: 'How credit notes show on the BAS' });

for (const width of [1440, 390]) {
  test(`SS-PLAT-305: the Finance Admin follows step 3's link and chooses the ATO adjustment for credit notes from a quarter start @ ${String(width)} [T-0298]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa', QUARTERLY_NET);
    await open(page, '/settings/setup', width);
    await page.getByRole('link', { name: 'Tax settings' }).first().click();
    await expect(page).toHaveURL(/\/settings\/tax$/);
    await expect(
      page.getByText(
        'Credit notes: netted against sales (G1 and 1A) in the BAS period they are issued.',
      ),
    ).toBeVisible();
    const group = cnbGroup(page);
    await expect(group.getByRole('radio', { name: /^Net against sales/ })).toBeChecked();
    await expect(group.getByRole('radio', { name: /^Net against sales/ })).toHaveAccessibleName(
      /as Xero and QuickBooks do/,
    );
    await expect(group.getByRole('radio', { name: /^ATO adjustment/ })).toHaveAccessibleName(
      /1B \(worksheet G18\); G1 is not changed/,
    );
    await expect(group).toContainText(
      'A change to this choice must start a BAS quarter: 1 July, 1 October, 1 January or 1 April.',
    );
    await assertPage(page, width);
    await evidence('SS-PLAT-305', `credit-note-choice-${String(width)}`);

    await group.getByRole('radio', { name: /^ATO adjustment/ }).check();
    await page.getByLabel('Applies from').fill('2026-11');
    await expect(page.getByText(/That month is inside a BAS period/)).toBeVisible();
    await page.getByLabel('Applies from').fill('2026-10');
    await expect(page.getByText(/That month is inside a BAS period/)).toHaveCount(0);
    await page.getByRole('button', { name: 'Save tax settings' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Tax settings saved.' })).toBeVisible();
    await expect(
      page.getByText(
        'Credit notes for sales of an earlier BAS period: ATO adjustment at 1B (G1 not changed).',
      ),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-305', `credit-note-ato-saved-${String(width)}`);

    expect(f.writes.map((w) => w.body)).toEqual([
      {
        company_id: CO,
        effective_from: '2026-10-01',
        gst_basis: 'accrual',
        bas_frequency: 'quarterly',
        credit_note_bas: 'ato_adjustment',
      },
    ]);
    expect((f.writes[0]?.key ?? '').length).toBeGreaterThanOrEqual(8);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-305: on the cash basis the ATO adjustment is disabled and the choice moves to net visibly [T-0298]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'fa', QUARTERLY_NET);
  await open(page, '/settings/tax', 1440);
  const group = cnbGroup(page);
  await group.getByRole('radio', { name: /^ATO adjustment/ }).check();
  await page.getByRole('radio', { name: /^Cash basis/ }).check();
  await expect(group.getByRole('radio', { name: /^ATO adjustment/ })).toBeDisabled();
  await expect(group.getByRole('radio', { name: /^ATO adjustment/ })).toHaveAccessibleDescription(
    /Only on the accruals basis/,
  );
  await expect(group.getByRole('radio', { name: /^Net against sales/ })).toBeChecked();
  await expect(
    page.getByRole('status').filter({ hasText: 'Credit notes set to “Net against sales”' }),
  ).toBeVisible();
  await assertPage(page, 1440);
  await evidence('SS-PLAT-305', 'credit-note-cash-disabled-1440');
  await page.getByLabel('Applies from').fill('2027-01');
  await page.getByRole('button', { name: 'Save tax settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Tax settings saved.' })).toBeVisible();
  expect(f.writes.map((w) => w.body['credit_note_bas'])).toEqual(['net']);
  expect(f.writes.map((w) => w.body['gst_basis'])).toEqual(['cash']);
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-305: the API refusals are said in plain words and nothing changes [T-0298]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'fa', QUARTERLY_NET);
  await open(page, '/settings/tax', 1440);
  f.refuse = {
    status: 422,
    body: {
      error: 'CREDIT_NOTE_BAS_NOT_PERIOD_START',
      message:
        'credit_note_bas would change to ato_adjustment on 2027-05-01, inside the quarterly BAS period 2027-04-01 to 2027-06-30; a change must start a BAS period, so one BAS never mixes both presentations (the next period starts 2027-07-01)',
    },
  };
  await cnbGroup(page)
    .getByRole('radio', { name: /^ATO adjustment/ })
    .check();
  await page.getByLabel('Applies from').fill('2027-05');
  await page.getByRole('button', { name: 'Save tax settings' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText(
    'must start at the beginning of a BAS period, so one BAS never mixes both ways',
  );
  await expect(alert).toContainText('The next BAS period starts 1 Jul 2027.');
  await assertPage(page, 1440);
  await evidence('SS-PLAT-305', 'credit-note-mid-quarter-refused-1440');

  f.refuse = {
    status: 422,
    body: {
      error: 'CREDIT_NOTE_BAS_NEEDS_ACCRUALS',
      message: 'credit_note_bas = ato_adjustment applies only on the accruals basis',
    },
  };
  await page.getByLabel('Applies from').fill('2027-07');
  await page.getByRole('button', { name: 'Save tax settings' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'The ATO adjustment for credit notes applies only on the accruals basis.',
  );
  expect(f.settings).toEqual(QUARTERLY_NET);
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-305: an Accountant sees the credit-note setting read-only [T-0298]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'accountant', {
    ...QUARTERLY_NET,
    credit_note_bas: 'ato_adjustment',
  });
  await open(page, '/settings/tax', 390);
  await expect(
    page.getByText(
      'Credit notes for sales of an earlier BAS period: ATO adjustment at 1B (G1 not changed).',
    ),
  ).toBeVisible();
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Save/ })).toHaveCount(0);
  await assertPage(page, 390);
  await evidence('SS-PLAT-305', 'credit-note-read-only-390');
  expect(f.writes).toEqual([]);
  expect(f.errors).toEqual([]);
});

test.describe('T-0499', () => {
  test.use({ evidenceTaskId: 'T-0499' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-548 before a change of GST basis the settings screen names the documents open at the change @ ${String(width)} [T-0499]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'fa', QUARTERLY_NET);
      await open(page, '/settings/tax', width);
      const notice = page.getByRole('region', { name: 'Before you change the GST basis' });
      await expect(notice).toHaveCount(0); // the same basis: nothing to say
      await page.getByRole('radio', { name: /^Cash basis/ }).check();
      await page.getByLabel('Applies from').fill('2027-01');
      await expect(notice).toContainText(
        '2 documents issued before 1 Jan 2027 will still be open when the basis changes from accruals to cash',
      );
      await expect(notice).toContainText('the cash-basis BAS will count it again as it is paid');
      const table = notice.getByRole('table', {
        name: 'Documents open at the change of GST basis',
      });
      await expect(table.locator('tbody tr')).toHaveCount(2);
      await assertPage(page, width);
      await evidence('SS-PLAT-548', `settings-basis-change-notice-${String(width)}`);
      await page.getByRole('radio', { name: /^Accrual basis/ }).check();
      await expect(notice).toHaveCount(0);
      expect(f.writes).toEqual([]);
      expect(f.errors).toEqual([]);
    });
  }
});
