/**
 * Bank accounts screen: the statement time zone (T-0500, SS-PLAT-558, SS-PLAT-559, ADR-0148).
 * - A Bankwest account added before T-0500 keeps Sydney, not confirmed; the screen says so with
 *   a notice, and the table names each account's zone and whether it is confirmed.
 * - Adding an account preselects the zone suggested for the BSB, with the reason; adding confirms
 *   what is chosen.
 * - Changing or confirming a zone first shows what it would do (matches that become late,
 *   flagged matches that would no longer be), then saves and says what was raised.
 * - Someone with settings.read only sees the zone and the notice, not the form.
 * Vite serves the app; each test fakes the API with `page.route`, using the shapes of the
 * T-0500 routes under /setup/bank-accounts.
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
const CO = id(0x500c1);
const GL_OPERATING = id(0x50001);
const GL_PAYROLL = id(0x50002);
const GL_SPARE = id(0x50003);
const BANKWEST = id(0x50081);
const PAYROLL = id(0x50082);
const OLD = id(0x50084);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let cacheDir = '';
let origin = '';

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

const ME = {
  fa: { user_id: id(0x5001), display_name: 'Fran Admin', role: 'finance_admin' as const },
  accountant: { user_id: id(0x5002), display_name: 'Ada Count', role: 'accountant' as const },
};

const PERTH_WHY =
  'Bankwest states its statement cut-off in Perth time, so Perth is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.';
const SYDNEY_WHY =
  'Most Australian banks date their statements in Sydney or Melbourne time (our assumption from the banks we checked), so Sydney is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.';
const suggestion = (bsb: string) =>
  bsb.startsWith('30')
    ? { zone: 'Australia/Perth', reason: PERTH_WHY }
    : { zone: 'Australia/Sydney', reason: SYDNEY_WHY };

type Account = Record<string, unknown> & {
  id: string;
  name: string;
  gl_account_id: string;
  bsb: string;
  status: string;
  statement_timezone: string;
  statement_timezone_confirmed: boolean;
};

const GL = [
  { id: GL_OPERATING, code: '1010', name: 'Operating account', currency: 'AUD' },
  { id: GL_PAYROLL, code: '1020', name: 'Payroll account', currency: 'AUD' },
  { id: GL_SPARE, code: '1030', name: 'Spare account', currency: 'AUD' },
];

const GL_FALLBACK = { id: '', code: '', name: '', currency: 'AUD' };

const accountOf = (a: {
  id: string;
  name: string;
  gl: (typeof GL)[number];
  bsb: string;
  last3: string;
  zone: string;
  confirmed: boolean;
}): Account => ({
  id: a.id,
  name: a.name,
  gl_account_id: a.gl.id,
  gl_account_code: a.gl.code,
  gl_account_name: a.gl.name,
  currency: 'AUD',
  bsb: a.bsb,
  account_name: 'Harbour & Co Pty Ltd',
  account_number: `***${a.last3}`,
  apca_user_id: null,
  aba_user_name: null,
  aba_fi_mnemonic: null,
  status: 'active',
  statement_timezone: a.zone,
  statement_timezone_confirmed: a.confirmed,
  statement_timezone_suggestion: suggestion(a.bsb),
});

const accountsAtStart = (): Account[] => [
  // Added before T-0500: Sydney, nobody confirmed it.
  accountOf({
    id: BANKWEST,
    name: 'Bankwest Operating',
    gl: GL[0] ?? GL_FALLBACK,
    bsb: '302-100',
    last3: '678',
    zone: 'Australia/Sydney',
    confirmed: false,
  }),
  accountOf({
    id: PAYROLL,
    name: 'Payroll',
    gl: GL[1] ?? GL_FALLBACK,
    bsb: '062-001',
    last3: '432',
    zone: 'Australia/Sydney',
    confirmed: true,
  }),
  // Archived, nobody confirmed it: its zone can still be corrected (bank review F4, DL-1805).
  {
    ...accountOf({
      id: OLD,
      name: 'Old Bankwest',
      gl: GL[2] ?? GL_FALLBACK,
      bsb: '302-200',
      last3: '111',
      zone: 'Australia/Sydney',
      confirmed: false,
    }),
    status: 'archived',
  },
];

const lateMatch = {
  stripe_payout_id: 'po_1T0500PerP1001',
  entry_no: 'JE-000123',
  posted_on: '2026-11-07',
  bank_date_before: '2026-11-07',
  bank_date_after: '2026-11-06',
};

interface Fake {
  errors: string[];
  writes: { method: string; path: string; key: string | null; body: Record<string, unknown> }[];
  previews: string[];
  accounts: Account[];
}

async function fakeApi(page: Page, who: keyof typeof ME): Promise<Fake> {
  const f: Fake = { errors: [], writes: [], previews: [], accounts: accountsAtStart() };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (400|401|403|404|409|422|503)/.test(m.text()))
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
      const method = req.method();
      const me = ME[who];
      const perms: readonly string[] = ROLE_TEMPLATES[me.role].permissions;
      const need = (p: string) =>
        perms.includes(p) ? null : send(route, 403, { error: 'forbidden', permission: p });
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
      if (method === 'GET') {
        const denied = need('settings.read');
        if (denied) return denied;
        if (path === '/setup/bank-accounts')
          return send(route, 200, {
            company_id: CO,
            base_currency: 'AUD',
            kms_configured: true,
            accounts: f.accounts,
            gl_accounts: GL.map((g) => ({
              ...g,
              in_use: f.accounts.some((a) => a.status === 'active' && a.gl_account_id === g.id),
            })),
          });
        const p = /^\/setup\/bank-accounts\/([^/]+)\/statement-timezone\/preview$/.exec(path);
        const a = f.accounts.find((x) => x.id === p?.[1]);
        if (p && a) {
          const zone = url.searchParams.get('zone') ?? '';
          f.previews.push(`${a.name}:${zone}`);
          return send(route, 200, {
            statement_timezone: a.statement_timezone,
            statement_timezone_confirmed: a.statement_timezone_confirmed,
            zone,
            // Under Perth, P1's failure (14:30 UTC on 06/11) is before its 07/11 line.
            become_late:
              a.id === BANKWEST && zone === 'Australia/Perth' && a.statement_timezone !== zone
                ? [lateMatch]
                : [],
            no_longer_late: [],
          });
        }
        return send(route, 404, { error: 'not_found' });
      }
      const body = req.postDataJSON() as Record<string, unknown>;
      f.writes.push({ method, path, key: req.headers()['idempotency-key'] ?? null, body });
      const denied = need('settings.setup.manage');
      if (denied) return denied;
      expect(body['company_id']).toBe(CO);
      if (path === '/setup/bank-accounts' && method === 'POST') {
        const gl = GL.find((g) => g.id === body['gl_account_id']) ?? GL_FALLBACK;
        const bsb = String(body['bsb']);
        const added = accountOf({
          id: id(0x50083),
          name: String(body['name']),
          gl,
          bsb,
          last3: String(body['account_number']).slice(-3),
          zone: String(body['statement_timezone'] ?? suggestion(bsb).zone),
          confirmed: body['statement_timezone'] !== undefined,
        });
        f.accounts.push(added);
        return send(route, 201, { account: added, replayed: false });
      }
      const m = /^\/setup\/bank-accounts\/([^/]+)\/statement-timezone$/.exec(path);
      const account = f.accounts.find((a) => a.id === m?.[1]);
      if (m && account && method === 'PUT') {
        const zone = String(body['statement_timezone']);
        if (body['previewed_statement_timezone'] !== account.statement_timezone)
          return send(route, 409, { error: 'ZONE_CHANGED', message: 'the zone changed' });
        const changed = !(
          account.statement_timezone === zone && account.statement_timezone_confirmed
        );
        const late =
          account.id === BANKWEST &&
          zone === 'Australia/Perth' &&
          account.statement_timezone !== zone;
        account.statement_timezone = zone;
        account.statement_timezone_confirmed = true;
        return send(route, 200, {
          account,
          changed,
          became_late: late ? [lateMatch] : [],
          no_longer_late: [],
        });
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/settings/bank-accounts`);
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

/**
 * At 390 each table cell shows its column name beside the value; a name that wraps (Statement time
 * zone) must not run into the next cell (bank review F5): each cell is at least as tall as its label.
 */
async function assertStackedLabels(page: Page, width: number) {
  if (width >= 600) return;
  const overlaps = await page.evaluate(() =>
    [...document.querySelectorAll('table td[data-label]')]
      .filter(
        (td) =>
          Number.parseFloat(getComputedStyle(td, '::before').height) >
          (td as HTMLElement).clientHeight + 0.5,
      )
      .map((td) => td.getAttribute('data-label')),
  );
  expect(overlaps).toEqual([]);
}

const NOTICE =
  'Bankwest Operating uses Sydney time (New South Wales), which nobody has confirmed, but Perth time (Western Australia) is suggested for its bank.';

for (const width of [1440, 390]) {
  test(`SS-PLAT-558: an unconfirmed Bankwest account gets a notice; adding an account preselects the suggested zone with its reason @ ${String(width)} [T-0500]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    await open(page, width);
    // The reason is said once, in the zone form, not in the notice (bank review F7).
    await expect(page.getByRole('note').filter({ hasText: NOTICE })).not.toContainText(PERTH_WHY);
    // One notice: the archived Bankwest account gets none here.
    await expect(page.getByRole('note')).toHaveCount(1);
    const table = page.getByRole('table', { name: 'Bank accounts' });
    await expect(table.getByRole('row', { name: /Bankwest Operating/ })).toContainText(
      'Sydney time (New South Wales), not confirmed',
    );
    await expect(table.getByRole('row', { name: /Payroll/ })).not.toContainText('not confirmed');
    await assertPage(page, width);
    await assertStackedLabels(page, width);
    await evidence('SS-PLAT-558', `bank-zone-notice-${String(width)}`);

    const add = page.getByRole('region', { name: 'Add a bank account' });
    await add
      .getByLabel('GL account', { exact: true })
      .selectOption({ label: '1030 Spare account' });
    await add.getByLabel('Name', { exact: true }).fill('Bankwest Savings');
    await add.getByLabel('BSB').fill('306-001');
    await expect(add.getByLabel('Statement time zone')).toHaveValue('Australia/Perth');
    await expect(
      add.getByRole('option', { name: 'Perth time (Western Australia) (suggested)' }),
    ).toHaveCount(1);
    await expect(add).toContainText(PERTH_WHY);
    await expect(add).toContainText('Adding the account confirms the zone chosen here.');
    // Another bank: the suggestion follows the BSB until the person chooses.
    await add.getByLabel('BSB').fill('062-000');
    await expect(add.getByLabel('Statement time zone')).toHaveValue('Australia/Sydney');
    await add.getByLabel('BSB').fill('306-001');
    await add.getByLabel('Account number', { exact: true }).fill('11122233');
    await add.getByLabel('Account name', { exact: true }).fill('Harbour & Co Pty Ltd');
    await assertPage(page, width);
    await evidence('SS-PLAT-558', `bank-zone-add-suggested-${String(width)}`);
    await add.getByRole('button', { name: 'Add bank account' }).click();
    await expect(
      page.getByRole('status').filter({ hasText: 'Bankwest Savings added' }),
    ).toBeVisible();
    await expect(table.getByRole('row', { name: /Bankwest Savings/ })).toContainText(
      'Perth time (Western Australia)',
    );
    await expect(table.getByRole('row', { name: /Bankwest Savings/ })).not.toContainText(
      'not confirmed',
    );
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]?.body).toMatchObject({
      bsb: '306-001',
      statement_timezone: 'Australia/Perth',
    });
    expect(f.errors).toEqual([]);
  });

  test(`SS-PLAT-559: changing the zone shows what it would raise before saving, then says what was raised @ ${String(width)} [T-0500]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    await open(page, width);
    const zone = page.getByRole('region', { name: 'Statement time zone' });
    await zone.getByLabel('Bank account').selectOption({
      label: 'Bankwest Operating (ending 678): Sydney time (New South Wales), not confirmed',
    });
    await expect(zone.getByLabel('Statement time zone')).toHaveValue('Australia/Sydney');
    await zone.getByLabel('Statement time zone').selectOption('Australia/Perth');
    await expect(zone).toContainText('closes no Sync issue');
    await expect(zone).toContainText(PERTH_WHY);
    // An archived account can be chosen too (its old matches are judged by its zone).
    await expect(
      zone.getByLabel('Bank account').getByRole('option', { name: /Old Bankwest .*archived/ }),
    ).toHaveCount(1);
    await zone.getByRole('button', { name: 'Check what changes' }).click();
    const preview = zone.getByRole('region', {
      name: 'Change Bankwest Operating from Sydney time (New South Wales) to Perth time (Western Australia)',
    });
    await expect(preview).toContainText(
      '1 matched Stripe payout would become a late match: it gets a Sync issue to check.',
    );
    await expect(preview).toContainText('No flagged match would stop being late.');
    // Nothing is saved by the preview.
    expect(f.writes).toEqual([]);
    expect(f.previews).toEqual(['Bankwest Operating:Australia/Perth']);
    await assertPage(page, width);
    await evidence('SS-PLAT-559', `bank-zone-preview-${String(width)}`);

    // Choosing another zone drops the preview: it must be checked again.
    await zone.getByLabel('Statement time zone').selectOption('Australia/Adelaide');
    await expect(zone.getByRole('button', { name: 'Check what changes' })).toBeVisible();
    await zone.getByLabel('Statement time zone').selectOption('Australia/Perth');
    await zone.getByRole('button', { name: 'Check what changes' }).click();
    await zone.getByRole('button', { name: 'Save time zone' }).click();
    await expect(
      page.getByRole('status').filter({
        hasText:
          'Bankwest Operating now uses Perth time (Western Australia), confirmed by you. 1 late match will appear in Sync issues.',
      }),
    ).toBeVisible();
    const table = page.getByRole('table', { name: 'Bank accounts' });
    await expect(table.getByRole('row', { name: /Bankwest Operating/ })).toContainText(
      'Perth time (Western Australia)',
    );
    await expect(table.getByRole('row', { name: /Bankwest Operating/ })).not.toContainText(
      'not confirmed',
    );
    await expect(page.getByRole('note').filter({ hasText: NOTICE })).toHaveCount(0);
    await assertPage(page, width);
    await assertStackedLabels(page, width);
    await evidence('SS-PLAT-559', `bank-zone-saved-${String(width)}`);
    expect(f.writes.map((w) => ({ ...w, key: w.key ? 'key' : null }))).toEqual([
      {
        method: 'PUT',
        path: `/setup/bank-accounts/${BANKWEST}/statement-timezone`,
        key: 'key',
        // The zone the preview was made from: a late replay after another change is refused.
        body: {
          company_id: CO,
          statement_timezone: 'Australia/Perth',
          previewed_statement_timezone: 'Australia/Sydney',
        },
      },
    ]);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-559: a save after someone else changed the zone is refused in plain words; the preview is checked again [T-0500 bank re-review 2 R3]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'fa');
  await open(page, 1440);
  const zone = page.getByRole('region', { name: 'Statement time zone' });
  await zone.getByLabel('Bank account').selectOption({
    label: 'Bankwest Operating (ending 678): Sydney time (New South Wales), not confirmed',
  });
  await zone.getByLabel('Statement time zone').selectOption('Australia/Perth');
  await zone.getByRole('button', { name: 'Check what changes' }).click();
  await expect(zone.getByRole('button', { name: 'Save time zone' })).toBeVisible();
  // Meanwhile someone else sets the account to Hobart.
  const bankwest = f.accounts.find((a) => a.id === BANKWEST);
  if (bankwest) bankwest.statement_timezone = 'Australia/Hobart';
  await zone.getByRole('button', { name: 'Save time zone' }).click();
  await expect(zone.getByRole('alert')).toHaveText(
    'Someone changed this account’s statement time zone after you checked what would change, so nothing was saved. Check the new preview, then save again.',
  );
  await expect(zone.getByRole('button', { name: 'Check what changes' })).toBeVisible();
  await expect(page.getByText(/ZONE_CHANGED/)).toHaveCount(0);
  await assertPage(page, 1440);
  await evidence('SS-PLAT-559', 'bank-zone-changed-meanwhile-1440');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-558: the Accountant sees each zone and the notice, but no form to change it [T-0500]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'accountant');
  await open(page, 1440);
  await expect(page.getByRole('note').filter({ hasText: NOTICE })).toBeVisible();
  await expect(
    page
      .getByRole('table', { name: 'Bank accounts' })
      .getByRole('row', { name: /Bankwest Operating/ }),
  ).toContainText('Sydney time (New South Wales), not confirmed');
  await expect(page.getByRole('region', { name: 'Statement time zone' })).toHaveCount(0);
  await assertPage(page, 1440);
  await evidence('SS-PLAT-558', 'bank-zone-read-only-1440');
  expect(f.writes).toEqual([]);
  expect(f.errors).toEqual([]);
});
