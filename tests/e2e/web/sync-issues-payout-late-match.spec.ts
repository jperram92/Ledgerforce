/**
 * T-0466 review L3 — a Stripe payout matched to a later bank deposit on the Sync issues screens,
 * end to end in Chromium (SS-PLAT-521, DL-1729).
 *
 * The issue is built from the real handler error (`StripePayoutLateMatchError` with the message of
 * `payoutLateMatchMessage`) summarised by the outbox's `describeFailure`, as the worker stores it.
 * The inbox and the issue page show the payout's own heading and next step (bank reconciliation,
 * check the statement first, unmatching cannot be undone), never the generic "Something went wrong
 * while sending", "was not sent" or advice about Salesforce; the message names the bank account, the line's date
 * and the payout entry's number, and no internal id or "GP-027". Same harness as
 * sync-issues-sign-in.spec.ts (Vite in-process, API faked with `page.route`), at 1440 and 390 with
 * axe WCAG 2.2 AA. Screenshots go to .agent/evidence/<LF_TASK_ID>/.
 *
 * T-0496 (SS-PLAT-545): the failure is dated on the bank's date with its zone, so the message and the
 * advice no longer say the dates may differ by a day; check the statement first stays.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import {
  payoutLateMatchMessage,
  StripePayoutLateMatchError,
} from '../../../packages/connectors/stripe/src/payout-late-match.ts';
import { describeFailure } from '../../../packages/outbox/src/sync-issues.ts';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const PRIYA = id(0x9304);
const CO_ID = '01900000-0000-7000-8000-000000046601';
const FAILURE_ENTRY = id(0x46610);
const PAYOUT = 'po_1T0466LateX0001';
const HEADING = 'A failed Stripe payout is matched to a bank deposit on or after its failure date';

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({
  evidenceTaskId: process.env['LF_TASK_ID'] ?? 'T-0466',
  timezoneId: 'Australia/Sydney',
  locale: 'en-AU',
});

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

const stored = describeFailure(
  new StripePayoutLateMatchError(
    payoutLateMatchMessage({
      stripePayoutId: PAYOUT,
      failedOn: '2026-11-10',
      bankZone: 'Australia/Sydney',
      entryNo: 'JNL-000412',
      line: { bankAccount: 'Operating', postedOn: '2026-11-11' },
    }),
    PAYOUT,
  ),
);

const last = new Date(Date.UTC(2026, 10, 10, 20, 1)).toISOString();
const issue = {
  id: id(0x46620),
  company_id: CO_ID,
  event_id: id(0x46630),
  handler: 'stripe.payout.late_match',
  connector: 'stripe',
  status: 'open' as const,
  attempts: 1,
  error: {
    name: stored.errorName,
    kind: stored.errorKind,
    code: stored.errorCode,
    http_status: stored.httpStatus,
    retryable: stored.retryable,
    message: stored.message,
  },
  payload_ref: {
    topic: 'ledger.entry.posted',
    aggregate_type: 'journal_entry',
    aggregate_id: FAILURE_ENTRY,
  },
  retry_job_id: null,
  note: null,
  status_changed_by: null,
  status_changed_at: last,
  first_failed_at: last,
  last_failed_at: last,
  payload: { sourceType: 'payments_stripe_payout_failure', entryId: FAILURE_ENTRY },
};

async function fakeApi(page: Page): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const roles = ['accountant'];
  const permissions = [
    ...new Set(roles.flatMap((r) => ROLE_TEMPLATES[r as keyof typeof ROLE_TEMPLATES].permissions)),
  ].sort();
  const view: Partial<typeof issue> = { ...issue };
  delete view.payload;
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|users|sync-issues|companies|setup)(\/|$)/.test(url.pathname),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: PRIYA,
          display_name: 'Priya Shah',
        });
      if (path === '/auth/me/access') return send(route, 200, { roles, permissions });
      if (path === '/users') return send(route, 200, []);
      if (path === '/companies')
        return send(route, 200, [{ id: CO_ID, name: 'Harbour & Co', base_currency: 'AUD' }]);
      if (path === '/setup/wizard')
        return send(route, 200, {
          company_id: CO_ID,
          as_of: '2026-12-01',
          complete: true,
          steps: [],
        });
      if (path === '/sync-issues') return send(route, 200, { issues: [view], next_after: null });
      if (path === `/sync-issues/${issue.id}`) return send(route, 200, issue);
      return send(route, 404, { error: 'not_found' });
    },
  );
  return { errors };
}

async function open(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${path}`);
  await expect(page.locator('h1')).toHaveCount(1);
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
  const text = await page.locator('main').innerText();
  expect(text).not.toContain('Something went wrong while sending');
  expect(text).not.toContain('GP-027');
}

test.describe('SS-PLAT-521 a failed Stripe payout matched to a later deposit, in plain words', () => {
  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-521 SS-PLAT-545: the inbox and the issue name the bank deposit, the bank's date and the next step @ ${String(width)} [T-0466] [T-0496]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page);
      await open(page, '/settings/sync-issues', width);
      const table = page.getByRole('table', { name: 'Sync issues' });
      await expect(table.getByRole('row')).toHaveCount(2);
      await expect(table.getByRole('row').nth(1)).toContainText(HEADING);
      await expect(table).not.toContainText('Salesforce');
      await assertPage(page, width);
      await evidence('SS-PLAT-521', `inbox-payout-late-match-${String(width)}`);

      await page.getByRole('link', { name: `Journal entry ${FAILURE_ENTRY}` }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        `Journal entry ${FAILURE_ENTRY}: a failed Stripe payout is still matched to a bank deposit`,
      );
      await expect(page.locator('main')).toContainText(
        'The payout failure is posted; the bank match stays as it is until a person checks it.',
      );
      await expect(page.locator('main')).not.toContainText('Your books are not affected');
      const what = page.getByRole('region', { name: 'What went wrong' });
      await expect(what).toContainText(HEADING);
      await expect(what).toContainText(
        'Check the bank statement line named below: is it this payout? If so, keep the match and ignore the issue with a note.',
      );
      await expect(what).toContainText('this cannot be undone');
      await expect(what).toContainText('Retrying alone will not help');
      await expect(what.getByRole('definition').first()).toHaveText('PAYOUT_LATE_MATCH');
      await expect(what).toContainText(
        'payout entry JNL-000412 is matched to the statement line dated 2026-11-11 on bank account Operating',
      );
      await expect(what).toContainText("failed on 2026-11-10 (the bank's date, Australia/Sydney)");
      await expect(what).not.toContainText('differ by a day');
      await expect(what).not.toContainText('a day later than Stripe');
      await expect(what).toContainText('Check the bank statement: is this line this payout?');
      // Nothing on the issue page points to the Salesforce connection.
      await expect(page.locator('main')).not.toContainText('Salesforce');
      await expect(table).toHaveCount(0);
      await assertPage(page, width);
      await evidence('SS-PLAT-521', `issue-payout-late-match-${String(width)}`);
      await evidence('SS-PLAT-545', `issue-payout-late-match-bank-date-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }
});
