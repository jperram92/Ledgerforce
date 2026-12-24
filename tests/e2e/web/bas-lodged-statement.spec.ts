/**
 * SS-PLAT-534 — T-0464 (ADR-0140 A10, RQ-0257, DL-1739): on a lodged BAS, a preparer with
 * tax.bas.prepare records what was lodged when it differs from LedgerForce's stored figures: an
 * entered statement, a revision made with the ATO or a correction of a mistyped record. The form
 * lists the decreases the BAS can claim, takes the labels as lodged and a reason, and posts to
 * `POST /tax/bas/lodgements/:id/statements`; the page then shows the record as entered and every
 * version, the superseded ones marked. A refusal is shown in an alert; a reader without
 * tax.bas.prepare sees the versions but no form. The API is faked with `page.route` using the
 * response shapes of apps/api BasController (asserted by apps/api/src/tax/bas.db.test.ts,
 * SS-PLAT-534).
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
const CO = id(0x4641);
const LODGEMENT = id(0x4642);
const VARIATION = id(0x4643);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0464', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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
  accountant: { user_id: id(0x4651), display_name: 'Priya Natarajan', role: 'accountant' as const },
  auditor: { user_id: id(0x4652), display_name: 'Mei Chen', role: 'auditor' as const },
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
const NIL = { decrease_net: '0.0000', decrease_tax: '0.0000', decrease_gross: '0.0000' };
const CANDIDATE = {
  source_type: 'single_supply_variation',
  source_id: VARIATION,
  contract_id: id(0x4644),
  reference: 'BAS-7',
  entry_id: id(0x4645),
  entry_date: '2026-10-20',
  decrease_net: '1000.0000',
  decrease_tax: '100.0000',
  own_period: true,
};
const AT_LODGEMENT = {
  version: 0,
  origin: 'at_lodgement',
  lodged_on: '2026-11-21',
  revised_on: null,
  reason: null,
  recorded_by: ME.accountant.user_id,
  recorded_at: '2026-11-21T03:00:00.000000Z',
  recorded_on: '2026-11-21',
};
const snapshot = {
  snapshot_id: id(0x4646),
  lodgement_id: LODGEMENT,
  origin: 'at_lodgement',
  labels: LABELS,
  decreases: [
    {
      source_type: CANDIDATE.source_type,
      source_id: VARIATION,
      entry_id: CANDIDATE.entry_id,
      treatment: 'excluded',
      decrease_net: '1000.0000',
      decrease_tax: '100.0000',
    },
  ],
  recorded_by: ME.accountant.user_id,
  recorded_at: '2026-11-21T03:00:00.000000Z',
  recorded_on: '2026-11-21',
  version: 0,
  lodged_on: '2026-11-21',
  revised_on: null,
  reason: null,
  history: [{ ...AT_LODGEMENT, superseded: false }],
};
const entered = {
  ...snapshot,
  snapshot_id: id(0x4647),
  origin: 'entered',
  labels: { ...LABELS, '1A': '800.0000' },
  decreases: [{ ...snapshot.decreases[0], treatment: 'claimed_in_period' }],
  recorded_at: '2026-12-24T03:00:00.000000Z',
  recorded_on: '2026-12-24',
  version: 1,
  reason: 'The BAS as lodged claimed BAS-7',
  history: [
    { ...AT_LODGEMENT, superseded: true },
    {
      version: 1,
      origin: 'entered',
      lodged_on: '2026-11-21',
      revised_on: null,
      reason: 'The BAS as lodged claimed BAS-7',
      recorded_by: ME.accountant.user_id,
      recorded_at: '2026-12-24T03:00:00.000000Z',
      recorded_on: '2026-12-24',
      superseded: false,
    },
  ],
};
const october = (s: typeof snapshot | typeof entered) => ({
  company_id: CO,
  from: '2026-10-01',
  to: '2026-10-31',
  basis: 'accrual',
  bas_frequency: 'monthly',
  as_at: '2026-12-24',
  held_on: '2026-11-21',
  labels: s.labels,
  lodgement: {
    lodgement_id: LODGEMENT,
    company_id: CO,
    from: '2026-10-01',
    to: '2026-10-31',
    lodged_on: '2026-11-21',
    reference: null,
    recorded_by: ME.accountant.user_id,
    recorded_at: '2026-11-21T03:00:00.000000Z',
    replayed: false,
  },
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
  snapshot: s,
  confirmation_candidates: [],
  lodged_bas_warnings: [],
  statement_candidates: [CANDIDATE],
});

async function fakeApi(page: Page, who: keyof typeof ME) {
  const f = {
    errors: [] as string[],
    posted: [] as unknown[],
    state: snapshot as typeof snapshot | typeof entered,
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
      if (path === '/tax/bas/single-supply') return send(route, 200, october(f.state));
      if (path === `/tax/bas/lodgements/${LODGEMENT}/statements`) {
        if (!perms.includes('tax.bas.prepare')) return send(route, 403, { error: 'forbidden' });
        const body = route.request().postDataJSON() as Record<string, unknown>;
        if (!route.request().headers()['idempotency-key'])
          return send(route, 400, { error: 'IDEMPOTENCY_KEY_REQUIRED' });
        if (body['kind'] === 'revision' && !body['revised_on'])
          return send(route, 422, {
            error: 'INVALID_STATEMENT',
            message: 'a revision needs the day the BAS was revised with the ATO',
          });
        f.posted.push(body);
        f.state = entered;
        return send(route, 201, { ...entered, replayed: false });
      }
      if (path === '/gl/detail') return send(route, 200, { accounts: [] });
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/reports/bas?from=2026-10-01&to=2026-10-31`);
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
}

for (const width of [1440, 390]) {
  test(`SS-PLAT-534 a preparer enters what the lodged October BAS reported; the page shows it and every version @ ${String(width)} [T-0464]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, width);
    const form = page.getByRole('form', { name: 'Record what was lodged' });
    await expect(form).toBeVisible();
    await expect(form).toContainText('Records are never changed');
    await expect(form.getByRole('radio', { name: /Entered/ })).toBeChecked();
    // A revision needs its day; the refusal is shown.
    await form.getByRole('radio', { name: /Revision/ }).check();
    await expect(form.getByLabel('Revised with the ATO on')).toBeVisible();
    await form.getByLabel('Reason').fill('Revised to claim BAS-7');
    await form.getByRole('button', { name: 'Record what was lodged' }).click();
    await expect(form.getByRole('alert')).toContainText('a revision needs the day');
    await form.getByRole('radio', { name: /Entered/ }).check();
    await expect(form.getByLabel('Revised with the ATO on')).toHaveCount(0);
    await form.getByRole('checkbox', { name: /BAS-7/ }).check();
    await form.getByLabel('1A GST on sales').fill('800.00');
    await form.getByLabel('Reason').fill('The BAS as lodged claimed BAS-7');
    await assertPage(page, width);
    await evidence('SS-PLAT-534', `bas-statement-form-${String(width)}`);
    await form.getByRole('button', { name: 'Record what was lodged' }).click();
    const history = page.getByRole('table', { name: 'Versions of the lodgement record' });
    await expect(history).toBeVisible();
    expect(f.posted).toEqual([
      expect.objectContaining({
        company_id: CO,
        kind: 'entered',
        reason: 'The BAS as lodged claimed BAS-7',
        labels: expect.objectContaining({ '1A': '800.00' }),
        claimed: [{ source_type: 'single_supply_variation', source_id: VARIATION }],
      }),
    ]);
    await expect(page.getByText('Entered by the preparer as lodged')).toBeVisible();
    await expect(history.getByRole('row')).toHaveCount(3);
    await expect(history).toContainText('Superseded');
    await expect(history).toContainText('Current');
    await expect(history).toContainText('The BAS as lodged claimed BAS-7');
    await assertPage(page, width);
    await evidence('SS-PLAT-534', `bas-statement-history-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-534 a reader without tax.bas.prepare sees the versions but no form [T-0464]', async ({
  page,
}) => {
  const f = await fakeApi(page, 'auditor');
  f.state = entered;
  await open(page, 1440);
  await expect(page.getByRole('table', { name: 'Versions of the lodgement record' })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Record what was lodged' })).toHaveCount(0);
  expect(f.errors).toEqual([]);
});
