/**
 * Settings → Bills mailbox (T-0237, SS-PLAT-209, ADR-0111, ADR-0105, ADR-0099, DL-0996). A Finance
 * Admin creates the inbound address and replaces it (after a fresh sign-in), saves a password
 * mailbox (after a fresh sign-in; the password is never shown again), tests it, connects a
 * Microsoft 365 mailbox through the provider sign-in and back (`?mailbox=connected`), sees an OAuth
 * mailbox whose grant was refused and reconnects it, and sees a refused connection
 * (`?mailbox_error=access_denied`); an Accountant sees the settings read-only with the address
 * masked. Vite serves the app; each test fakes the API with `page.route` using the response shapes
 * of the ADR-0111 routes (the fake applies their step-up, replay and masking rules) and fakes the
 * provider's sign-in page with a redirect to the callback outcome.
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
const CO = id(0x237c1);
const DOMAIN = 'in.ledgerforce.example';
const ADDRESS_PART_1 = 'k7m2qz4xw9p3rt6yb8nd5hc2va';
const ADDRESS_PART_2 = 'f3j8s2l6g4w7e5u2q9o3i7y4tz';
const PASSWORD = 'imap-app-password-never-shown';
const MS_AUTHORIZE = 'https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';

test.use({ evidenceTaskId: 'T-0237', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

// The worker's Vite cache is removed after its tests; left behind it fills the disk (DL-0820).
let cacheDir = '';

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
  fa: { user_id: id(0x2371), display_name: 'Fran Admin', role: 'finance_admin' as const },
  accountant: { user_id: id(0x2372), display_name: 'Ada Count', role: 'accountant' as const },
};
type Who = keyof typeof ME;

interface Mailbox {
  id: string;
  auth_method: 'password' | 'oauth2';
  provider: 'microsoft' | 'google' | null;
  host: string;
  port: number;
  username: string;
  folder: string;
  status: 'active' | 'superseded' | 'disabled';
  last_polled_at: string | null;
  last_error: string | null;
  created_at: string;
}

interface Fake {
  who: Who;
  errors: string[];
  writes: { method: string; path: string; key: string | null; body: Record<string, unknown> }[];
  mailboxes: Mailbox[];
  /** Saved passwords, to prove none is ever sent back. */
  passwords: string[];
  address: { id: string; token: string } | null;
  testResult: string;
  /** One-off `401 step_up_required` answers for the next write to a path ending like this. */
  stepUp: string[];
  /** What the provider's sign-in page answers: `connected` or an error code. */
  providerOutcome: string;
}

const addressView = (f: Fake) => {
  if (!f.address) return null;
  const full = ROLE_TEMPLATES[ME[f.who].role].permissions.includes('settings.setup.manage');
  return {
    id: f.address.id,
    address: full
      ? `bills-${f.address.token}@${DOMAIN}`
      : `bills-${f.address.token.slice(0, 4)}…@${DOMAIN}`,
    masked: !full,
    created_at: '2026-11-23T00:00:00.000Z',
  };
};

const mailbox = (n: number, over: Partial<Mailbox>): Mailbox => ({
  id: id(0x23790 + n),
  auth_method: 'password',
  provider: null,
  host: 'imap.harbour.example',
  port: 993,
  username: 'bills@harbour.example',
  folder: 'INBOX',
  status: 'active',
  last_polled_at: null,
  last_error: null,
  created_at: new Date().toISOString(),
  ...over,
});

function supersede(f: Fake, next: Mailbox) {
  for (const m of f.mailboxes) if (m.status === 'active') m.status = 'superseded';
  f.mailboxes.unshift(next);
}

async function fakeApi(page: Page, who: Who): Promise<Fake> {
  const f: Fake = {
    who,
    errors: [],
    writes: [],
    mailboxes: [],
    passwords: [],
    address: null,
    testResult: 'ok',
    stepUp: [],
    providerOutcome: 'connected',
  };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (400|401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  // The provider's sign-in page: straight back to the callback outcome (ADR-0105 rule 4).
  await page.route(
    (url) => url.href.startsWith(MS_AUTHORIZE),
    async (route) => {
      const outcome = f.providerOutcome;
      if (outcome === 'connected') {
        supersede(
          f,
          mailbox(f.mailboxes.length + 1, {
            auth_method: 'oauth2',
            provider: 'microsoft',
            host: 'outlook.office365.com',
          }),
        );
      }
      const q = outcome === 'connected' ? 'mailbox=connected' : `mailbox_error=${outcome}`;
      await route.fulfill({
        status: 303,
        headers: { location: `${origin}/settings/bills-mailbox?${q}` },
      });
    },
  );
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
        expect(url.searchParams.get('company_id')).toBe(CO);
        if (path === '/setup/bills-mailbox')
          return send(route, 200, {
            company_id: CO,
            mailboxes: f.mailboxes,
            inbound_address: addressView(f),
            inbound_configured: true,
            oauth_providers: ['microsoft'],
            kms_configured: true,
            allow_private_hosts: false,
          });
        return send(route, 404, { error: 'not_found' });
      }
      const body = req.postDataJSON() as Record<string, unknown>;
      f.writes.push({ method, path, key: req.headers()['idempotency-key'] ?? null, body });
      const denied = need('settings.setup.manage');
      if (denied) return denied;
      expect(body['company_id']).toBe(CO);
      expect(req.headers()['idempotency-key']).toBeTruthy();
      const action = path.split('/').at(-1) ?? '';
      const stepUpAt = f.stepUp.indexOf(action);
      if (action !== 'test' && stepUpAt >= 0) {
        f.stepUp.splice(stepUpAt, 1);
        return send(route, 401, { error: 'step_up_required', max_age: 300 });
      }
      if (method === 'PUT' && path === '/setup/bills-mailbox') {
        const host = String(body['host']);
        if (host === 'localhost' || /^10\./.test(host))
          return send(route, 400, {
            error: 'invalid_request',
            message: 'host must not be a private, loopback or reserved address',
          });
        f.passwords.push(String(body['password']));
        const m = mailbox(f.mailboxes.length + 1, {
          host,
          username: String(body['username']),
          folder: String(body['folder']),
        });
        supersede(f, m);
        return send(route, 201, { mailbox: m, replayed: false });
      }
      if (path === '/setup/bills-mailbox/test') {
        const active = f.mailboxes.find((m) => m.status === 'active');
        if (!active) return send(route, 404, { error: 'NO_MAILBOX' });
        return send(route, 200, { mailbox_id: active.id, result: f.testResult });
      }
      if (path === '/setup/bills-mailbox/inbound-address/rotate') {
        const current = f.address?.id ?? null;
        if (body['address_id'] !== current)
          return send(route, 200, { inbound_address: addressView(f), replayed: true });
        f.address = {
          id: id(0x237a0 + (f.address ? 2 : 1)),
          token: f.address ? ADDRESS_PART_2 : ADDRESS_PART_1,
        };
        return send(route, 201, { inbound_address: addressView(f), replayed: false });
      }
      if (path === '/setup/bills-mailbox/oauth/start') {
        return send(route, 201, {
          request_id: id(0x237b1),
          provider: body['provider'],
          authorization_url: `${MS_AUTHORIZE}?client_id=ms&state=s&code_challenge=c&code_challenge_method=S256`,
          expires_at: new Date(Date.now() + 600_000).toISOString(),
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

async function assertPage(page: Page, width: number, f: Fake) {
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
  // No password ever comes back into the page (inputs are emptied after saving).
  const html = await page.content();
  for (const p of f.passwords) expect(html).not.toContain(p);
  expect(f.errors).toEqual([]);
}

const region = (page: Page, name: string) => page.getByRole('region', { name });

for (const width of [1440, 390]) {
  test(`SS-PLAT-209: a Finance Admin creates and replaces the inbound address, saves a password mailbox and tests it @ ${String(width)} [T-0237]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    f.stepUp.push('rotate', 'bills-mailbox');
    await open(page, '/settings', width);
    await page.getByRole('link', { name: 'Bills mailbox' }).click();
    await expect(page).toHaveURL(/\/settings\/bills-mailbox$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Bills mailbox' })).toBeVisible();
    const address = region(page, 'Address for forwarded bills');
    await expect(address).toContainText('No address yet');
    const reading = region(page, 'Mailbox LedgerForce reads');
    await expect(reading).toContainText('No mailbox yet');
    await expect(reading.getByRole('button', { name: 'Test connection' })).toHaveCount(0);
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-empty-${String(width)}`);

    // The address: a fresh sign-in first, then it is created once.
    await address.getByRole('button', { name: 'Create the address' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
    await expect(page.getByText(/Anyone who knows this address can send bills/)).toBeVisible();
    await page.getByRole('button', { name: 'Not now' }).click();
    await address.getByRole('button', { name: 'Create the address' }).click();
    await expect(address).toContainText(`bills-${ADDRESS_PART_1}@${DOMAIN}`);
    await expect(address.getByRole('button', { name: 'Copy the address' })).toBeVisible();

    // Replacing it warns first, then names the address it replaces.
    await address.getByRole('button', { name: 'Replace the address' }).click();
    await expect(address).toContainText('stops working at once');
    await address.getByRole('button', { name: 'Yes, replace it' }).click();
    await expect(address).toContainText(`bills-${ADDRESS_PART_2}@${DOMAIN}`);
    await expect(page.getByRole('status').filter({ hasText: 'New address in use' })).toBeVisible();
    const rotations = f.writes.filter((w) => w.path.endsWith('/rotate'));
    expect(rotations.map((w) => w.body['address_id'])).toEqual([null, null, id(0x237a1)]);
    expect(new Set(rotations.map((w) => w.key)).size).toBe(rotations.length);

    // A password mailbox: a private host is refused by the API in words; a fresh sign-in first.
    const connect = region(page, 'Connect a mailbox');
    await connect.getByLabel('Mailbox email address').fill('bills@harbour.example');
    await connect.getByLabel('Mail server (IMAP)').fill('10.0.0.5');
    await connect.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await connect.getByRole('button', { name: 'Save with password' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
    await page.getByRole('button', { name: 'Not now' }).click();
    await connect.getByLabel('Password', { exact: true }).fill(PASSWORD);
    await connect.getByRole('button', { name: 'Save with password' }).click();
    await expect(connect.getByRole('alert')).toContainText('private, loopback or reserved');
    await connect.getByLabel('Mail server (IMAP)').fill('imap.harbour.example');
    await connect.getByRole('button', { name: 'Save with password' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Mailbox saved' })).toBeVisible();
    await expect(connect.getByLabel('Password', { exact: true })).toHaveValue('');
    await expect(reading).toContainText('bills@harbour.example on imap.harbour.example');
    await expect(reading).toContainText('Not checked yet');
    const saved = f.writes.find(
      (w) => w.method === 'PUT' && w.body['host'] === 'imap.harbour.example',
    );
    expect(saved?.body).toEqual({
      company_id: CO,
      host: 'imap.harbour.example',
      username: 'bills@harbour.example',
      password: PASSWORD,
      folder: 'INBOX',
    });

    await reading.getByRole('button', { name: 'Test connection' }).click();
    await expect(reading.getByRole('status')).toContainText('Connected: LedgerForce signed in');
    f.testResult = 'host_not_allowed';
    await reading.getByRole('button', { name: 'Test connection' }).click();
    await expect(reading.getByRole('status')).toContainText('private or internal network');
    f.testResult = 'ok';
    await reading.getByRole('button', { name: 'Test connection' }).click();
    await expect(reading.getByRole('status')).toContainText('Connected');
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-password-tested-${String(width)}`);
  });

  test(`SS-PLAT-209: a Finance Admin connects Microsoft 365, sees a refused grant and reconnects; a declined consent is explained @ ${String(width)} [T-0237]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    f.address = { id: id(0x237a1), token: ADDRESS_PART_1 };
    f.stepUp.push('start');
    await open(page, '/settings/bills-mailbox', width);
    const connect = region(page, 'Connect a mailbox');
    // Google is not configured on this install: no button for it.
    await expect(connect.getByRole('button', { name: 'Sign in with Google' })).toHaveCount(0);
    await connect.getByLabel('Mailbox email address').fill('bills@harbour.example');
    await connect.getByRole('button', { name: 'Sign in with Microsoft 365' }).click();
    await expect(page.getByRole('heading', { level: 2, name: 'Confirm it’s you' })).toBeFocused();
    await page.getByRole('button', { name: 'Not now' }).click();
    await connect.getByLabel('Mailbox email address').fill('bills@harbour.example');
    await connect.getByRole('button', { name: 'Sign in with Microsoft 365' }).click();
    // Back from the provider: the outcome is announced once and removed from the address bar.
    await expect(page.getByRole('status').filter({ hasText: 'Mailbox connected' })).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/bills-mailbox$/);
    const reading = region(page, 'Mailbox LedgerForce reads');
    await expect(reading).toContainText('bills@harbour.example, signed in with Microsoft 365');
    const start = f.writes.find((w) => w.path.endsWith('/oauth/start') && w.body['username']);
    expect(start?.body).toEqual({
      company_id: CO,
      provider: 'microsoft',
      username: 'bills@harbour.example',
      folder: 'INBOX',
    });
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-oauth-connected-${String(width)}`);

    // Later the grant is refused: Reconnect, with the same mailbox and folder.
    const active = f.mailboxes[0];
    if (!active) throw new Error('no mailbox');
    active.last_polled_at = '2026-11-23T03:15:00.000Z';
    active.last_error = 'auth_failed';
    await page.reload();
    await expect(reading).toContainText('no longer accepts LedgerForce’s sign-in');
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-oauth-reconnect-${String(width)}`);
    f.providerOutcome = 'access_denied';
    const before = f.writes.length;
    await reading.getByRole('button', { name: 'Reconnect with Microsoft 365' }).click();
    await expect(page.getByRole('alert')).toContainText('permission was declined');
    await expect(page).toHaveURL(/\/settings\/bills-mailbox$/);
    expect(f.writes.slice(before).map((w) => w.body)).toEqual([
      { company_id: CO, provider: 'microsoft', username: 'bills@harbour.example', folder: 'INBOX' },
    ]);
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-oauth-declined-${String(width)}`);
  });

  test(`SS-PLAT-209: an Accountant sees the bills mailbox read-only with the address masked @ ${String(width)} [T-0237]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    f.address = { id: id(0x237a1), token: ADDRESS_PART_1 };
    f.mailboxes.push(
      mailbox(1, { last_polled_at: '2026-11-23T03:15:00.000Z', last_error: 'folder_missing' }),
    );
    await open(page, '/settings/bills-mailbox', width);
    const address = region(page, 'Address for forwarded bills');
    await expect(address).toContainText(`bills-${ADDRESS_PART_1.slice(0, 4)}…@${DOMAIN}`);
    await expect(page.locator('main')).not.toContainText(ADDRESS_PART_1);
    await expect(address).toContainText('Only the Owner or a Finance Admin');
    const reading = region(page, 'Mailbox LedgerForce reads');
    await expect(reading).toContainText('The folder does not exist');
    await expect(page.locator('main').getByRole('button')).toHaveCount(0);
    await expect(region(page, 'Connect a mailbox')).toHaveCount(0);
    await assertPage(page, width, f);
    await evidence('SS-PLAT-209', `mailbox-read-only-${String(width)}`);
    expect(f.writes).toEqual([]);
  });
}

// T-0251 (ADR-0117): the poller stores a refused host as host_not_allowed; the screen explains it
// as a poll status. A name that resolves into a private network is connect_failed (r13 F4).
test.describe('T-0251 poll status host_not_allowed', () => {
  test.use({ evidenceTaskId: 'T-0251' });
  for (const width of [1440, 390]) {
    test(`SS-PLAT-219: a mailbox whose saved address the poller refused explains what is allowed @ ${String(width)} [T-0251]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'fa');
      f.mailboxes.push(
        mailbox(1, {
          host: '10.0.0.6',
          last_polled_at: '2026-11-23T03:15:00.000Z',
          last_error: 'host_not_allowed',
        }),
      );
      await open(page, '/settings/bills-mailbox', width);
      const reading = region(page, 'Mailbox LedgerForce reads');
      await expect(reading).toContainText('Not working since the check on');
      await expect(reading).toContainText('public address on port 993');
      await expect(reading).toContainText('Save the mail server’s public name');
      await expect(page.locator('main')).not.toContainText('host_not_allowed');
      await expect(page.locator('main')).not.toContainText('name points');
      await assertPage(page, width, f);
      await evidence('SS-PLAT-219', `mailbox-poll-host-not-allowed-${String(width)}`);
      expect(f.writes).toEqual([]);
    });
  }
});
