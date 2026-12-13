/**
 * T-0320 — Salesforce sign-in failures on the Sync issues screens, end to end in Chromium.
 *
 *  - SS-PLAT-295: every sign-in failure the Salesforce token client can produce, and a
 *    connection-setting failure, shows a plain heading in the inbox and a next step on the issue
 *    (who acts, where), never "Something went wrong while sending"; the token, the assertion,
 *    Salesforce's error_description and the refused host never reach the screen (AC-2).
 *
 * The issues are built from real connector errors summarised by the outbox's `describeFailure`
 * (what the worker stores, SS-PLAT-296), so the screen is tested against the stored format, not
 * a hand-written one. `CAUSES` is typed by `SalesforceAuthErrorCode`: a new connector code fails
 * typecheck here until it is explained (DL-1352). Same harness as sync-issues.spec.ts (Vite
 * in-process, API faked with `page.route`), at 1440 and 390 with axe WCAG 2.2 AA. Screenshots go
 * to .agent/evidence/T-0320/.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { SalesforceConfigError } from '../../../packages/connectors/salesforce/src/jwt.ts';
import {
  exchangeJwtAssertion,
  SalesforceAuthError,
  type HttpPost,
  type SalesforceAuthErrorCode,
} from '../../../packages/connectors/salesforce/src/token-client.ts';
import { describeFailure } from '../../../packages/outbox/src/sync-issues.ts';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';
import { genericnessProbe } from '../fixtures/genericness.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const PRIYA = id(0x9304);

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';

test.use({ evidenceTaskId: 'T-0320', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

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

// Sentinels: none of them may reach the screen.
const ASSERTION = 'sentinel-assertion-header.sentinel-assertion-claims.sentinel-signature';
const TOKEN = 'sentinel-access-token-value';
const DESCRIPTION = 'sentinel-description-text';
const REFUSED_HOST = 'sentinel-refused-host.example';
const SECRETS = [ASSERTION, TOKEN, DESCRIPTION, REFUSED_HOST];

const answer =
  (status: number, body: unknown): HttpPost =>
  () =>
    Promise.resolve({ status, text: () => Promise.resolve(JSON.stringify(body)) });
const refused = (error: string, description: string) =>
  answer(400, { error, error_description: `${description} ${DESCRIPTION}` });

/** A real way to reach each code, and the heading the inbox must show for it (RQ-0221). */
const CAUSES: Record<SalesforceAuthErrorCode, { http: HttpPost; heading: string }> = {
  not_preauthorized: {
    http: refused('invalid_grant', "user hasn't approved this consumer"),
    heading: 'Salesforce has not approved LedgerForce for the integration user',
  },
  invalid_audience: {
    http: refused('invalid_grant', 'audience is invalid'),
    heading: 'The Salesforce login address does not match your org',
  },
  invalid_assertion: {
    http: refused('invalid_grant', 'invalid assertion'),
    heading: "Salesforce did not accept LedgerForce's signed sign-in",
  },
  invalid_user: {
    http: refused('invalid_grant', 'inactive user'),
    heading: 'Salesforce does not know the integration user, or it is inactive or frozen',
  },
  ip_restricted: {
    http: refused('invalid_grant', 'ip restricted or invalid login hours'),
    heading: "Salesforce refused the sign-in from this server's address or at this time",
  },
  invalid_grant: {
    http: refused('invalid_grant', 'authentication failure'),
    heading: 'Salesforce refused the sign-in',
  },
  invalid_client: {
    http: refused('invalid_client_id', 'client identifier invalid'),
    heading: "Salesforce does not recognise LedgerForce's consumer key",
  },
  unsupported_grant_type: {
    http: refused('unsupported_grant_type', 'grant type not supported'),
    heading: 'The LedgerForce app in Salesforce does not allow certificate sign-in',
  },
  token_endpoint_unavailable: {
    http: () => Promise.reject(new Error(`connect refused ${REFUSED_HOST}`)),
    heading: "Salesforce's sign-in service could not be reached",
  },
  malformed_response: {
    http: answer(200, { token_type: 'Bearer', instance_url: `https://${REFUSED_HOST}` }),
    heading: "Salesforce's sign-in answer could not be read",
  },
  untrusted_instance_url: {
    http: answer(200, {
      access_token: TOKEN,
      instance_url: `https://${REFUSED_HOST}`,
      token_type: 'Bearer',
    }),
    heading: "Salesforce named an address that is not your org's My Domain",
  },
};

type Stored = ReturnType<typeof describeFailure>;
async function storedSignInFailure(http: HttpPost): Promise<Stored> {
  try {
    await exchangeJwtAssertion(http, 'https://login.salesforce.com', ASSERTION);
  } catch (e) {
    if (!(e instanceof SalesforceAuthError)) throw e;
    return describeFailure(e);
  }
  throw new Error('the sign-in was expected to fail');
}

interface Issue {
  id: string;
  company_id: null;
  event_id: string;
  handler: string;
  connector: string;
  status: 'open';
  attempts: number;
  error: {
    name: string;
    kind: string | null;
    code: string | null;
    http_status: number | null;
    retryable: boolean;
    message: string;
  };
  payload_ref: { topic: string; aggregate_type: string; aggregate_id: string };
  retry_job_id: null;
  note: null;
  status_changed_by: null;
  status_changed_at: string;
  first_failed_at: string;
  last_failed_at: string;
  payload: Record<string, unknown>;
}

const toIssue = (n: number, ref: string, f: Stored): Issue => {
  const last = new Date(Date.UTC(2026, 11, 5, 23, 0) - n * 600_000).toISOString();
  return {
    id: id(0x9500 + n),
    company_id: null,
    event_id: id(0x9600 + n),
    handler: 'salesforce.writeback',
    connector: 'salesforce',
    status: 'open',
    attempts: f.retryable ? 11 : 1,
    error: {
      name: f.errorName,
      kind: f.errorKind,
      code: f.errorCode,
      http_status: f.httpStatus,
      retryable: f.retryable,
      message: f.message,
    },
    payload_ref: { topic: 'invoice.posted', aggregate_type: 'invoice', aggregate_id: ref },
    retry_job_id: null,
    note: null,
    status_changed_by: null,
    status_changed_at: last,
    first_failed_at: last,
    last_failed_at: last,
    payload: { writeBack: { version: 1, invoice: { number: ref, status: 'posted' } } },
  };
};

const ref = (n: number) => `INV-0020${String(n).padStart(2, '0')}`;
const CODES = Object.keys(CAUSES) as SalesforceAuthErrorCode[];
const CONFIG_REF = ref(CODES.length);

async function seed(): Promise<Issue[]> {
  const rows: Issue[] = [];
  for (const [n, code] of CODES.entries()) {
    rows.push(toIssue(n, ref(n), await storedSignInFailure(CAUSES[code].http)));
  }
  rows.push(
    toIssue(
      CODES.length,
      CONFIG_REF,
      describeFailure(new SalesforceConfigError('connection has no JWT bearer key')),
    ),
  );
  return rows;
}

const view = (i: Issue) => {
  const rest: Partial<Issue> = { ...i };
  delete rest.payload;
  return rest;
};

const CO_ID = '01900000-0000-7000-8000-000000032c01';

async function fakeApi(page: Page): Promise<{ errors: string[] }> {
  const issues = await seed();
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
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|users|sync-issues|companies|setup)(\/|$)/.test(url.pathname),
    async (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname;
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: PRIYA,
          display_name: 'Priya Shah',
        });
      if (path === '/auth/me/access') return send(route, 200, { roles, permissions });
      if (path === '/users') return send(route, 200, []);
      // T-0182 (DL-1481): the screen asks whether setup is still open; this company's is complete.
      if (path === '/companies')
        return send(route, 200, [{ id: CO_ID, name: 'Harbour & Co', base_currency: 'AUD' }]);
      if (path === '/setup/wizard')
        return send(route, 200, {
          company_id: CO_ID,
          as_of: '2026-12-01',
          complete: true,
          steps: [],
        });
      if (path === '/sync-issues') {
        return send(route, 200, { issues: issues.map(view), next_after: null });
      }
      const m = /^\/sync-issues\/([^/]+)$/.exec(path);
      const target = m ? issues.find((i) => i.id === m[1]) : undefined;
      if (target) return send(route, 200, target);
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
  expect(await page.locator('main .primary').count()).toBeLessThanOrEqual(1);
  const text = await page.locator('body').innerText();
  for (const s of SECRETS) expect(text, 'no secret or refused host on screen').not.toContain(s);
}

test.describe('SS-PLAT-295 sign-in failures in plain words', () => {
  for (const width of [1440, 390] as const) {
    test(`SS-PLAT-295: the inbox names every sign-in failure in plain words @ ${String(width)} [T-0320]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page);
      await open(page, '/settings/sync-issues', width);
      const table = page.getByRole('table', { name: 'Sync issues' });
      await expect(table.getByRole('row')).toHaveCount(CODES.length + 2);
      for (const [n, code] of CODES.entries()) {
        await expect(table.getByRole('row').nth(n + 1), code).toContainText(`Invoice ${ref(n)}`);
        await expect(table.getByRole('row').nth(n + 1), code).toContainText(CAUSES[code].heading);
      }
      await expect(table.getByRole('row').nth(CODES.length + 1)).toContainText(
        'The Salesforce connection has no signing key',
      );
      await expect(table).not.toContainText('Something went wrong while sending');
      await assertPage(page, width);
      await evidence('SS-PLAT-295', `inbox-sign-in-failures-${String(width)}`);
      expect(f.errors).toEqual([]);
    });

    test(`SS-PLAT-295: an untrusted instance address says who checks what @ ${String(width)} [T-0320]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page);
      const n = CODES.indexOf('untrusted_instance_url');
      await open(page, '/settings/sync-issues', width);
      await page.getByRole('link', { name: `Invoice ${ref(n)}` }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(
        `Invoice ${ref(n)} was not sent to Salesforce`,
      );
      const what = page.getByRole('region', { name: 'What went wrong' });
      await expect(what).toContainText(
        "Salesforce named an address that is not your org's My Domain",
      );
      await expect(what).toContainText(
        "LedgerForce sent nothing to that address. Whoever runs your LedgerForce server checks that the Salesforce connection is for your org and saves it again; your Salesforce admin checks the org's My Domain in Setup (it ends in .my.salesforce.com). Then retry.",
      );
      await expect(what).toContainText('Retrying alone will not help');
      await expect(what.getByRole('definition').first()).toHaveText('untrusted_instance_url');
      await expect(what).toContainText('salesforce auth failed (untrusted_instance_url)');
      await assertPage(page, width);
      await evidence('SS-PLAT-295', `untrusted-instance-detail-${String(width)}`);
      expect(f.errors).toEqual([]);
    });
  }

  test('SS-PLAT-295: not pre-authorised and a missing key name the Salesforce admin and the server operator [T-0320]', async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page);
    await open(page, '/settings/sync-issues', 1440);
    await page.getByRole('link', { name: `Invoice ${ref(0)}` }).click();
    const what = page.getByRole('region', { name: 'What went wrong' });
    await expect(what).toContainText(
      'Salesforce has not approved LedgerForce for the integration user',
    );
    await expect(what).toContainText(
      "Your Salesforce admin: in Setup, set the LedgerForce External Client App to admin-approved users and give the integration user the app's permission set. Then retry.",
    );
    await expect(what.getByRole('definition').first()).toHaveText('not_preauthorized');
    await assertPage(page, 1440);
    await evidence('SS-PLAT-295', 'not-preauthorised-detail-1440');
    await open(page, '/settings/sync-issues', 390);
    await page.getByRole('link', { name: `Invoice ${CONFIG_REF}` }).click();
    await expect(what).toContainText('The Salesforce connection has no signing key');
    await expect(what).toContainText('whoever runs your LedgerForce server');
    await assertPage(page, 390);
    await evidence('SS-PLAT-295', 'missing-signing-key-detail-390');
    expect(f.errors).toEqual([]);
  });
});
