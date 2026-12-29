/**
 * SS-PLAT-568, SS-PLAT-569 — T-0465 (RQ-0268, ADR-0140 A12, DL-1798..DL-1800), against the real
 * API (apps/api/e2e/real-api-server.ts with LF_E2E_SEED=lodged-change): September is recorded as
 * lodged, then a contract receipt dated 15 September (GST $1,000.00) is posted.
 *
 * - SS-PLAT-568: September's page shows the change since it was recorded, found by what its record
 *   included, with what it does to the GST; November (not yet lodged) warns that September changed
 *   and that GST is under-paid, with the next step.
 * - SS-PLAT-569: the person answers on September's page that November includes it; November then
 *   lists it, includes it in its figures and explains it in the GST reconciliation, and warns no
 *   more; September shows the answer.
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
  /** The lodged September BAS, whose period changed after it was recorded. */
  septemberId: string;
};

test.use({ evidenceTaskId: 'T-0465', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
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
    env: { ...process.env, LF_E2E_PUBLIC_ORIGIN: origin, LF_E2E_SEED: 'lodged-change' },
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

const open = async (page: Page, width: number, from: string, to: string) => {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}/reports/bas?from=${from}&to=${to}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
};
const SEP = ['2026-09-01', '2026-09-30'] as const;
const NOV = ['2026-11-01', '2026-11-30'] as const;

test('SS-PLAT-568 a lodged period lists its change since it was recorded, and a later BAS warns @ 1440 and 390 [T-0465]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  for (const width of [1440, 390]) {
    await open(page, width, ...SEP);
    const section = page.getByRole('region', {
      name: 'Changes since this BAS was recorded as lodged',
    });
    await expect(section).toBeVisible();
    await expect(section).toContainText('found by what the lodgement record included');
    const changes = section.getByRole('table', { name: 'Changes since this BAS was recorded' });
    const row = changes.getByRole('row', { name: /15 Sept? 2026/ });
    await expect(row).toContainText('1,000.00');
    await expect(row).toContainText('Needs an answer');
    await expect(section).toContainText(/GST under-paid on this BAS as lodged: \$?1,000\.00/);
    await expect(
      section.getByRole('form', { name: 'Answer the changes' }).getByRole('checkbox'),
    ).toHaveCount(1);
    await accessible(page, width);
    await evidence('SS-PLAT-568', `bas-lodged-period-changes-${String(width)}`);

    await open(page, width, ...NOV);
    await expect(
      page.getByRole('heading', { name: 'A lodged BAS period changed after it was recorded' }),
    ).toBeVisible();
    await expect(page.getByText(/GST is under-paid by \$1000\.00 on the BAS for/)).toBeVisible();
    await expect(page.getByText(/ask your registered tax or BAS agent/).first()).toBeVisible();
    await accessible(page, width);
    await evidence('SS-PLAT-568', `bas-lodged-period-changed-warning-${String(width)}`);
  }
  await page.unrouteAll({ behavior: 'wait' });
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-569 the change is answered as included in a later BAS, which lists it and explains it @ 1440 and 390 [T-0465]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  await open(page, 1440, ...SEP);
  const form = page.getByRole('form', { name: 'Answer the changes' });
  await form.getByRole('checkbox', { name: /15 Sept? 2026/ }).check();
  await form.getByRole('radio', { name: /Included in a later BAS/ }).check();
  await form.getByLabel('Later BAS from').fill('2026-11-01');
  await form.getByLabel('Later BAS to').fill('2026-11-30');
  await form.getByLabel('Reason').fill('Agreed with our BAS agent: November carries it');
  const saved = page.waitForResponse((r) => r.url().includes('/changes/answers'));
  await form.getByRole('button', { name: 'Record the answer' }).click();
  expect((await saved).status()).toBe(201);
  const body = f.posted.at(-1) as Record<string, unknown>;
  expect(body).toMatchObject({
    answer: 'included_later',
    later_from: '2026-11-01',
    later_to: '2026-11-30',
  });
  expect(body['keys']).toHaveLength(1);
  const section = page.getByRole('region', {
    name: 'Changes since this BAS was recorded as lodged',
  });
  await expect(section.getByRole('row', { name: /15 Sept? 2026/ })).toContainText(
    'To be included in the BAS for 1 Nov 2026 to 30 Nov 2026',
  );
  for (const width of [1440, 390]) {
    await open(page, width, ...SEP);
    await expect(section.getByRole('row', { name: /15 Sept? 2026/ })).toContainText(
      'To be included in the BAS for 1 Nov 2026 to 30 Nov 2026',
    );
    await accessible(page, width);
    await evidence('SS-PLAT-569', `bas-lodged-change-answered-${String(width)}`);

    await open(page, width, ...NOV);
    const included = page.getByRole('region', {
      name: 'Changes of earlier lodged periods included in this BAS',
    });
    await expect(included.getByRole('row', { name: /15 Sept? 2026/ })).toContainText('1,000.00');
    await expect(included).toContainText('1 Sept 2026 to 30 Sept 2026');
    await expect(
      page
        .getByRole('table', { name: 'GST reconciliation' })
        .getByRole('row', { name: /changes of earlier lodged periods included/ }),
    ).toContainText('1,000.00');
    await expect(
      page.getByRole('heading', { name: 'A lodged BAS period changed after it was recorded' }),
    ).toHaveCount(0);
    await accessible(page, width);
    await evidence('SS-PLAT-569', `bas-included-changes-${String(width)}`);
  }
  await page.unrouteAll({ behavior: 'wait' });
  expect(f.errors).toEqual([]);
});
