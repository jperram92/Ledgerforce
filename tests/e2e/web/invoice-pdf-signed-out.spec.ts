/**
 * T-0469 (T-0441 security review I-6, DL-1646, DL-1735): "Download PDF" when the session has
 * expired on the invoice page. Same harness as invoice-pdf.spec.ts: the app is served by Vite
 * in-process; the PDF route is a Vite middleware standing in for `GET /ar/invoices/:id/pdf`, and
 * while "expired" it answers exactly as the API does — the API's own `invoicePdfSignInTarget`
 * (DL-1607) decides between `303 See Other` to sign-in (a top-level navigation) and the 401 JSON
 * (anything else, e.g. an `<a download>` Chromium fetches with `Sec-Fetch-Dest: empty`).
 *
 * SS-PLAT-525 — with an expired session, every way of opening "Download PDF" — a plain click,
 *   Enter, a middle click, Ctrl/Shift/Alt-click and the link opened in a new tab — ends on the
 *   sign-in page that returns to the invoice page, and no file is saved (never the 401 JSON);
 *   after signing in, the invoice page downloads the PDF; signed in, a middle click still
 *   downloads the PDF. At 1440 and 390 with axe WCAG 2.2 AA; screenshots in
 *   .agent/evidence/T-0469/.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import type { Download, Page, Route } from '@playwright/test';
import { createViteServer } from 'vitest/node';
import { test, expect } from '@ledgerforce/testing/evidence';
import { invoicePdfSignInTarget } from '../../../apps/api/src/auth/sign-in-redirect.filter.ts';
import { ROLE_TEMPLATES } from '../../../packages/shared/src/rbac/index.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'apps', 'web');
const id = (n: number) => `01900000-0000-7000-8000-${n.toString(16).padStart(12, '0')}`;
const CO = id(0x469c1);
const ACME = id(0x469a1);
const POSTED = id(0x46902);
const PDF = Buffer.from('%PDF-1.7\n% T-0469\n1 0 obj << >> endobj\n%%EOF\n');
const HREF = `/ar/invoices/${POSTED}/pdf?company_id=${CO}`;
const BACK = `/sales/invoices/${POSTED}?company_id=${CO}`;

let server: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';
/** While true the session has expired: the API's PDF route and /auth answer as signed out. */
let expired = false;
/** What the PDF route answered: 200, 303 or 401, with the request's Sec-Fetch-Dest. */
const answers: { status: number; dest: string }[] = [];

test.use({ evidenceTaskId: 'T-0469', timezoneId: 'Australia/Sydney', locale: 'en-AU' });

test.beforeAll(async () => {
  server = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    plugins: [
      {
        name: 'fake-invoice-pdf-session',
        configureServer(s) {
          s.middlewares.use((req, res, next) => {
            const url = new URL(req.url ?? '/', 'http://x');
            if (url.pathname !== `/ar/invoices/${POSTED}/pdf`) {
              next();
              return;
            }
            const dest = String(req.headers['sec-fetch-dest'] ?? '');
            if (expired) {
              const fake = {
                method: req.method,
                headers: req.headers,
                params: { id: POSTED },
                query: { company_id: url.searchParams.get('company_id') },
              } as unknown as Parameters<typeof invoicePdfSignInTarget>[0];
              // The guard's 401 for an expired session, as the filter receives it.
              const expiredError = {
                getResponse: () => ({ error: 'session_expired' }),
              } as unknown as Parameters<typeof invoicePdfSignInTarget>[1];
              const target = invoicePdfSignInTarget(fake, expiredError);
              if (target) {
                answers.push({ status: 303, dest });
                res.writeHead(303, { location: target, 'cache-control': 'no-store' });
                res.end();
                return;
              }
              answers.push({ status: 401, dest });
              res.writeHead(401, { 'content-type': 'application/json' });
              res.end(JSON.stringify({ error: 'session_expired', message: 'sign in again' }));
              return;
            }
            answers.push({ status: 200, dest });
            res.writeHead(200, {
              'content-type': 'application/pdf',
              'content-length': String(PDF.length),
              'content-disposition': 'attachment; filename="INV-000469.pdf"',
              'cache-control': 'no-store',
            });
            res.end(PDF);
          });
        },
      },
    ],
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

const detail = {
  id: POSTED,
  invoice_no: 'INV-000469',
  status: 'posted',
  kind: 'standard',
  pricing: 'exclusive',
  party_id: ACME,
  party_name: 'Acme Pty Ltd',
  issue_date: '2026-11-01',
  due_date: '2026-11-15',
  entry_id: id(0x469e1),
  net_total: '400.0000',
  tax_total: '40.0000',
  gross_total: '440.0000',
  warnings: [],
  lines: [
    {
      line_no: 1,
      description: 'Professional services',
      quantity: '1.0000',
      unit_price: '400.0000',
      tax_code: 'GST',
      net: '400.0000',
      tax: '40.0000',
      gross: '440.0000',
    },
  ],
};

interface Fake {
  errors: string[];
  downloads: Download[];
}

async function fakeApi(page: Page): Promise<Fake> {
  const f: Fake = { errors: [], downloads: [] };
  const watch = (p: Page) => {
    p.on('download', (d) => f.downloads.push(d));
    p.on('pageerror', (e) => f.errors.push(String(e)));
  };
  watch(page);
  page.context().on('page', watch);
  page.on('console', (m) => {
    if (m.type() === 'error' && !/status of (401|403|404)/.test(m.text())) f.errors.push(m.text());
  });
  const send = (route: Route, status: number, body: unknown) =>
    route.fulfill({ status, json: body });
  const perms: readonly string[] = ROLE_TEMPLATES.ar_clerk.permissions;
  await page.context().route(
    (url) =>
      url.origin === origin &&
      /^\/(auth|companies|ar)(\/|$)/.test(url.pathname) &&
      !url.pathname.endsWith('/pdf'),
    async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (expired) return send(route, 401, { error: 'session_expired' });
      if (path === '/auth/me')
        return send(route, 200, {
          tenant_id: 't-harbour',
          user_id: id(0x46911),
          display_name: 'Lena Ortiz',
        });
      if (path === '/auth/me/access')
        return send(route, 200, { roles: ['ar_clerk'], permissions: perms });
      if (path === '/companies')
        return send(route, 200, [{ id: CO, name: 'Harbour & Co Pty Ltd', base_currency: 'AUD' }]);
      if (path === `/ar/invoices/${POSTED}`) return send(route, 200, detail);
      return send(route, 404, { error: 'not_found' });
    },
  );
  return f;
}

async function openInvoice(page: Page, width: number) {
  expired = false;
  await page.setViewportSize({ width, height: width > 600 ? 900 : 844 });
  await page.goto(`${origin}${BACK}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Invoice INV-000469' })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  answers.length = 0;
}

const pdfLink = (page: Page) =>
  page.getByRole('region', { name: 'Documents' }).getByRole('link', { name: 'Download PDF' });

/** The sign-in page that returns to the invoice page, in this tab or a tab the click opened. */
async function signInPage(page: Page): Promise<Page> {
  const ctx = page.context();
  await expect
    .poll(
      () =>
        ctx
          .pages()
          .find((p) => new URL(p.url()).pathname === '/sign-in')
          ?.url() ?? '',
      {
        timeout: 10_000,
        message: `a sign-in page (PDF route answers so far: ${JSON.stringify(answers)})`,
      },
    )
    .not.toBe('');
  const p = ctx.pages().find((x) => new URL(x.url()).pathname === '/sign-in');
  if (!p) throw new Error('no sign-in page');
  expect(new URL(p.url()).searchParams.get('return_to')).toBe(BACK);
  await expect(p.getByRole('heading', { level: 1, name: 'Sign in to LedgerForce' })).toBeVisible();
  await expect(p.getByRole('status')).toHaveText(
    'Sign in to continue. You will come back to the page you opened.',
  );
  return p;
}

async function axe(page: Page, width: number) {
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

/** Closes every tab but the first, so the next case starts from one invoice page. */
async function closeOthers(page: Page) {
  for (const p of page.context().pages()) if (p !== page) await p.close();
}

type Opener = (page: Page) => Promise<void>;
const OPENERS: [string, Opener][] = [
  ['a plain click', (p) => pdfLink(p).click()],
  [
    'Enter',
    async (p) => {
      await pdfLink(p).focus();
      await p.keyboard.press('Enter');
    },
  ],
  ['a middle click', (p) => pdfLink(p).click({ button: 'middle' })],
  ['Ctrl-click', (p) => pdfLink(p).click({ modifiers: ['ControlOrMeta'] })],
  ['Shift-click', (p) => pdfLink(p).click({ modifiers: ['Shift'] })],
  ['Alt-click', (p) => pdfLink(p).click({ modifiers: ['Alt'] })],
  [
    'the link opened in a new tab',
    async (p) => {
      const tab = await p.context().newPage();
      await tab.goto(`${origin}${HREF}`);
    },
  ],
];

for (const width of [1440, 390]) {
  for (const [how, openIt] of OPENERS) {
    test(`SS-PLAT-525: expired session, ${how} on Download PDF goes to sign-in and saves no file @ ${String(width)} [T-0469]`, async ({
      page,
      evidence,
    }) => {
      const f = await fakeApi(page);
      await openInvoice(page, width);
      expired = true;
      await openIt(page);
      const signIn = await signInPage(page);
      // Give a stray download time to start before asserting there is none.
      await page.waitForTimeout(500);
      expect(
        f.downloads.map((d) => d.suggestedFilename()),
        'no file saved (never the 401 JSON)',
      ).toEqual([]);
      expect(answers.some((a) => a.status === 303)).toBe(true);
      if (how === 'a plain click' || how === 'a middle click') {
        // The round trip stays in the invoice page's tab (the screenshot is of that tab).
        expect(signIn).toBe(page);
        await axe(page, width);
        await evidence(
          'SS-PLAT-525',
          `pdf-expired-${how.replace(/ /g, '-')}-sign-in-${String(width)}`,
        );
      }
      await closeOthers(page);
      expect(f.errors).toEqual([]);
    });
  }

  test(`SS-PLAT-525: after signing in, the invoice page downloads the PDF; signed in, a middle click downloads it too @ ${String(width)} [T-0469]`, async ({
    page,
    evidence,
  }) => {
    const f = await fakeApi(page);
    await openInvoice(page, width);
    expired = true;
    await pdfLink(page).click();
    await signInPage(page);
    // The IdP round trip ends on return_to (DL-1607): the invoice page, signed in again.
    expired = false;
    await page.goto(`${origin}${BACK}`);
    await expect(pdfLink(page)).toBeVisible();
    await axe(page, width);
    await evidence('SS-PLAT-525', `pdf-after-sign-in-${String(width)}`);
    const first = page.waitForEvent('download');
    await pdfLink(page).click();
    const file = await first;
    expect(file.suggestedFilename()).toBe('INV-000469.pdf');
    expect(readFileSync(await file.path()).equals(PDF)).toBe(true);
    await file.delete();

    await pdfLink(page).click({ button: 'middle' });
    await expect.poll(() => f.downloads.length).toBeGreaterThanOrEqual(2);
    const second = f.downloads[f.downloads.length - 1];
    expect(second?.suggestedFilename()).toBe('INV-000469.pdf');
    expect(readFileSync((await second?.path()) ?? '').equals(PDF)).toBe(true);
    await second?.delete();
    await closeOthers(page);
    expect(f.errors).toEqual([]);
  });
}
