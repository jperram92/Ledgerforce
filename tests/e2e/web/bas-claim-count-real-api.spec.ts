/**
 * SS-PLAT-561 — T-0464 accounting re-review 4 u2, u3 (ADR-0140 A13 R30d, DL-1840), against the real
 * API (apps/api/e2e/real-api-server.ts; see bas-lodged-statement-real-api.spec.ts for the set-up):
 * October's record claims the BAS-7 decrease (GST 100.00, no adjustment note); November is lodged
 * and its record pays that one claim back, so the decrease is claimed less than once.
 *
 * - u2: November shows the claim count warning under its heading (no warning without one).
 * - v1 (re-review 5, DL-1847): December's waiting list says to claim the decrease by hand, never
 *   that LedgerForce carries it (October's record still claims it).
 * - u3: November's statement form shows the payback its record holds (the decrease is no longer an
 *   open double claim) and sends exactly that; it never sends a correction it does not show.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { AxeBuilder } from '@axe-core/playwright';
import type { APIRequestContext, Page } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';

const ROOT = resolve(import.meta.dirname, '..', '..', '..');
const WEB = join(ROOT, 'apps', 'web');

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';
let child: ChildProcessWithoutNullStreams | undefined;
let real: {
  api: string;
  cookie: string;
  companyId: string;
  lodgementId: string;
  variation: string;
  /** T-0464 re-review 2: the lodged September BAS, an earlier BAS October can correct. */
  septemberId: string;
};

test.use({ evidenceTaskId: 'T-0464', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
test.describe.configure({ mode: 'serial', timeout: 300_000 });

test.beforeAll(async () => {
  test.setTimeout(300_000);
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
  child = spawn(process.execPath, [join(ROOT, 'apps', 'api', 'e2e', 'real-api-server.ts')], {
    cwd: join(ROOT, 'apps', 'api'),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, LF_E2E_PUBLIC_ORIGIN: origin },
  });
  let err = '';
  child.stderr.on('data', (d: Buffer) => {
    err += d.toString();
  });
  const line = await new Promise<string>((ok, fail) => {
    const rl = createInterface({ input: child?.stdout ?? process.stdin });
    rl.once('line', ok);
    child?.once('exit', (code) => {
      fail(new Error(`real API exited (${String(code)}): ${err}`));
    });
  });
  real = JSON.parse(line) as typeof real;
});

test.afterAll(async () => {
  await server?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  if (child && child.exitCode === null) {
    const exited = new Promise((ok) => child?.once('exit', ok));
    child.stdin.end();
    await exited;
  }
});

/** Every API call of the page goes to the real API with the accountant's session. */
async function realApi(page: Page) {
  const errors: string[] = [];
  const posted: unknown[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (409|422)/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.context().addCookies([{ name: 'lf_session', value: real.cookie, url: origin }]);
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (req.method() === 'POST') posted.push(req.postDataJSON());
      const response = await route.fetch({
        url: `${real.api}${url.pathname}${url.search}`,
        headers: await req.allHeaders(),
      });
      await route.fulfill({ response });
    },
  );
  return { errors, posted };
}

async function accessible(page: Page, width: number) {
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

/** A POST to the real API as the accountant (set-up of the history; the page is not involved). */
async function post(request: APIRequestContext, path: string, data: Record<string, unknown>) {
  const r = await request.post(`${real.api}${path}`, {
    headers: {
      cookie: `lf_session=${real.cookie}`,
      origin,
      'idempotency-key': crypto.randomUUID(),
      'content-type': 'application/json',
    },
    data,
  });
  expect(r.status(), `${path}: ${await r.text()}`).toBeLessThan(300);
  return (await r.json()) as Record<string, unknown>;
}

let novemberId = '';
const decrease = () => ({ source_type: 'single_supply_variation', source_id: real.variation });

async function openNovember(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/reports/bas?from=2026-11-01&to=2026-11-30`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

test('SS-PLAT-561 the claim count warning has its heading, and the form shows and sends the payback its record holds @ 1440 and 390 [T-0464 re-review 4 u2 u3]', async ({
  page,
  request,
  evidence,
}) => {
  await post(request, `/tax/bas/lodgements/${real.lodgementId}/statements`, {
    company_id: real.companyId,
    kind: 'entered',
    reason: 'October claimed BAS-7',
    claimed: [decrease()],
    checked: [decrease()],
  });
  const nov = await post(request, '/tax/bas/lodgements', {
    company_id: real.companyId,
    from: '2026-11-01',
    to: '2026-11-30',
    lodged_on: '2026-12-21',
  });
  novemberId = String(nov['lodgement_id']);
  await post(request, `/tax/bas/lodgements/${novemberId}/statements`, {
    company_id: real.companyId,
    kind: 'entered',
    reason: 'November paid the claim back',
    claimed: [],
    corrections: [
      {
        kind: 'double_claim',
        source_lodgement_id: real.lodgementId,
        ...decrease(),
        amount: '100.00',
      },
    ],
  });
  const f = await realApi(page);
  for (const width of [1440, 390]) {
    await openNovember(page, width);
    // u2: the warning is shown under its heading.
    const heading = page.getByRole('heading', {
      name: 'Not claimed exactly once: check the claim count',
    });
    await expect(heading).toBeVisible();
    await expect(page.getByText(/Next step: get the adjustment note first/)).toBeVisible();
    await expect(page.getByText('The other lodged BAS in the count:')).toBeVisible();
    await expect(page.getByText(/Period without a lodgement record/)).toHaveCount(0);
    // u3: the payback the record holds is shown in its row.
    const form = page.getByRole('form', { name: 'Record what was lodged' });
    const row = form
      .getByRole('group', { name: 'Corrections of earlier BASs this BAS reported' })
      .getByRole('group', { name: 'Correction 1' });
    await expect(row.getByLabel('Earlier BAS')).toHaveValue(real.lodgementId);
    const paid = row.getByLabel('Decrease paid back (its GST)');
    await expect(paid).toHaveValue(`single_supply_variation:${real.variation}`);
    await expect(paid.locator('option:checked')).toContainText('BAS-7');
    await accessible(page, width);
    await evidence('SS-PLAT-561', `bas-claim-count-heading-payback-${String(width)}`);
  }
  // It sends exactly what it shows.
  const form = page.getByRole('form', { name: 'Record what was lodged' });
  await form.getByRole('radio', { name: /^Correction/ }).check();
  await form.getByLabel('Reason').fill('Typo in the reason only');
  const saved = page.waitForResponse((r) =>
    r.url().endsWith(`/tax/bas/lodgements/${novemberId}/statements`),
  );
  await form.getByRole('button', { name: 'Record what was lodged' }).click();
  expect((await saved).status()).toBe(201);
  expect((f.posted.at(-1) as Record<string, unknown>)['corrections']).toEqual([
    {
      kind: 'double_claim',
      source_lodgement_id: real.lodgementId,
      ...decrease(),
      amount: '100.00',
    },
  ]);
  // The page reloads the BAS after saving; let that request finish before the test ends.
  await expect(page.getByRole('table', { name: 'Versions of the lodgement record' })).toContainText(
    'Typo in the reason only',
  );
  await page.unrouteAll({ behavior: 'wait' });
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-561 the waiting list does not promise a carry for a decrease a record still claims @ 1440 and 390 [T-0464 re-review 5 v1]', async ({
  page,
  evidence,
}) => {
  // After the test above: October claims BAS-7 and November pays it back, with no note held.
  // October's record still claims it, so LedgerForce does not carry it in once the note is held.
  const f = await realApi(page);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
    await page.goto(`${origin}/reports/bas?from=2026-12-01&to=2026-12-31`);
    await expect(page.locator('h1')).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready);
    const row = page.getByRole('row', { name: /BAS-7/ }).filter({ hasText: 'Get the note' });
    await expect(row).toContainText(
      'Get the note. Then check the claim count here: LedgerForce does not carry this one in by itself.',
    );
    await expect(row).not.toContainText('LedgerForce carries the decrease');
    // The section's opening text promises no carry either.
    const section = page.getByRole('region', {
      name: 'Earlier decreases still waiting for an adjustment note',
    });
    await expect(section).toContainText(
      'A decrease a lodged BAS record still claims is not carried in by LedgerForce',
    );
    await expect(section).not.toContainText('LedgerForce carries it in then');
    await accessible(page, width);
    await evidence('SS-PLAT-561', `bas-waiting-claim-by-hand-${String(width)}`);
  }
  await page.unrouteAll({ behavior: 'wait' });
  expect(f.errors).toEqual([]);
});
