/**
 * Cancelling an unreleased payment batch on the payment batch screen (T-0241, UC-06, ADR-0116,
 * SS-UC06-15). Vite serves the app; each test fakes the API with `page.route`, using the response
 * shapes of GET /ap/payment-batches/:id and POST /ap/payment-batches/:id/cancel (apps/api,
 * T-0241). The fake answers like the real guards: 403 without ap.payment_batch.cancel, 401
 * step_up_required until the session has stepped up through /auth/step-up, 400 without an
 * Idempotency-Key, and 422 NOT_CANCELLABLE once the batch is released.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { ROLE_TEMPLATES, type RoleId } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x241c1);
const BATCH = id(0x241b1);
const PEOPLE = {
  cam: { user_id: id(0x24101), display_name: 'Cam Clerk', roles: ['ap_clerk'] },
  riley: { user_id: id(0x24102), display_name: 'Riley Releaser', roles: ['approver'] },
  fiona: { user_id: id(0x24103), display_name: 'Fiona Admin', roles: ['finance_admin'] },
} as const satisfies Record<string, { user_id: string; display_name: string; roles: RoleId[] }>;
type Who = keyof typeof PEOPLE;

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0241', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

interface Fake {
  errors: string[];
  steppedUp: boolean;
  stepUps: string[];
  cancels: { body: unknown; key: string | null }[];
  batch: Record<string, unknown>;
}

function batchOf(status: 'draft' | 'partially_released' | 'released') {
  const releases =
    status === 'draft'
      ? []
      : [
          {
            released_by: PEOPLE.riley.user_id,
            released_by_name: 'Riley Releaser',
            released_at: '2026-11-13T23:10:00.000Z',
          },
          ...(status === 'released'
            ? [
                {
                  released_by: id(0x24104),
                  released_by_name: 'Olivia Owner',
                  released_at: '2026-11-13T23:20:00.000Z',
                },
              ]
            : []),
        ];
  return {
    id: BATCH,
    batch_no: 'PB-0031',
    status,
    payment_date: '2026-11-20',
    account_id: id(0x241a1),
    total: '12950.0000',
    payment_count: 2,
    releases_required: 2,
    created_by: PEOPLE.cam.user_id,
    created_by_name: 'Cam Clerk',
    releases,
    payments: [
      {
        bill_id: id(0x24111),
        bill_no: 'BILL-0071',
        party_id: id(0x24121),
        party_name: 'Paper Co Pty Ltd',
        amount: '12500.0000',
        bank_account_id: id(0x24131),
        bank_account: { bsb: '062-000', account_number: '***001' },
      },
      {
        bill_id: id(0x24112),
        bill_no: 'BILL-0072',
        party_id: id(0x24122),
        party_name: 'Harbour Freight Pty Ltd',
        amount: '450.0000',
        bank_account_id: id(0x24132),
        bank_account: { bsb: '033-000', account_number: '***417' },
      },
    ],
    excluded: [],
    confirmation: null,
    cancellation: null,
    bank_file_count: 0,
  };
}

async function fakeApi(
  page: Page,
  who: Who,
  status: 'draft' | 'partially_released' | 'released' = 'draft',
): Promise<Fake> {
  const me = PEOPLE[who];
  const f: Fake = {
    errors: [],
    steppedUp: false,
    stepUps: [],
    cancels: [],
    batch: batchOf(status),
  };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const perms = [
    ...new Set(me.roles.flatMap((r: RoleId) => [...ROLE_TEMPLATES[r].permissions])),
  ] as string[];
  const send = (route: Route, code: number, body: unknown) =>
    route.fulfill({ status: code, json: body });
  await page.route(
    (url) =>
      url.origin === origin && /^\/(auth|companies|ap\/payment-batches)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: me.user_id,
          display_name: me.display_name,
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: me.roles, permissions: perms });
      if (path === '/auth/step-up') {
        f.stepUps.push(url.search);
        f.steppedUp = true;
        const back = url.searchParams.get('return_to') ?? '/';
        return route.fulfill({ status: 302, headers: { location: `${origin}${back}` } });
      }
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path.startsWith('/ap/')) {
        expect(url.searchParams.get('company_id')).toBe(CO);
        if (req.method() === 'GET' && !perms.includes('ap.read'))
          return send(route, 403, { error: 'forbidden', permission: 'ap.read' });
        if (path === `/ap/payment-batches/${BATCH}`) return send(route, 200, f.batch);
        if (path === `/ap/payment-batches/${BATCH}/cancel` && req.method() === 'POST') {
          if (!perms.includes('ap.payment_batch.cancel'))
            return send(route, 403, { error: 'forbidden', permission: 'ap.payment_batch.cancel' });
          if (!f.steppedUp) return send(route, 401, { error: 'step_up_required', max_age: 300 });
          const key = req.headers()['idempotency-key'] ?? null;
          if (!key) return send(route, 400, { error: 'idempotency_key_required' });
          const body = req.postDataJSON() as { reason?: string };
          f.cancels.push({ body, key });
          if (f.batch['status'] === 'released')
            return send(route, 422, {
              error: 'NOT_CANCELLABLE',
              message:
                'payment batch PB-0031 is released to the bank; only a draft or partially released batch can be cancelled',
            });
          f.batch = {
            ...f.batch,
            status: 'cancelled',
            cancellation: {
              reason: (body.reason ?? '').trim(),
              status_before: f.batch['status'],
              release_count: (f.batch['releases'] as unknown[]).length,
              cancelled_by: me.user_id,
              cancelled_by_name: me.display_name,
              cancelled_at: '2026-11-14T00:05:00.000Z',
            },
          };
          return send(route, 200, { ...f.batch, replayed: false });
        }
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/purchases/payment-batches/${BATCH}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

async function assertPage(page: Page, width: number) {
  expect((await page.title()).trim()).not.toBe('');
  await expect(page.locator('main')).toHaveCount(1);
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  if (width < 600) {
    const box = await page.locator('main h1').boundingBox();
    expect(box?.x ?? 0).toBeGreaterThanOrEqual(16);
  }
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

const region = (page: Page) => page.getByRole('region', { name: 'Cancel this batch' });

for (const width of [1440, 390]) {
  test(`SS-UC06-15 the payment batch screen offers Cancel for an unreleased batch @ ${String(width)} [T-0241]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'riley', 'partially_released');
    await open(page, width);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Payment batch PB-0031' }),
    ).toBeVisible();
    const r = region(page);
    await expect(r).toContainText('The release already given no longer counts');
    const button = r.getByRole('button', { name: 'Cancel payment batch' });
    await expect(button).toBeDisabled();
    const reason = r.getByLabel('Why you are cancelling it');
    await reason.fill('Rejected: BILL-0071 is a duplicate invoice');
    await expect(button).toBeEnabled();
    await assertPage(page, width);
    await evidence('SS-UC06-15', `cancel-unreleased-batch-form-${String(width)}`);

    // The API asks for a fresh step-up first; the reason survives the round trip.
    await button.click();
    const prompt = page.getByRole('region', { name: 'Confirm it’s you' });
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText('discards its releases');
    expect(f.cancels).toEqual([]);
    await assertPage(page, width);
    await evidence('SS-UC06-15', `cancel-step-up-prompt-${String(width)}`);
    await prompt.getByRole('button', { name: 'Confirm my sign-in' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Payment batch PB-0031' }),
    ).toBeVisible();
    expect(f.stepUps).toEqual([
      `?max_age=300&return_to=${encodeURIComponent(`/purchases/payment-batches/${BATCH}`)}`,
    ]);
    await expect(region(page).getByLabel('Why you are cancelling it')).toHaveValue(
      'Rejected: BILL-0071 is a duplicate invoice',
    );
    await region(page).getByRole('button', { name: 'Cancel payment batch' }).click();

    await expect(
      page.getByRole('status').filter({ hasText: 'You cancelled PB-0031' }),
    ).toBeVisible();
    await expect(region(page)).toContainText('Reason: Rejected: BILL-0071 is a duplicate invoice');
    await expect(region(page)).toContainText('Cancelled by Riley Releaser');
    await expect(region(page)).toContainText(
      'The release given before it was cancelled no longer counts.',
    );
    await expect(page.getByText('Cancelled', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Release payment batch' })).toHaveCount(0);
    await expect(page.getByText('This batch was cancelled, so it has no bank file.')).toBeVisible();
    expect(f.cancels).toHaveLength(1);
    expect(f.cancels[0]?.body).toEqual({ reason: 'Rejected: BILL-0071 is a duplicate invoice' });
    expect(f.cancels[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
    await assertPage(page, width);
    await evidence('SS-UC06-15', `batch-cancelled-${String(width)}`);
    expect(f.errors).toEqual([]);
  });
}

test('SS-UC06-15 the AP Clerk who built a draft batch cancels it [T-0241]', async ({ page }) => {
  const f = await fakeApi(page, 'cam', 'draft');
  f.steppedUp = true;
  await open(page, 1440);
  await expect(region(page)).not.toContainText('release already given');
  await region(page).getByLabel('Why you are cancelling it').fill('Wrong payment date');
  await region(page).getByRole('button', { name: 'Cancel payment batch' }).click();
  await expect(region(page)).toContainText('Cancelled by Cam Clerk');
  await expect(region(page)).not.toContainText('no longer count');
  expect(f.cancels.map((c) => c.body)).toEqual([{ reason: 'Wrong payment date' }]);
  expect(f.errors).toEqual([]);
});

test('SS-UC06-15 a released batch offers no Cancel; a Finance Admin sees no Cancel [T-0241]', async ({
  page,
}) => {
  const f = await fakeApi(page, 'riley', 'released');
  await open(page, 1440);
  await expect(region(page)).toContainText('A released batch can no longer be cancelled');
  await expect(page.getByRole('button', { name: 'Cancel payment batch' })).toHaveCount(0);
  expect(f.errors).toEqual([]);

  const g = await fakeApi(page, 'fiona', 'draft');
  await open(page, 1440);
  await expect(region(page)).toContainText('You can see this batch but not cancel it.');
  await expect(page.getByRole('button', { name: 'Cancel payment batch' })).toHaveCount(0);
  expect(g.errors).toEqual([]);
});

test('SS-UC06-15 a refusal from the API is explained in place [T-0241]', async ({ page }) => {
  const f = await fakeApi(page, 'riley', 'partially_released');
  f.steppedUp = true;
  // The batch was released by someone else after the screen loaded.
  await open(page, 1440);
  f.batch = { ...f.batch, status: 'released' };
  await region(page).getByLabel('Why you are cancelling it').fill('Hold the payment');
  await region(page).getByRole('button', { name: 'Cancel payment batch' }).click();
  await expect(region(page).getByRole('alert')).toContainText(
    'This batch can no longer be cancelled: money may already be on its way to the bank',
  );
  expect(f.errors).toEqual([]);
});
