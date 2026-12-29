/**
 * T-0209 — failed security notices in apps/web, end to end in Chromium (ADR-0097, RQ-0179).
 *
 *  - SS-PLAT-161: Settings → Failed security notices lists each notice the dispatcher could not
 *    deliver (what changed, account ending, masked recipient, tries, what went wrong, next try)
 *    with a Retry now button for the Owner and a Finance Admin (Idempotency-Key per press); the
 *    Auditor sees it read-only; an Accountant is refused; empty, error and refusal states.
 *
 *  - SS-PLAT-243 (T-0219, ADR-0127, RQ-0209): the same screen lists notices that had nobody to go
 *    to ("Not sent: no address on record") with why, what to do instead, and a link to the
 *    supplier's Account in Salesforce (where contacts live) or to People and roles.
 *
 *  - SS-PLAT-245 (T-0220, ADR-0127): when notices are failing, every page of the shell shows a
 *    one-line alert to holders of security_notices.read ("N security notices could not be
 *    emailed", link to the list), from the `attention` count on /auth/me; none at zero, none for
 *    others, none on the list itself.
 *
 *  - SS-PLAT-250 (T-0289, ADR-0129, RQ-0211): the Owner or a Finance Admin records how a notice
 *    that had nobody to go to was confirmed ("Record how you confirmed it", a note, Acknowledge;
 *    Idempotency-Key per press); the row then says who, when and how; the Auditor sees it
 *    read-only; refusals in words; the shell alert words the failed and the unacknowledged counts
 *    in their own sentences (`attention.unacknowledged_no_recipient_security_notices`).
 *
 *  - SS-PLAT-262 (T-0300 m-4, RQ-0214): the "Open <supplier> in Salesforce" link appears only for an
 *    https address on a Salesforce host (*.salesforce.com, *.force.com); any other address on file
 *    is named in words, without a link.
 *
 *  - SS-PLAT-264 (T-0304 LOW-2, RQ-0214): the note check also catches numbers split by dots,
 *    slashes or double spaces, and lets an ISO date through.
 *
 * Every screen at 1440 and 390 with axe WCAG 2.2 AA (0 violations), the genericness probes, no
 * horizontal scroll and no console errors. The app is served in-process by Vite (as
 * sync-issues.spec.ts) and the API is faked per test with `page.route`; the contract faked is the
 * one apps/api/src/security-notices/security-notices.db.test.ts proves. Times in Australia/Sydney.
 * Screenshots go to .agent/evidence/T-0209/ (T-0219 for SS-PLAT-243, T-0220 for SS-PLAT-245,
 * T-0289 for SS-PLAT-250, T-0300 for SS-PLAT-262, T-0304 for SS-PLAT-264).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { ALL_PERMISSIONS, ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';

test.use({ evidenceTaskId: 'T-0209', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

type Who = 'owner' | 'fa' | 'auditor' | 'accountant';
const ME: Record<Who, { user_id: string; display_name: string; roles: string[] }> = {
  owner: { user_id: id(0x2091), display_name: 'Sam Nguyen', roles: ['owner'] },
  fa: { user_id: id(0x2092), display_name: 'Mei Tan', roles: ['finance_admin'] },
  auditor: { user_id: id(0x2093), display_name: 'Ada Brooks', roles: ['auditor'] },
  accountant: { user_id: id(0x2094), display_name: 'Priya Shah', roles: ['accountant'] },
};
const permissionsOf = (roles: string[]) =>
  [
    ...new Set(roles.flatMap((r) => ROLE_TEMPLATES[r as keyof typeof ROLE_TEMPLATES].permissions)),
  ].sort();

interface Notice {
  kind: 'remittance_account_changed' | 'bank_details_changed';
  id: string;
  context: string;
  account_last3: string | null;
  recipient: string;
  created_at: string;
  attempts: number;
  last_attempt_at: string;
  last_smtp_code: number | null;
  last_error_code: string | null;
  last_error_message: string | null;
  next_attempt_at: string;
  retry_requested: boolean;
}

const REMIT = id(0x20a1);
const SUPPLIER = id(0x20a2);

const seed = (): Notice[] => [
  {
    kind: 'remittance_account_changed',
    id: REMIT,
    context: 'Harbour & Co Pty Ltd',
    account_last3: '321',
    recipient: 'o•••@harbour.example',
    created_at: '2026-11-19T22:00:00.000Z',
    attempts: 11,
    last_attempt_at: '2026-11-21T22:00:00.000Z',
    last_smtp_code: 550,
    last_error_code: 'EENVELOPE',
    last_error_message: '550 5.1.1 <o•••@harbour.example>: Recipient address rejected',
    next_attempt_at: '2026-11-22T04:00:00.000Z',
    retry_requested: false,
  },
  {
    kind: 'bank_details_changed',
    id: SUPPLIER,
    context: 'Office Supplies Pty Ltd',
    account_last3: '654',
    recipient: 'a•••@office-supplies.example',
    created_at: '2026-11-21T01:00:00.000Z',
    attempts: 4,
    last_attempt_at: '2026-11-21T01:07:00.000Z',
    last_smtp_code: 421,
    last_error_code: 'EENVELOPE',
    last_error_message: '421 4.7.0 Try again later',
    next_attempt_at: '2026-11-21T01:15:00.000Z',
    retry_requested: false,
  },
];

interface NoRecipient {
  kind: 'remittance_account_changed' | 'bank_details_changed';
  id: string;
  context: string;
  account_last3: string | null;
  created_at: string;
  change_id: string;
  salesforce_account_url: string | null;
  acknowledgement: { by: string; at: string; note: string } | null;
}

const noRecipientSeed = (): NoRecipient[] => [
  {
    kind: 'bank_details_changed',
    id: id(0x20b1),
    context: 'Quiet Traders',
    account_last3: '654',
    created_at: '2026-11-24T23:30:00.000Z',
    change_id: id(0x20c1),
    salesforce_account_url: 'https://harbour.my.salesforce.com/001G000001SUbc4IAD',
    acknowledgement: null,
  },
  {
    kind: 'remittance_account_changed',
    id: id(0x20b2),
    context: 'Harbour & Co Pty Ltd',
    account_last3: '678',
    created_at: '2026-11-02T01:00:00.000Z',
    change_id: id(0x20c2),
    salesforce_account_url: null,
    acknowledgement: null,
  },
];

interface Fake {
  who: Who;
  notices: Notice[];
  noRecipient: NoRecipient[];
  /** Failing notices the API counts for /auth/me `attention` (T-0220). */
  failing: number;
  /** Unacknowledged no-recipient notices the API counts for /auth/me `attention` (T-0289). */
  unacked: number;
  /** Notices about a change this user asked for, and whether small-team mode is on (T-0289). */
  ownChange: Set<string>;
  smallTeam: boolean;
  posts: { path: string; key: string | undefined; body?: unknown }[];
  errors: string[];
  override: Map<string, { status: number; body: unknown }>;
}

async function fakeApi(page: Page, who: Who, notices = seed()): Promise<Fake> {
  const f: Fake = {
    who,
    notices,
    noRecipient: [],
    failing: 0,
    unacked: 0,
    ownChange: new Set(),
    smallTeam: false,
    posts: [],
    errors: [],
    override: new Map(),
  };
  page.on('console', (m) => {
    // The fake answers 4xx/5xx on purpose in some tests; Chromium logs those as failed resources.
    if (m.type() === 'error' && !/status of (403|409|500)/.test(m.text())) f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  // T-0516 (ADR-0150): the shell asks GET /companies on every page; the tenant has its company.
  await page.route(`${origin}/companies`, (route) =>
    send(route, 200, [{ id: 'c-harbour', name: 'Harbour Co', base_currency: 'AUD' }]),
  );
  await page.route(
    (url) => url.origin === origin && /^\/(auth|users|security-notices)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const method = req.method();
      const o = f.override.get(`${method} ${path}`);
      if (o) return send(route, o.status, o.body);
      const me = ME[f.who];
      const may = (p: string) => (permissionsOf(ME[f.who].roles) as readonly string[]).includes(p);
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: me.user_id,
          display_name: me.display_name,
          ...((f.failing > 0 || f.unacked > 0) && may('security_notices.read')
            ? {
                attention: {
                  ...(f.failing > 0 ? { failed_security_notices: f.failing } : {}),
                  ...(f.unacked > 0
                    ? { unacknowledged_no_recipient_security_notices: f.unacked }
                    : {}),
                },
              }
            : {}),
        });
      if (path === '/auth/me/access')
        return send(route, 200, {
          roles: me.roles,
          permissions: f.who === 'owner' ? [...ALL_PERMISSIONS].sort() : permissionsOf(me.roles),
        });
      if (path === '/users') return send(route, 200, []);
      if (path === '/security-notices/failed' && method === 'GET') {
        if (!may('security_notices.read'))
          return send(route, 403, { error: 'forbidden', permission: 'security_notices.read' });
        return send(route, 200, { notices: f.notices });
      }
      if (path === '/security-notices/no-recipient' && method === 'GET') {
        if (!may('security_notices.read'))
          return send(route, 403, { error: 'forbidden', permission: 'security_notices.read' });
        return send(route, 200, { notices: f.noRecipient });
      }
      const m = /^\/security-notices\/([a-z_]+)\/([^/]+)\/retry$/.exec(path);
      if (m && method === 'POST') {
        const key = req.headers()['idempotency-key'];
        f.posts.push({ path, key });
        if (!may('security_notices.retry'))
          return send(route, 403, { error: 'forbidden', permission: 'security_notices.retry' });
        if (!key) return send(route, 400, { error: 'idempotency_key_required' });
        const n = f.notices.find((x) => x.kind === m[1] && x.id === m[2]);
        if (!n) return send(route, 404, { error: 'not_found' });
        const created = !n.retry_requested;
        n.retry_requested = true;
        return send(route, created ? 201 : 200, n);
      }
      const a = /^\/security-notices\/([a-z_]+)\/([^/]+)\/acknowledge$/.exec(path);
      if (a && method === 'POST') {
        const key = req.headers()['idempotency-key'];
        const body = req.postDataJSON() as { note?: unknown; sod_exception?: { reason?: unknown } };
        f.posts.push({ path, key, body });
        if (!may('security_notices.acknowledge'))
          return send(route, 403, {
            error: 'forbidden',
            permission: 'security_notices.acknowledge',
          });
        if (!key) return send(route, 400, { error: 'idempotency_key_required' });
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (note.length < 10 || note.length > 1000)
          return send(route, 400, { error: 'invalid_note' });
        const n = f.noRecipient.find((x) => x.kind === a[1] && x.id === a[2]);
        if (!n) return send(route, 404, { error: 'not_found' });
        if (n.acknowledgement)
          return send(route, 409, { error: 'security_notice_already_acknowledged' });
        // The person asked for this change (SOD_SECURITY_NOTICE_SELF_ACK, T-0289 secfix): in small-
        // team mode, with nobody else eligible, only a recorded exception with a reason lets it on.
        if (f.ownChange.has(n.id)) {
          const reason = body.sod_exception?.reason;
          if (!f.smallTeam || typeof reason !== 'string' || reason.trim() === '')
            return send(route, 403, {
              error: 'sod_violation',
              rule: 'SOD_SECURITY_NOTICE_SELF_ACK',
              small_team_exception_required: f.smallTeam,
            });
        }
        n.acknowledgement = { by: me.display_name, at: '2026-11-30T03:15:00.000Z', note };
        f.unacked = Math.max(0, f.unacked - 1);
        return send(route, 201, n);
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
  expect(await page.locator('html').getAttribute('lang')).toBe('en-AU');
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
  const probe = await page.evaluate(genericnessProbe);
  expect(probe).toEqual({ shadows: [], bigRadius: [], caps: [], purple: [], dots: 0, arrows: 0 });
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(1);
  for (const t of await page.locator('main .word[data-status]').allTextContents()) {
    expect(t.trim()).not.toBe('');
  }
  // Never a clear address or account number on this screen.
  expect(await page.locator('main').innerText()).not.toMatch(/oscar|accounts@|\d{6,}/);
}

test.describe('SS-PLAT-161 failed security notices', () => {
  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-161: the Owner opens the failed notices from Settings @ ${String(width)} [T-0209]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'owner');
      await open(page, '/settings', width);
      await page.getByRole('link', { name: 'Failed security notices' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Failed security notices');
      const table = page.getByRole('table', { name: 'Failed security notices' });
      await expect(table.getByRole('row')).toHaveCount(3);
      const first = table.getByRole('row').nth(1);
      await expect(first).toContainText(
        'Remittance account of Harbour & Co Pty Ltd changed, new account ending in 321',
      );
      await expect(first).toContainText('o•••@harbour.example');
      await expect(first).toContainText('11');
      await expect(first).toContainText("The recipient's mail server refused the email");
      await expect(first).toContainText('550');
      await expect(first).toContainText('22 Nov 2026');
      const second = table.getByRole('row').nth(2);
      await expect(second).toContainText('Bank details of Office Supplies Pty Ltd changed');
      await expect(second).toContainText('asked us to try again later');
      await expect(page.getByRole('button', { name: /^Retry now/ })).toHaveCount(2);
      await assertPage(page, width);
      await evidence('SS-PLAT-161', `failed-notices-owner-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }

  test('SS-PLAT-161: a Finance Admin retries one notice now by keyboard [T-0209]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    await open(page, '/settings/security-notices', 1440);
    const retry = page.getByRole('button', {
      name: 'Retry now: Remittance account of Harbour & Co Pty Ltd changed, new account ending in 321',
    });
    await retry.focus();
    const ring = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement ?? document.body);
      return Number.parseFloat(cs.outlineWidth);
    });
    expect(ring).toBeGreaterThanOrEqual(2);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toContainText(
      'The notice to o•••@harbour.example will be sent within a minute.',
    );
    const row = page
      .getByRole('table', { name: 'Failed security notices' })
      .getByRole('row')
      .nth(1);
    await expect(row).toContainText('Will be sent within a minute');
    await expect(row.getByRole('button')).toHaveCount(0);
    expect(f.posts).toHaveLength(1);
    expect(f.posts[0]?.path).toBe(`/security-notices/remittance_account_changed/${REMIT}/retry`);
    expect(f.posts[0]?.key).toMatch(/^security-notice-retry-[0-9a-f-]{36}$/);
    await assertPage(page, 1440);
    await evidence('SS-PLAT-161', 'failed-notices-retried-1440');
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-161: a refused retry is explained next to the list [T-0209]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'owner');
    f.override.set(`POST /security-notices/bank_details_changed/${SUPPLIER}/retry`, {
      status: 409,
      body: { error: 'security_notice_not_failed' },
    });
    await open(page, '/settings/security-notices', 390);
    await page.getByRole('button', { name: /^Retry now: Bank details of Office Supplies/ }).click();
    await expect(page.getByRole('alert')).toContainText('This notice is no longer failing');
    await assertPage(page, 390);
    await evidence('SS-PLAT-161', 'failed-notices-refused-390');
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-161: the Auditor sees the list without the retry action [T-0209]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'auditor');
    await open(page, '/settings/security-notices', 1440);
    await expect(
      page.getByRole('table', { name: 'Failed security notices' }).getByRole('row'),
    ).toHaveCount(3);
    await expect(page.getByRole('button', { name: /^Retry now/ })).toHaveCount(0);
    await expect(
      page.getByText('Only the Owner or a Finance Admin can retry a notice.'),
    ).toBeVisible();
    await assertPage(page, 1440);
    await evidence('SS-PLAT-161', 'failed-notices-auditor-1440');
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-161: an Accountant is refused; empty and error states [T-0209]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    await open(page, '/settings/security-notices', 390);
    await expect(page.getByRole('heading', { name: "You can't see this list" })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    await assertPage(page, 390);
    await evidence('SS-PLAT-161', 'failed-notices-forbidden-390');

    f.who = 'owner';
    f.notices = [];
    await page.reload();
    await expect(page.getByRole('heading', { name: 'No failed security notices' })).toBeVisible();
    await assertPage(page, 390);
    await evidence('SS-PLAT-161', 'failed-notices-empty-390');

    f.override.set('GET /security-notices/failed', { status: 500, body: { error: 'boom' } });
    await page.reload();
    await expect(
      page.getByRole('heading', { name: 'We could not load the failed notices' }),
    ).toBeVisible();
    await assertPage(page, 390);
    await evidence('SS-PLAT-161', 'failed-notices-error-390');
    expect(f.errors).toEqual([]);
  });
});

test.describe('SS-PLAT-243 notices not sent: no address on record', () => {
  test.use({ evidenceTaskId: 'T-0219' });

  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-243: the Owner sees notices that had nobody to go to, with where to act @ ${String(width)} [T-0219]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'owner');
      f.noRecipient = noRecipientSeed();
      await open(page, '/settings/security-notices', width);
      await expect(
        page.getByRole('heading', { level: 2, name: 'Not sent: no address on record' }),
      ).toBeVisible();
      await expect(page.getByText(/never sends them to a contact added later/)).toBeVisible();
      const table = page.getByRole('table', { name: 'Not sent: no address on record' });
      await expect(table.getByRole('row')).toHaveCount(3);
      const supplier = table.getByRole('row').nth(1);
      await expect(supplier).toContainText(
        'Bank details of Quiet Traders changed, new account ending in 654',
      );
      await expect(supplier).toContainText('25 Nov 2026');
      await expect(supplier).toContainText(
        'The supplier had no remittance contact with an email address.',
      );
      await expect(supplier).toContainText(
        'Phone Quiet Traders on a number you had before the change',
      );
      await expect(
        supplier.getByRole('link', { name: 'Open Quiet Traders in Salesforce' }),
      ).toHaveAttribute('href', 'https://harbour.my.salesforce.com/001G000001SUbc4IAD');
      const company = table.getByRole('row').nth(2);
      await expect(company).toContainText(
        'Remittance account of Harbour & Co Pty Ltd changed, new account ending in 678',
      );
      await expect(company).toContainText('Nobody was an active Owner or Finance Admin');
      await expect(company.getByRole('link', { name: 'People and roles' })).toHaveAttribute(
        'href',
        '/settings/users',
      );
      // The failed list above is unchanged.
      await expect(
        page.getByRole('table', { name: 'Failed security notices' }).getByRole('row'),
      ).toHaveCount(3);
      await assertPage(page, width);
      await evidence('SS-PLAT-243', `not-sent-owner-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }

  test('SS-PLAT-243: with nothing failing, the Auditor still sees the notices not sent; the Accountant sees neither [T-0219]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'auditor', []);
    f.noRecipient = noRecipientSeed();
    await open(page, '/settings/security-notices', 390);
    await expect(page.getByRole('heading', { name: 'No failed security notices' })).toBeVisible();
    await expect(
      page.getByRole('table', { name: 'Not sent: no address on record' }).getByRole('row'),
    ).toHaveCount(3);
    await assertPage(page, 390);
    await evidence('SS-PLAT-243', 'not-sent-auditor-nothing-failing-390');

    f.who = 'accountant';
    await page.reload();
    await expect(page.getByRole('heading', { name: "You can't see this list" })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-243: the notices not sent fail to load on their own; the failed list stays [T-0219]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa');
    f.override.set('GET /security-notices/no-recipient', { status: 500, body: { error: 'boom' } });
    await open(page, '/settings/security-notices', 1440);
    await expect(
      page.getByRole('heading', { name: 'We could not load the notices not sent' }),
    ).toBeVisible();
    await expect(
      page.getByRole('table', { name: 'Failed security notices' }).getByRole('row'),
    ).toHaveCount(3);
    await assertPage(page, 1440);
    await evidence('SS-PLAT-243', 'not-sent-error-1440');
    expect(f.errors).toEqual([]);
  });
});

test.describe('SS-PLAT-245 failing notices are noticed outside Settings', () => {
  test.use({ evidenceTaskId: 'T-0220' });
  const ALERT = 'Needs your attention';

  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-245: the Owner sees the alert on the timeline and follows it to the list @ ${String(width)} [T-0220]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'owner');
      f.failing = 2;
      await open(page, '/', width);
      const alert = page.getByRole('complementary', { name: ALERT });
      await expect(alert).toContainText('2 security notices could not be emailed.');
      await expect(alert).toContainText('LedgerForce keeps trying');
      await assertPage(page, width);
      await evidence('SS-PLAT-245', `alert-timeline-owner-${String(width)}`);
      await alert.getByRole('link', { name: 'Review failed security notices' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Failed security notices');
      await expect(page).toHaveURL(/\/settings\/security-notices$/);
      await expect(page.getByRole('complementary', { name: ALERT })).toHaveCount(0);
      expect(f.errors).toEqual([]);
    });
  }

  test('SS-PLAT-245: one failing notice, on another page, for the Auditor, by keyboard [T-0220]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'auditor');
    f.failing = 1;
    await open(page, '/settings', 1440);
    const alert = page.getByRole('complementary', { name: ALERT });
    await expect(alert).toContainText('1 security notice could not be emailed.');
    const link = alert.getByRole('link', { name: 'Review failed security notices' });
    await link.focus();
    const ring = await page.evaluate(() =>
      Number.parseFloat(getComputedStyle(document.activeElement ?? document.body).outlineWidth),
    );
    expect(ring).toBeGreaterThanOrEqual(2);
    await assertPage(page, 1440);
    await evidence('SS-PLAT-245', 'alert-settings-auditor-1440');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Failed security notices');
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-245: no alert at zero, and none for the Accountant [T-0220]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'owner');
    await open(page, '/', 390);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('complementary', { name: ALERT })).toHaveCount(0);
    await assertPage(page, 390);
    await evidence('SS-PLAT-245', 'no-alert-at-zero-390');

    f.who = 'accountant';
    f.failing = 3;
    await page.reload();
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('complementary', { name: ALERT })).toHaveCount(0);
    expect(f.errors).toEqual([]);
  });
});

test.describe('SS-PLAT-250 confirming notices not sent, and the alert for both counts', () => {
  test.use({ evidenceTaskId: 'T-0289' });
  const ALERT = 'Needs your attention';
  const PHONED = 'Phoned Quiet Traders on the number on file; Jo confirmed the new account.';
  const ROW = 'Bank details of Quiet Traders changed, new account ending in 654';

  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-250: the Owner follows the alert and records how a change was confirmed @ ${String(width)} [T-0289]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'owner');
      f.noRecipient = noRecipientSeed();
      f.failing = 2;
      f.unacked = 2;
      await open(page, '/', width);
      const alert = page.getByRole('complementary', { name: ALERT });
      await expect(alert).toContainText('2 security notices could not be emailed.');
      await expect(alert).toContainText(
        '2 security notices were not sent because nobody was on record to receive them. Confirm each change another way and record how.',
      );
      await assertPage(page, width);
      await evidence('SS-PLAT-250', `alert-both-counts-owner-${String(width)}`);
      await alert.getByRole('link', { name: 'Review failed security notices' }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText('Failed security notices');

      const table = page.getByRole('table', { name: 'Not sent: no address on record' });
      await table.getByRole('button', { name: `Record how you confirmed it: ${ROW}` }).click();
      const note = page.getByRole('textbox', { name: 'How did you confirm the change?' });
      await expect(note).toBeFocused();
      await note.fill(PHONED);
      await assertPage(page, width);
      await evidence('SS-PLAT-250', `acknowledge-form-${String(width)}`);
      await page.getByRole('button', { name: 'Acknowledge' }).click();
      await expect(page.getByRole('status').filter({ hasText: 'Recorded' })).toContainText(
        'Recorded how the change to Quiet Traders was confirmed.',
      );
      const row = table.getByRole('row').nth(1);
      await expect(row).toContainText('Confirmed by Sam Nguyen on 30 Nov 2026');
      await expect(row).toContainText(PHONED);
      await expect(row.getByRole('button')).toHaveCount(0);
      await expect(
        table.getByRole('button', { name: /^Record how you confirmed it: Remittance account/ }),
      ).toHaveCount(1);
      expect(f.posts).toHaveLength(1);
      expect(f.posts[0]?.path).toBe(
        `/security-notices/bank_details_changed/${id(0x20b1)}/acknowledge`,
      );
      expect(f.posts[0]?.key).toMatch(/^security-notice-acknowledge-[0-9a-f-]{36}$/);
      expect(f.posts[0]?.body).toEqual({ note: PHONED });
      await assertPage(page, width);
      await evidence('SS-PLAT-250', `acknowledged-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }

  test('SS-PLAT-250: only unacknowledged notices; the Auditor sees the record without the action [T-0289]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'auditor', []);
    f.noRecipient = noRecipientSeed();
    const first = f.noRecipient[0];
    if (first)
      first.acknowledgement = { by: 'Mei Tan', at: '2026-11-26T01:00:00.000Z', note: PHONED };
    f.unacked = 1;
    await open(page, '/settings', 390);
    const alert = page.getByRole('complementary', { name: ALERT });
    await expect(alert).toContainText(
      '1 security notice was not sent because nobody was on record to receive it. Confirm the change another way and record how.',
    );
    await expect(alert).not.toContainText('could not be emailed');
    await assertPage(page, 390);
    await evidence('SS-PLAT-250', 'alert-unacknowledged-only-auditor-390');
    await alert.getByRole('link', { name: 'Review failed security notices' }).click();
    const table = page.getByRole('table', { name: 'Not sent: no address on record' });
    await expect(table.getByRole('row').nth(1)).toContainText(
      'Confirmed by Mei Tan on 26 Nov 2026',
    );
    await expect(table.getByRole('button')).toHaveCount(0);
    await expect(
      page.getByText('Only the Owner or a Finance Admin can record how a change was confirmed.'),
    ).toBeVisible();
    await assertPage(page, 390);
    await evidence('SS-PLAT-250', 'acknowledged-auditor-390');
    expect(f.errors).toEqual([]);
  });

  test('SS-PLAT-250: a short note and a refusal are explained in words [T-0289]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa', []);
    f.noRecipient = noRecipientSeed();
    await open(page, '/settings/security-notices', 1440);
    const table = page.getByRole('table', { name: 'Not sent: no address on record' });
    await table
      .getByRole('button', { name: /^Record how you confirmed it: Remittance account/ })
      .click();
    await page.getByRole('textbox', { name: 'How did you confirm the change?' }).fill('ok');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText(
      'Say how you confirmed the change, in at least 10 characters.',
    );
    expect(f.posts).toHaveLength(0);
    f.override.set(`POST /security-notices/remittance_account_changed/${id(0x20b2)}/acknowledge`, {
      status: 403,
      body: { error: 'security_notice_acknowledger_requested_change' },
    });
    await page
      .getByRole('textbox', { name: 'How did you confirm the change?' })
      .fill('Checked the new account with our bank in branch.');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText(
      'You asked for this change, so someone else must confirm it and record how.',
    );
    await assertPage(page, 1440);
    await evidence('SS-PLAT-250', 'acknowledge-refused-requester-1440');
    expect(f.errors).toEqual([]);
  });
});

test.describe('SS-PLAT-254 the requester of a change and small-team exceptions (security review 1)', () => {
  test.use({ evidenceTaskId: 'T-0289' });

  test('SS-PLAT-254: a numbered note is caught; the requester is refused, then records a small-team exception [T-0289]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'fa', []);
    f.noRecipient = noRecipientSeed();
    f.ownChange.add(id(0x20b2));
    await open(page, '/settings/security-notices', 1440);
    const table = page.getByRole('table', { name: 'Not sent: no address on record' });
    await table
      .getByRole('button', { name: /^Record how you confirmed it: Remittance account/ })
      .click();
    const note = page.getByRole('textbox', { name: 'How did you confirm the change?' });
    await expect(page.getByText('Leave out account and phone numbers.')).toBeVisible();
    await note.fill('Called the bank, account 12345678 is ours.');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText('Leave out account and phone numbers');
    expect(f.posts).toHaveLength(0);

    await note.fill('Checked the new account with our bank in branch; it is ours.');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText(
      'You asked for this change, so someone else must confirm it and record how.',
    );
    await expect(page.getByRole('textbox', { name: /^Why are you confirming/ })).toHaveCount(0);
    await assertPage(page, 1440);
    await evidence('SS-PLAT-254', 'requester-refused-1440');

    f.smallTeam = true;
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText('recorded exception');
    const reason = page.getByRole('textbox', { name: /^Why are you confirming your own change/ });
    await reason.fill('Only I am left; I checked it with the bank in person.');
    await assertPage(page, 1440);
    await evidence('SS-PLAT-254', 'small-team-exception-reason-1440');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(table.getByRole('row').nth(2)).toContainText('Confirmed by Mei Tan');
    expect(f.posts.at(-1)?.body).toEqual({
      note: 'Checked the new account with our bank in branch; it is ours.',
      sod_exception: { reason: 'Only I am left; I checked it with the bank in person.' },
    });
    await assertPage(page, 1440);
    await evidence('SS-PLAT-254', 'small-team-exception-recorded-1440');
    expect(f.errors).toEqual([]);
  });
});

test.describe('SS-PLAT-262 the Salesforce link points only at a Salesforce host (T-0300 m-4)', () => {
  test.use({ evidenceTaskId: 'T-0300' });

  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-262: an address on file outside Salesforce is words, not a link @ ${String(width)} [T-0300]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page, 'owner', []);
      const [supplier, company] = noRecipientSeed();
      if (!supplier || !company) throw new Error('seed');
      f.noRecipient = [
        {
          ...supplier,
          salesforce_account_url:
            'https://harbour.my.salesforce.com.evil.example/001G000001SUbc4IAD',
        },
        {
          ...supplier,
          id: id(0x20b3),
          context: 'Paper Co',
          salesforce_account_url: 'https://paperco.lightning.force.com/001G000001SUbc5IAD',
        },
        company,
      ];
      await open(page, '/settings/security-notices', width);
      const table = page.getByRole('table', { name: 'Not sent: no address on record' });
      const poisoned = table.getByRole('row').nth(1);
      await expect(poisoned).toContainText(
        'The Salesforce address on file is not a Salesforce domain, so there is no link. Open the supplier in Salesforce yourself.',
      );
      await expect(poisoned.getByRole('link')).toHaveCount(0);
      await expect(page.locator('a[href*="evil.example"]')).toHaveCount(0);
      await expect(
        table.getByRole('row').nth(2).getByRole('link', { name: 'Open Paper Co in Salesforce' }),
      ).toHaveAttribute('href', 'https://paperco.lightning.force.com/001G000001SUbc5IAD');
      await assertPage(page, width);
      await evidence('SS-PLAT-262', `salesforce-link-host-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }
});

test.describe('SS-PLAT-264 the note check catches split numbers and lets dates through (T-0304 LOW-2)', () => {
  test.use({ evidenceTaskId: 'T-0304' });

  test('SS-PLAT-264: a number split by dots is caught before sending; a note with an ISO date is recorded [T-0304]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'owner', []);
    f.noRecipient = noRecipientSeed();
    await open(page, '/settings/security-notices', 1440);
    const table = page.getByRole('table', { name: 'Not sent: no address on record' });
    await table
      .getByRole('button', { name: /^Record how you confirmed it: Bank details of Quiet Traders/ })
      .click();
    const note = page.getByRole('textbox', { name: 'How did you confirm the change?' });
    await note.fill('Phoned Jo, account 123.456.78 is theirs.');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(page.getByRole('alert')).toContainText('Leave out account and phone numbers');
    expect(f.posts).toHaveLength(0);
    await assertPage(page, 1440);
    await evidence('SS-PLAT-264', 'note-dotted-number-caught-1440');

    await note.fill('Phoned Jo on 2026-11-30 on the number we had; confirmed.');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(table.getByRole('row').nth(1)).toContainText('Confirmed by Sam Nguyen');
    expect(f.posts.at(-1)?.body).toEqual({
      note: 'Phoned Jo on 2026-11-30 on the number we had; confirmed.',
    });
    await assertPage(page, 1440);
    await evidence('SS-PLAT-264', 'note-iso-date-recorded-1440');
    expect(f.errors).toEqual([]);
  });
});
