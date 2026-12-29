/**
 * Salesforce connection screen, setup wizard step 5 (T-0518, SS-PLAT-578, SS-PLAT-579, ADR-0151).
 * LedgerForce makes the certificate (after a fresh sign-in); the Finance Admin downloads it, enters
 * the integration user and consumer key, and checks and connects; the screen shows the org, the
 * environment, the masked consumer key, the certificate expiry warning and the last check; a
 * refused org change and a Salesforce refusal are said in the API's plain words; disconnecting asks
 * for a fresh sign-in; what starts an invoice is saved with invoice_from. Vite serves the app; each
 * test fakes the API with `page.route`, using the response shapes of GET /companies and the
 * ADR-0151 routes under /setup/salesforce.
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
const CO = id(0x518c1);
const ORG_A = '00DTEST00000000AAA';
const ORG_B = '00DTEST00000001BBB';
const USER = 'integration@harbour.example';
// Key-shaped test values are built at run time.
const CONSUMER_KEY = ['3MVG9', 'x'.repeat(8), 'K7Q2'].join('');
const FINGERPRINT = 'ab'.repeat(32);
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney' }).format(new Date());
const PEM = [
  '-----BEGIN CERTIFICATE-----',
  'TUlJQ2VydGlmaWNhdGU=',
  '-----END CERTIFICATE-----',
  '',
].join('\n');

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0518', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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
  fa: { user_id: id(0x5181), display_name: 'Fran Admin', role: 'finance_admin' as const },
  accountant: { user_id: id(0x5182), display_name: 'Ada Count', role: 'accountant' as const },
};
type Who = keyof typeof ME;

interface Connection {
  connection_id: string;
  org_id: string;
  is_sandbox: boolean;
  username: string;
  consumer_key: string;
  days_left: number;
  last_check_result: string | null;
}

interface Fake {
  who: Who;
  errors: string[];
  writes: { method: string; path: string; key: string | null; body: Record<string, unknown> }[];
  connection: Connection | null;
  pending: string | null;
  /** The org the next check-and-connect signs in to. */
  nextOrg: string;
  /** Data has moved: another org is refused. */
  moved: boolean;
  stepUp: string[];
  billing: { invoice_trigger: string; won_stages: string[]; invoice_from: string | null };
}

const notAfter = (days: number) =>
  new Date(Date.UTC(2026, 11, 28) + days * 86_400_000).toISOString();

async function fakeApi(page: Page, who: Who): Promise<Fake> {
  const f: Fake = {
    who,
    errors: [],
    writes: [],
    connection: null,
    pending: null,
    nextOrg: ORG_A,
    moved: false,
    stepUp: [],
    billing: { invoice_trigger: 'opportunity', won_stages: ['Closed Won'], invoice_from: null },
  };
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
      const me = ME[f.who];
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
        if (path === '/setup/salesforce/connection') {
          expect(url.searchParams.get('company_id')).toBe(CO);
          const c = f.connection;
          return send(route, 200, {
            connection: c && {
              connection_id: c.connection_id,
              status: 'active',
              org_id: c.org_id,
              is_sandbox: c.is_sandbox,
              login_url: c.is_sandbox
                ? 'https://test.salesforce.com'
                : 'https://login.salesforce.com',
              username: c.username,
              consumer_key: `…${c.consumer_key.slice(-4)}`,
              instance_origin: 'https://harbour.my.salesforce.com',
              certificate: {
                sha256_fingerprint: FINGERPRINT,
                not_after: notAfter(c.days_left),
                days_left: c.days_left,
                status: c.days_left <= 0 ? 'expired' : c.days_left <= 60 ? 'expiring_soon' : 'ok',
              },
              last_checked_at: '2026-12-28T01:00:00.000Z',
              last_check_result: c.last_check_result,
              connected_at: '2026-12-28T01:00:00.000Z',
            },
            pending_key_pair: f.pending && {
              key_pair_id: f.pending,
              sha256_fingerprint: FINGERPRINT,
              not_after: notAfter(365),
              created_at: '2026-12-28T01:00:00.000Z',
            },
          });
        }
        if (path === '/setup/salesforce/billing')
          return send(route, 200, {
            ...f.billing,
            invoice_from_default: f.connection ? '2026-12-28' : null,
          });
        return send(route, 404, { error: 'not_found' });
      }
      const body = req.postDataJSON() as Record<string, unknown>;
      f.writes.push({ method, path, key: req.headers()['idempotency-key'] ?? null, body });
      const denied = need('settings.setup.manage');
      if (denied) return denied;
      expect(body['company_id']).toBe(CO);
      const action = path.replace('/setup/salesforce/', '');
      const at = f.stepUp.indexOf(action);
      if (at >= 0) {
        f.stepUp.splice(at, 1);
        return send(route, 401, { error: 'step_up_required', max_age: 300 });
      }
      if (action === 'connection/key-pairs') {
        f.pending = id(0x5180 + f.writes.length);
        return send(route, 201, {
          key_pair_id: f.pending,
          certificate_pem: PEM,
          sha256_fingerprint: FINGERPRINT,
          not_before: '2026-12-28T00:00:00.000Z',
          not_after: notAfter(365),
        });
      }
      if (action === 'connection') {
        if (body['key_pair_id'] !== f.pending)
          return send(route, 409, { error: 'KEY_PAIR_NOT_PENDING', message: 'Prepare a new one.' });
        if (body['consumer_key'] !== CONSUMER_KEY)
          return send(route, 422, {
            error: 'invalid_client',
            message: 'Salesforce does not know this consumer key (invalid_client).',
          });
        if (f.connection && f.connection.org_id !== f.nextOrg && f.moved)
          return send(route, 409, {
            error: 'ORG_CHANGE_REFUSED',
            message: `This company stays connected to the org it started with (${f.connection.org_id}), because data has already moved: an import from Salesforce has started (Account). The details you checked sign in to another org (${f.nextOrg}). To connect that org, set it up in a new company. The current connection is unchanged.`,
          });
        const previous = f.connection?.connection_id ?? null;
        f.connection = {
          connection_id: id(0x51c0 + f.writes.length),
          org_id: f.nextOrg,
          is_sandbox: body['environment'] === 'sandbox',
          username: String(body['username']),
          consumer_key: String(body['consumer_key']),
          days_left: 365,
          last_check_result: 'ok',
        };
        f.pending = null;
        return send(route, 201, {
          connection_id: f.connection.connection_id,
          org_id: f.connection.org_id,
          is_sandbox: f.connection.is_sandbox,
          event: previous ? 'replaced' : 'activated',
          org_changed: false,
          previous_connection_id: previous,
          replayed: false,
        });
      }
      if (action === 'connection/check' && f.connection) {
        f.connection.last_check_result = 'ok';
        return send(route, 200, {
          connection_id: f.connection.connection_id,
          result: 'ok',
          checked_at: new Date().toISOString(),
          org_id: f.connection.org_id,
        });
      }
      if (action === 'connection/disconnect' && f.connection) {
        const cid = f.connection.connection_id;
        f.connection = null;
        return send(route, 200, { connection_id: cid, status: 'disabled' });
      }
      if (action === 'billing' && method === 'PUT') {
        const from = body['invoice_from'];
        if (typeof from !== 'string' || from < '2026-07-01')
          return send(route, 400, {
            error: 'invalid_request',
            message:
              "invoice_from may not be before 2026-07-01, the start of the company's tax settings.",
          });
        // Security review 1 L3 (DL-1855): an earlier day than the one in force is confirmed by name.
        // Never connected and nothing saved: today (coordinator review of 9c3d27c6).
        const inForce = f.billing.invoice_from ?? (f.connection ? '2026-12-28' : TODAY);
        if (from < inForce && body['confirm_invoice_from'] !== from)
          return send(route, 409, {
            error: 'INVOICE_FROM_EARLIER',
            day: from,
            in_force: inForce,
            message: f.connection
              ? 'Deals won from 1 July 2026 on will be drafted as invoices, including deals won before 28 Dec 2026, the day in force now. Confirm 1 July 2026 to go ahead.'
              : 'Deals won from 1 July 2026 on will be drafted as invoices once Salesforce is connected, including deals won before today. Confirm 1 July 2026 to go ahead.',
          });
        f.billing = {
          invoice_trigger: String(body['invoice_trigger']),
          won_stages: body['won_stages'] as string[],
          invoice_from: from,
        };
        return send(route, 200, { ...f.billing, invoice_from_default: '2026-12-28' });
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/settings/salesforce`);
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
  // The consumer key is never shown in full (only the field the user typed it into holds it).
  expect(await page.locator('main').innerText()).not.toContain(CONSUMER_KEY);
}

const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

for (const width of [1440, 390]) {
  test(`SS-PLAT-578: the Finance Admin makes the certificate after a fresh sign-in, downloads it, and checks and connects a sandbox; the screen shows the org and masks the consumer key @ ${String(width)} [T-0518]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    f.stepUp.push('connection/key-pairs');
    await open(page, width);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Salesforce connection' }),
    ).toBeVisible();
    await expect(region(page, 'Connection')).toContainText('Salesforce is not connected');
    const connect = region(page, 'Connect');
    await expect(connect.getByRole('button', { name: 'Check and connect' })).toBeDisabled();
    await assertPage(page, width);
    await evidence('SS-PLAT-578', `salesforce-not-connected-${String(width)}`);

    await connect.getByRole('button', { name: 'Make a certificate' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
    await expect(page.getByText(/replace how LedgerForce signs in/)).toBeVisible();
    await page.getByRole('button', { name: 'Not now' }).click();
    expect(f.pending).toBeNull();

    await region(page, 'Connect').getByRole('button', { name: 'Make a certificate' }).click();
    const ready = region(page, 'Connect');
    await expect(ready).toContainText('Certificate ready (fingerprint AB:AB:');
    // The fingerprint wraps inside its line at any width (it overflowed at 390 px before).
    const note = ready.locator('p').filter({ hasText: 'Certificate ready' });
    expect(await note.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    const link = ready.getByRole('link', { name: 'Download the certificate' });
    await expect(link).toHaveAttribute(
      'href',
      `/setup/salesforce/connection/key-pairs/${f.pending ?? ''}/certificate`,
    );
    // Point 3: step 2 is numbered clicks with the names in Salesforce Setup, each with its reason.
    const steps = ready.getByRole('list', { name: 'In Salesforce Setup' });
    await expect(steps.getByRole('listitem')).toHaveCount(5);
    await expect(steps).toContainText('External Client App Manager');
    await expect(steps).toContainText('Enable JWT Bearer Flow');
    await expect(steps).toContainText('Admin approved users are pre-authorized');
    await expect(steps).toContainText('Consumer Key and Secret');
    await expect(steps).toContainText('Why:');
    // Point 4: each radio button sits beside its words, on the same line.
    for (const name of ['Production (login.salesforce.com)', 'Sandbox (test.salesforce.com)']) {
      const radio = ready.getByLabel(name);
      const label = ready.locator('label').filter({ hasText: name });
      const r = await radio.boundingBox();
      const l = await label.boundingBox();
      if (!r || !l) throw new Error(`no box for ${name}`);
      expect(l.height, `${name}: one line`).toBeLessThan(40);
      expect(
        Math.abs(r.y + r.height / 2 - (l.y + l.height / 2)),
        `${name}: same line`,
      ).toBeLessThan(6);
      // The native radio keeps its 5 px margin.
      expect(r.x - l.x, `${name}: at the start of its label`).toBeLessThan(8);
    }
    await ready.getByLabel('Sandbox (test.salesforce.com)').check();
    await ready.getByLabel('Integration username').fill(USER);
    await ready.getByLabel('Consumer key of the External Client App').fill(CONSUMER_KEY);
    await evidence('SS-PLAT-578', `salesforce-certificate-ready-${String(width)}`);
    await ready.getByRole('button', { name: 'Check and connect' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Connected to org' })).toContainText(
      `Connected to org ${ORG_A} (Sandbox)`,
    );
    const conn = region(page, 'Connection');
    await expect(conn).toContainText(ORG_A);
    await expect(conn).toContainText('Sandbox');
    await expect(conn).toContainText(USER);
    await expect(conn).toContainText('…K7Q2');
    await expect(conn).toContainText('Salesforce accepted the connection.');
    // Coordinator screen point 1: the day of the first connection is shown, and the green line
    // says plainly that nothing is imported or drafted until a day is saved.
    await expect(page.getByRole('status').filter({ hasText: 'Connected to org' })).toContainText(
      'Nothing is imported or drafted yet',
    );
    await expect(
      region(page, 'What starts an invoice').getByLabel('Invoice deals won from'),
    ).toHaveValue('2026-12-28');
    // Point 2: the replace form is behind a button once connected.
    await expect(page.getByLabel('Integration username')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: 'Replace the certificate or connect another org' }),
    ).toBeVisible();
    const write = f.writes.find((w) => w.path === '/setup/salesforce/connection');
    expect(write?.body).toEqual({
      company_id: CO,
      key_pair_id: expect.any(String),
      consumer_key: CONSUMER_KEY,
      username: USER,
      environment: 'sandbox',
    });
    expect(write?.key).toMatch(/^salesforce-/);
    await assertPage(page, width);
    await evidence('SS-PLAT-578', `salesforce-connected-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-PLAT-579: an expiring certificate is warned about; another org is refused in plain words once data has moved; a Salesforce refusal is shown; disconnect asks for a fresh sign-in; invoice_from is saved @ 1440 [T-0518]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'fa');
  f.connection = {
    connection_id: id(0x51c1),
    org_id: ORG_A,
    is_sandbox: false,
    username: USER,
    consumer_key: CONSUMER_KEY,
    days_left: 45,
    last_check_result: 'ok',
  };
  f.moved = true;
  f.nextOrg = ORG_B;
  await open(page, 1440);
  const conn = region(page, 'Connection');
  await expect(conn.getByRole('status')).toContainText('in 45 days. Prepare a new one');
  await expect(conn).toContainText('Production');

  await page
    .getByRole('button', { name: 'Replace the certificate or connect another org' })
    .click();
  const replace = region(page, 'Replace the certificate or connect another org');
  await expect(replace).toContainText('The current connection keeps working');
  await replace.getByRole('button', { name: 'Make a certificate' }).click();
  await replace.getByLabel('Integration username').fill(USER);
  await replace.getByLabel('Consumer key of the External Client App').fill('wrong');
  await replace.getByRole('button', { name: 'Check and connect' }).click();
  await expect(replace.getByRole('alert')).toContainText(
    'Salesforce does not know this consumer key',
  );
  await replace.getByLabel('Consumer key of the External Client App').fill(CONSUMER_KEY);
  await replace.getByRole('button', { name: 'Check and connect' }).click();
  await expect(replace.getByRole('alert')).toContainText(
    `This company stays connected to the org it started with (${ORG_A})`,
  );
  await expect(conn).toContainText(ORG_A);
  await assertPage(page, 1440);
  await evidence('SS-PLAT-579', 'salesforce-org-change-refused-1440');

  // What starts an invoice, from which day.
  const billing = region(page, 'What starts an invoice');
  await expect(billing.getByLabel('Invoice deals won from')).toHaveValue('2026-12-28');
  await billing.getByLabel('Invoice deals won from').fill('2026-06-01');
  await billing.getByRole('button', { name: 'Save' }).click();
  await expect(billing.getByRole('alert')).toContainText('may not be before 2026-07-01');
  await billing.getByLabel('Invoice deals won from').fill('2026-07-01');
  // An earlier day than the one in force: a fresh sign-in, then a confirmation naming the day.
  f.stepUp.push('billing');
  await billing.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
  await expect(page.getByText(/drafts invoices for deals already won/)).toBeVisible();
  await page.getByRole('button', { name: 'Not now' }).click();
  const again = region(page, 'What starts an invoice');
  await again.getByLabel('Invoice deals won from').fill('2026-07-01');
  await again.getByRole('button', { name: 'Save' }).click();
  const confirm = again.getByRole('alertdialog', { name: 'Invoice from 1 July 2026?' });
  await expect(confirm).toContainText('will be drafted as invoices');
  await expect(confirm.getByRole('button', { name: 'Invoice from 1 July 2026' })).toBeFocused();
  expect(f.billing.invoice_from).toBeNull();
  await assertPage(page, 1440);
  await evidence('SS-PLAT-579', 'salesforce-invoice-from-earlier-confirm-1440');
  await confirm.getByRole('button', { name: 'Invoice from 1 July 2026' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toContainText(
    'Deals won from 1 July 2026 are invoiced.',
  );
  const saved = f.writes.filter((w) => w.path === '/setup/salesforce/billing').at(-1);
  expect(saved?.body['confirm_invoice_from']).toBe('2026-07-01');
  expect(f.billing.invoice_from).toBe('2026-07-01');

  f.stepUp.push('connection/disconnect');
  await conn.getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
  await expect(page.getByText(/stops every import/)).toBeVisible();
  await evidence('SS-PLAT-579', 'salesforce-disconnect-step-up-1440');
  await page.getByRole('button', { name: 'Not now' }).click();
  expect(f.connection).not.toBeNull();
  await region(page, 'Connection').getByRole('button', { name: 'Disconnect' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Disconnected.' })).toBeVisible();
  await expect(region(page, 'Connection')).toContainText('Salesforce is not connected');
  await assertPage(page, 1440);
  await evidence('SS-PLAT-579', 'salesforce-disconnected-1440');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-579: before the first connection, a day before today is asked after a fresh sign-in and confirmed by name @ 1440 [T-0518]', async ({
  page,
  evidence,
}) => {
  const f = await fakeApi(page, 'fa');
  await open(page, 1440);
  await expect(region(page, 'Connect')).toContainText('names can differ slightly between orgs');
  const billing = region(page, 'What starts an invoice');
  await expect(billing.getByLabel('Invoice deals won from')).toHaveValue('');
  await billing.getByLabel('Invoice deals won from').fill('2026-07-01');
  f.stepUp.push('billing');
  await billing.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
  await page.getByRole('button', { name: 'Not now' }).click();
  const again = region(page, 'What starts an invoice');
  await again.getByLabel('Invoice deals won from').fill('2026-07-01');
  await again.getByRole('button', { name: 'Save' }).click();
  const confirm = again.getByRole('alertdialog', { name: 'Invoice from 1 July 2026?' });
  await expect(confirm).toContainText('once Salesforce is connected');
  expect(f.billing.invoice_from).toBeNull();
  await assertPage(page, 1440);
  await evidence('SS-PLAT-579', 'salesforce-invoice-from-before-first-connection-1440');
  await confirm.getByRole('button', { name: 'Invoice from 1 July 2026' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toContainText(
    'Deals won from 1 July 2026 are invoiced.',
  );
  expect(f.billing.invoice_from).toBe('2026-07-01');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-578: the Accountant sees the connection read-only [T-0518]', async ({ page }) => {
  const f = await fakeApi(page, 'accountant');
  f.connection = {
    connection_id: id(0x51c2),
    org_id: ORG_A,
    is_sandbox: true,
    username: USER,
    consumer_key: CONSUMER_KEY,
    days_left: 300,
    last_check_result: null,
  };
  await open(page, 1440);
  await expect(region(page, 'Connection')).toContainText(ORG_A);
  await expect(region(page, 'Connection')).toContainText('Not checked yet.');
  await expect(page.getByRole('button', { name: 'Disconnect' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Check and connect' })).toHaveCount(0);
  await expect(page.getByText('Only the Owner or a Finance Admin can connect')).toBeVisible();
  await assertPage(page, 1440);
});
