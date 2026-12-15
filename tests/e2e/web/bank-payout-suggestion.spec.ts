/**
 * Accept a Stripe payout suggestion on the match screen (T-0403, RQ-0244, SS-PLAT-396/397). The
 * December line "STRIPE" of 390.00 carries no reference and two posted payouts of 390.00 arrived
 * inside the window, so matching stores both as suggestions (basis `amount`) and matches nothing.
 * The screen names each as a Stripe payout and says why it was proposed; the Accountant presses
 * "Accept" beside JE-000106: `POST /bank-rec/lines/:id/suggestions/:suggestionId/accept` with an
 * Idempotency-Key, and the line shows as matched from a suggestion. The API is faked with
 * `page.route` using the routes' response shapes (apps/api/src/bank/bank-rec.controller.ts).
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

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const WEB = resolve(ROOT, 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x403c1);
const BANK = id(0x403b1);
const DEC = id(0x40311);
const LINE = id(0x40321);
const S41 = id(0x403e1);
const S42 = id(0x403e2);
const E41 = id(0x403d1);
const E42 = id(0x403d2);
const MATCH = id(0x403a1);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';

test.use({ evidenceTaskId: 'T-0403', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

interface Call {
  path: string;
  key: string | null;
  body: Record<string, unknown>;
}

const candidate = (sid: string, entryId: string, entryNo: string) => ({
  id: sid,
  kind: 'candidate',
  source_kind: 'stripe_payout',
  journal_entry_id: entryId,
  entry_no: entryNo,
  rule_id: null,
  rule_name: null,
  account_id: null,
  account_code: null,
  account_name: null,
  basis: 'amount',
});

async function fakeApi(page: Page, role: 'accountant' | 'auditor') {
  const f = { errors: [] as string[], posts: [] as Call[], accepted: false };
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404|409|422|503)/.test(m.text()))
      f.errors.push(m.text());
  });
  page.on('pageerror', (e) => f.errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|bank-rec)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const perms: readonly string[] = ROLE_TEMPLATES[role].permissions;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x40301),
          display_name: role === 'auditor' ? 'Dee Audit' : 'Ada Count',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: [role], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === '/bank-rec/accounts')
        return send(route, 200, {
          accounts: [
            {
              id: BANK,
              name: 'Operating',
              bsb: '062-000',
              account_name: 'Harbour & Co Pty Ltd',
              account_number: '***678',
              currency: 'AUD',
              status: 'active',
            },
          ],
        });
      if (path === `/bank-rec/accounts/${BANK}/statements`)
        return send(route, 200, {
          statements: [
            {
              id: DEC,
              file_name: 'harbour-2026-12.csv',
              format: 'csv',
              period_start: null,
              period_end: null,
              opening_balance: null,
              closing_balance: null,
              lines_total: 1,
              lines_unmatched: f.accepted ? 0 : 1,
              imported_at: '2026-12-04T22:05:00.000Z',
              reconciliation_id: null,
            },
          ],
        });
      if (path === `/bank-rec/accounts/${BANK}/lines`)
        return send(route, 200, {
          lines: [
            {
              id: LINE,
              statement_id: DEC,
              line_no: 1,
              posted_on: '2026-12-08',
              amount: '390.0000',
              description: 'STRIPE',
              reference: null,
              status: f.accepted ? 'matched' : 'unmatched',
              match: f.accepted
                ? {
                    id: MATCH,
                    journal_entry_id: E42,
                    entry_no: 'JE-000106',
                    method: 'suggestion',
                    source_kind: 'journal_entry',
                  }
                : null,
              suggestions: f.accepted
                ? []
                : [candidate(S41, E41, 'JE-000105'), candidate(S42, E42, 'JE-000106')],
            },
          ],
        });
      if (req.method() === 'POST') {
        const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
        f.posts.push({ path, key: req.headers()['idempotency-key'] ?? null, body });
        if (path === `/bank-rec/lines/${LINE}/suggestions/${S42}/accept`) {
          f.accepted = true;
          return send(route, 200, {
            statement_line_id: LINE,
            suggestion_id: S42,
            match_id: MATCH,
            journal_entry_id: E42,
            source_kind: 'journal_entry',
            source_id: E42,
            replayed: false,
          });
        }
      }
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

const PAGE = `/bank/match?account=${BANK}&statement=${DEC}`;

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${PAGE}`);
  await expect(
    page.getByRole('heading', { level: 1, name: 'Match statement lines' }),
  ).toBeVisible();
  await expect(page.getByRole('table', { name: 'Statement lines' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
}

async function assertPage(page: Page, width: number) {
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
  test(`SS-PLAT-397: the Accountant accepts a suggested Stripe payout for a reference-less line @ ${String(width)} [T-0403]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page, 'accountant');
    const w = String(width);
    await open(page, width);
    const row = page.getByRole('row', { name: /STRIPE/ });
    await expect(row).toContainText('To match');
    await expect(row).toContainText(
      'Suggested: Stripe payout JE-000105 (same amount, no reference)',
    );
    await expect(row).toContainText(
      'Suggested: Stripe payout JE-000106 (same amount, no reference)',
    );
    const accept106 = page.getByRole('button', { name: 'Accept JE-000106 for STRIPE, 8 Dec 2026' });
    await expect(accept106).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Accept JE-000105 for STRIPE, 8 Dec 2026' }),
    ).toBeVisible();
    await assertPage(page, width);
    await evidence('SS-PLAT-396', `payout-suggestions-offered-${w}`);

    // Keyboard path: focus the button and press Enter.
    await accept106.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('status')).toContainText('STRIPE is matched to JE-000106.');
    await expect(row).toContainText('Matched');
    await expect(row).toContainText('JE-000106');
    await expect(row).toContainText('matched from a suggestion');
    await expect(row).not.toContainText('Suggested:');
    await expect(page.getByRole('button', { name: /^Accept / })).toHaveCount(0);
    expect(f.posts).toEqual([
      {
        path: `/bank-rec/lines/${LINE}/suggestions/${S42}/accept`,
        key: expect.stringMatching(/^.{8,}$/) as unknown,
        body: { company_id: CO },
      },
    ]);
    await assertPage(page, width);
    await evidence('SS-PLAT-397', `payout-suggestion-accepted-matched-${w}`);
    expect(f.errors).toEqual([]);
  });
}
