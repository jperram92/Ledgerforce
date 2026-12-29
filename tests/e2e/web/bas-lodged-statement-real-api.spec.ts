/**
 * SS-PLAT-560 — T-0464 accounting review 1 B1 (ADR-0140 A11, DL-1784): the statement form works
 * against the real API. The page is served by Vite; every API call it makes goes, unchanged, to
 * the real NestJS API (apps/api/e2e/real-api-server.ts: SWC build, migrated throw-away
 * PostgreSQL, a lodged October BAS that left out a variation decrease). `page.route` only forwards
 * the request to the API's port (the page and the API are one origin in production); nothing is
 * faked. Review 1 found that the faked spec (bas-lodged-statement.spec.ts) accepted a form body the
 * API refused: G7 and G18.
 *
 * The preparer opens October, sees LedgerForce's stored labels as presented on the BAS, ticks the
 * decrease as claimed and checked, and records the statement; the API stores it (201) and the page
 * shows the version with its labels. A revision is refused until it is confirmed as lodged with
 * the ATO, then recorded with its ATO reference.
 *
 * Re-review 2 (ADR-0140 A13, DL-1807): October records that it reported $10.00 less GST to correct
 * September's labels (R1's remedy); the API stores the correction with the record (201) and the
 * page lists it with the record.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from '@playwright/test';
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
// One API and one database for the file: the tests run in order on the same October BAS.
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

async function open(page: Page, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/reports/bas?from=2026-10-01&to=2026-10-31`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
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

test('SS-PLAT-560 the form body is accepted by the real API: labels as presented (G7, G18), claimed and checked @ 1440 [T-0464 review 1 B1]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  await open(page, 1440);
  const form = page.getByRole('form', { name: 'Record what was lodged' });
  await expect(form).toBeVisible();
  await expect(form).toContainText('LedgerForce does not send anything to the ATO');
  // Prefilled with the stored labels as presented on the BAS: G7 and G18 are there, none negative.
  await expect(form.getByLabel(/^G7 /)).toBeVisible();
  await expect(form.getByLabel(/^G18 /)).toBeVisible();
  await expect(form.getByLabel(/^1A /)).toHaveValue(/^\d+\.\d\d$/);
  await form.getByRole('checkbox', { name: /BAS-7/ }).check();
  await form.getByRole('checkbox', { name: /I checked this against the BAS as lodged/ }).check();
  await form.getByLabel('Reason').fill('The BAS as lodged claimed BAS-7');
  await accessible(page, 1440);
  await evidence('SS-PLAT-560', 'bas-statement-real-api-form-1440');
  const saved = page.waitForResponse((r) =>
    r.url().endsWith(`/tax/bas/lodgements/${real.lodgementId}/statements`),
  );
  await form.getByRole('button', { name: 'Record what was lodged' }).click();
  expect((await saved).status()).toBe(201);
  const body = f.posted[0] as Record<string, unknown>;
  expect(Object.keys(body['labels'] as object)).toEqual(expect.arrayContaining(['G7', 'G18']));
  expect(body['checked']).toEqual([
    { source_type: 'single_supply_variation', source_id: real.variation },
  ]);
  const history = page.getByRole('table', { name: 'Versions of the lodgement record' });
  await expect(history.getByRole('row')).toHaveCount(3);
  await expect(history).toContainText('Entered as lodged');
  await expect(history).toContainText('G7 0.00');
  await expect(history).toContainText('(prepared by LedgerForce)');
  await accessible(page, 1440);
  await evidence('SS-PLAT-560', 'bas-statement-real-api-recorded-1440');
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-562 a revision needs the confirmation that it was lodged with the ATO; then it is recorded with its reference @ 390 [T-0464 review 1 M6]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  await open(page, 390);
  const form = page.getByRole('form', { name: 'Record what was lodged' });
  await form.getByRole('radio', { name: /Revision/ }).check();
  await expect(form.getByRole('note')).toContainText('Lodge the revision with the ATO first');
  await expect(form.getByRole('group', { name: 'Labels as revised' })).toBeVisible();
  await form.getByLabel('Revised with the ATO on').fill('2026-12-01');
  await form.getByLabel('Reason').fill('Revised with the ATO to leave BAS-7 out');
  await form.getByRole('checkbox', { name: /BAS-7/ }).uncheck();
  await form.getByRole('button', { name: 'Record what was lodged' }).click();
  await expect(form.getByRole('alert')).toContainText('sends nothing to the ATO');
  await form.getByRole('checkbox', { name: 'This revision was lodged with the ATO' }).check();
  await form.getByLabel('ATO reference (optional)').fill('R-2026-77');
  await accessible(page, 390);
  await evidence('SS-PLAT-562', 'bas-statement-real-api-revision-390');
  await form.getByRole('button', { name: 'Record what was lodged' }).click();
  const history = page.getByRole('table', { name: 'Versions of the lodgement record' });
  await expect(history).toContainText('ATO reference R-2026-77');
  await expect(history.getByRole('row')).toHaveCount(4);
  await accessible(page, 390);
  await evidence('SS-PLAT-562', 'bas-statement-real-api-revised-390');
  expect(f.posted).toHaveLength(2);
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-560 October records the GST correction of September it reported, as the warning advises, sending no answers it did not change @ 1440 and 390 [T-0464 re-review 2 R1, re-review 3 m1]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  for (const [i, width] of [1440, 390].entries()) {
    await open(page, width);
    const form = page.getByRole('form', { name: 'Record what was lodged' });
    const fieldset = form.getByRole('group', {
      name: 'Corrections of earlier BASs this BAS reported',
    });
    if (i === 0) {
      await fieldset.getByRole('button', { name: 'Add a correction of an earlier BAS' }).click();
      const row = fieldset.getByRole('group', { name: 'Correction 1' });
      await expect(row.getByLabel('Earlier BAS')).toHaveValue(real.septemberId);
      await row.getByLabel('Reported on this BAS as').selectOption('less');
      await row.getByLabel('GST amount').fill('10.00');
      await form.getByLabel('Reason').fill('September over-reported 1A by $10.00, corrected here');
      await accessible(page, width);
      await evidence('SS-PLAT-560', `bas-statement-real-api-correction-form-${String(width)}`);
      const saved = page.waitForResponse((r) =>
        r.url().endsWith(`/tax/bas/lodgements/${real.lodgementId}/statements`),
      );
      await form.getByRole('button', { name: 'Record what was lodged' }).click();
      expect((await saved).status()).toBe(201);
      expect((f.posted.at(-1) as Record<string, unknown>)['corrections']).toEqual([
        { kind: 'labels', source_lodgement_id: real.septemberId, amount: '-10.00' },
      ]);
      // Re-review 3 m1: no answer was changed, so no `checked` list is sent (the record keeps its
      // answers).
      expect(f.posted.at(-1)).not.toHaveProperty('checked');
    }
    const included = page.getByRole('list', { name: 'Corrections of earlier BASs in this record' });
    await expect(included).toContainText(
      '$10.00 less GST for the BAS for 1 Sept 2026 to 30 Sept 2026',
    );
    await accessible(page, width);
    await evidence('SS-PLAT-560', `bas-statement-real-api-correction-recorded-${String(width)}`);
  }
  expect(f.errors).toEqual([]);
});
