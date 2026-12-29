/**
 * SS-PLAT-589, SS-PLAT-590, SS-PLAT-591 (T-0537) and SS-PLAT-592 (T-0124 AC-1), against the real
 * API (apps/api/e2e/payments-api-server.ts): a company converted on 1 Nov 2026 with two Acme
 * invoices from the old system (INV-0991 1,375.00, INV-1004 550.00) and the Harbour November
 * statement, used by the Owner.
 *
 * - 589/592: the Receipts page records a customer payment that pays an invoice from the old system
 *   (listed "from your old system"), deposited to the bank account; the part not allocated is
 *   explained in one sentence.
 * - 591: entering the same customer and amount again shows "Is this the same payment?", and saving
 *   needs the "different payment" tick.
 * - 590: the money-in bank line "Direct credit Acme" (1,375.00): the transaction form names Acme's
 *   INV-0991 as owing exactly this amount, says an entry without a GST code is in no BAS, and the
 *   payment is recorded from the line and matched to it, paying INV-0991.
 * Each at 1440 and 390 with axe (WCAG 2.2 AA) and no horizontal scroll.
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
  accountId: string;
  statementId: string;
  lineId: string;
};

test.use({ evidenceTaskId: 'T-0537', timezoneId: 'Australia/Sydney', locale: 'en-AU' });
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
  child = spawn(process.execPath, [join(ROOT, 'apps', 'api', 'e2e', 'payments-api-server.ts')], {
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

/** Every API call of the page goes to the real API with the Owner's session. */
async function realApi(page: Page) {
  const errors: string[] = [];
  const posted: unknown[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (409|422)/.test(m.text())) errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.context().addCookies([{ name: 'lf_session', value: real.cookie, url: origin }]);
  await page.route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|accounts|ar|bank-rec|gl|tax|users|sod)(\/|$)/.test(url.pathname),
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

async function open(page: Page, path: string, width: number) {
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${path}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await page.evaluate(() => document.fonts.ready);
}

test('SS-PLAT-589 SS-PLAT-592 a customer payment on the Receipts page pays an invoice from the old system; the unallocated part is explained @ 1440 and 390 [T-0537 AC-1, T-0124 AC-1]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  for (const width of [1440, 390]) {
    await open(page, '/sales/receipts', width);
    await page.getByRole('button', { name: 'Record a payment from a customer' }).click();
    await page.getByLabel('Customer').selectOption({ label: 'Acme Pty Ltd' });
    const old = page.getByRole('checkbox', {
      // INV-1004 is paid at 1440; INV-0991 (paid from the bank line below) is still listed at 390.
      name:
        width === 1440
          ? /INV-1004, from your old system, dated 15 Oct 2026: still owing/
          : /INV-0991, from your old system, dated 15 Sept 2026: still owing/,
    });
    await expect(old).toBeVisible();
    await expect(
      page.getByText(/GST on it is not in this BAS unless the invoice it pays/),
    ).toBeVisible();
    if (width === 1440) {
      await page.getByLabel('Date received').fill('2026-11-20');
      await page.getByLabel('Amount', { exact: true }).fill('600.00');
      await old.check();
      await expect(page.getByLabel('Amount paid on INV-1004')).toHaveValue('550.00');
      await expect(page.getByLabel('Bank account')).toContainText('Operating ***678');
      await accessible(page, width);
      await evidence('SS-PLAT-592', `receipts-record-payment-old-invoice-${String(width)}`);
      await page.getByRole('button', { name: 'Record payment' }).click();
      const done = page.getByRole('status').filter({ hasText: /Payment .* recorded/ });
      await expect(done).toBeVisible();
      await expect(done).toContainText(
        '50.00 of this payment is not allocated to an invoice. GST on it is not in this BAS unless the invoice it pays is already counted',
      );
      await accessible(page, width);
      await evidence('SS-PLAT-589', `receipts-payment-recorded-unallocated-${String(width)}`);
    } else {
      await accessible(page, width);
      await evidence('SS-PLAT-592', `receipts-record-payment-old-invoice-${String(width)}`);
    }
  }
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-591 the same customer and amount within 7 days asks "Is this the same payment?" @ 1440 and 390 [T-0537]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  for (const width of [1440, 390]) {
    await open(page, '/sales/receipts', width);
    await page.getByRole('button', { name: 'Record a payment from a customer' }).click();
    await page.getByLabel('Customer').selectOption({ label: 'Acme Pty Ltd' });
    await page.getByLabel('Date received').fill('2026-11-22');
    await page.getByLabel('Amount', { exact: true }).fill('600.00');
    const twins = page.getByRole('group', { name: 'Is this the same payment?' });
    await expect(twins).toBeVisible();
    await expect(twins).toContainText('600.00 received 20 Nov 2026');
    const save = page.getByRole('button', { name: 'Record payment' });
    await expect(save).toBeDisabled();
    await page.getByLabel('This is a different payment: record it as well.').check();
    await expect(save).toBeEnabled();
    await accessible(page, width);
    await evidence('SS-PLAT-591', `receipts-same-payment-${String(width)}`);
  }
  expect(f.errors).toEqual([]);
});

test('SS-PLAT-590 a money-in bank line: the double-count warning, the GST note, and the payment recorded from the line @ 1440 and 390 [T-0537 AC-2, AC-3]', async ({
  page,
  evidence,
}) => {
  const f = await realApi(page);
  const path = `/bank/match/transaction?account=${real.accountId}&statement=${real.statementId}&line=${real.lineId}`;
  for (const width of [390, 1440]) {
    await open(page, path, width);
    await expect(
      page.getByText(
        'This may be a customer payment: Acme Pty Ltd owes exactly this amount on INV-0991. If it is, record it as a customer payment instead: entered here it would count the sale twice.',
      ),
    ).toBeVisible();
    await expect(
      page.getByText(
        'This entry has no GST code, so it will not be in your BAS. Record customer payments as receipts and supplier costs as bills.',
      ),
    ).toBeVisible();
    const region = page.getByRole('region', { name: 'A customer payment?' });
    await region.getByLabel('Customer').selectOption({ label: 'Acme Pty Ltd' });
    await region.getByRole('checkbox', { name: /INV-0991, from your old system/ }).check();
    await expect(region.getByLabel('Amount paid on INV-0991')).toHaveValue('1375.00');
    await expect(region.getByText(/several customers cannot be recorded here yet/)).toBeVisible();
    await accessible(page, width);
    await evidence('SS-PLAT-590', `bank-line-customer-payment-${String(width)}`);
    if (width === 1440) {
      await region.getByRole('button', { name: 'Record the payment and match the line' }).click();
      await expect(
        page
          .getByRole('status')
          .filter({ hasText: 'Recorded as a customer payment. The line is matched to it.' }),
      ).toBeVisible();
      await accessible(page, width);
      await evidence('SS-PLAT-590', `bank-line-payment-matched-${String(width)}`);
    }
  }
  expect(f.errors).toEqual([]);
});
