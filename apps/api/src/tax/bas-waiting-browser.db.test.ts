/**
 * SS-PLAT-566 through the real API (T-0460, RQ-0267, DL-1791): the BAS preparation screen, served
 * by Vite, talks to the real NestJS API on a real PostgreSQL as lf_app. Chromium (Playwright) opens
 * November and reads the list of earlier decreases still waiting for an adjustment note, at 1440
 * and 390, with axe. The page's API requests are forwarded to the API with the accountant's session
 * cookie, nothing else changes. The usual screens with a faked API are in
 * tests/e2e/web/bas-waiting-notes.spec.ts.
 *
 * Data: a monthly accruals company. September has a decrease (GST 100.00) and no lodgement record;
 * October has a decrease (GST 100.00) and is recorded as lodged over HTTP on 21 November without
 * its note. Nothing posts beyond the Approved goldens (GP-040a, GP-057b).
 */
import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import {
  createSingleSupplyContract,
  recordSingleSupplyReceipt,
  recordSingleSupplyVariation,
} from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { setTaxSettings } from '@ledgerforce/tax';
import {
  appendManifestEntries,
  evidenceFilePath,
  resolveEvidenceContext,
  type EvidenceEntry,
} from '@ledgerforce/testing/evidence';
import { chromium, type Browser, type Page } from '@playwright/test';
import { sql } from 'kysely';
import { createViteServer } from 'vitest/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'web');
const TASK = 'T-0460';

let f: LedgerFixture;
let api: Api;
let cookie = '';
let browser: Browser;
let web: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';
const evidence: Omit<EvidenceEntry, 'result'>[] = [];

async function decrease(acme: string, owner: string, reference: string, day: string) {
  await f.inTenant(async (trx) => {
    const c = await createSingleSupplyContract(trx, {
      companyId: f.companyId,
      partyId: acme,
      reference,
      contractDate: '2026-07-01',
      knownNet: '10000.00',
      confirmedBy: owner,
      idempotencyKey: `browser-${reference}`,
    });
    await recordSingleSupplyReceipt(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      receiptDate: '2026-07-01',
      gross: '3300.00',
      depositTo: { accountId: f.acct['1010'] ?? '' },
      idempotencyKey: `browser-${reference}-r`,
    });
    // GP-057b: 10,000 → 9,000 is a decrease of net 1,000 / GST 100.
    await recordSingleSupplyVariation(trx, {
      companyId: f.companyId,
      contractId: c.contractId,
      variationDate: day,
      variedNet: '9000.00',
      reason: 'Scope reduced at the customer request',
      idempotencyKey: `browser-${reference}-v`,
      createdBy: owner,
    });
  });
}

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000046021');
  const accountant = randomUUID();
  await f.admin.query(
    `INSERT INTO app.app_user (id, tenant_id, email, display_name, status) VALUES ($1, $2, $3, $4, 'active')`,
    [accountant, f.tenantId, 'accountant@browser.test', 'Priya Natarajan'],
  );
  await f.admin.query('INSERT INTO app.user_role (tenant_id, user_id, role) VALUES ($1, $2, $3)', [
    f.tenantId,
    accountant,
    'accountant',
  ]);
  const owner = await f.addUser('owner');
  const profiles = await seedBillingCompany(f);
  const [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-07-01',
  });
  await f.inTenant(async (trx) => {
    await setTaxSettings(trx, {
      companyId: f.companyId,
      effectiveFrom: '2026-07-01',
      gstBasis: 'accrual',
      basFrequency: 'monthly',
    });
    await sql`UPDATE app.company SET legal_name = 'Northwind Consulting Pty Ltd', abn = '51824753556'
               WHERE id = ${f.companyId}::uuid`.execute(trx);
  });
  await decrease(acme, owner, 'SEPT-1', '2026-09-15');
  await decrease(acme, owner, 'OCT-1', '2026-10-20');
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sessions: {} });
  if (!api.sessions) throw new Error('sessions not configured');
  cookie = await api.sessions.create(f.tenantId, {
    userId: accountant,
    amr: ['pwd', 'otp'],
    acr: null,
    authTime: new Date(Date.now() - 30 * 60 * 1000),
  });
  web = await createViteServer({
    root: WEB,
    configFile: false,
    cacheDir: (cacheDir = mkdtempSync(join(tmpdir(), 'lf-web-'))),
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
  });
  await web.listen();
  const addr = web.httpServer?.address();
  if (!addr || typeof addr === 'string') throw new Error('web server has no port');
  origin = `http://127.0.0.1:${String(addr.port)}`;
  browser = await chromium.launch();
}, 300_000);

afterAll(async () => {
  if (evidence.length > 0) {
    const ctx = resolveEvidenceContext(process.env, process.cwd());
    await appendManifestEntries(
      `${ctx.evidenceRoot}/${ctx.taskId}/manifest.json`,
      ctx.taskId,
      evidence.map((e) => ({ ...e, result: 'passed' })),
    );
  }
  await (browser as Browser | undefined)?.close();
  await web?.close();
  if (cacheDir) rmSync(cacheDir, { recursive: true, force: true });
  await (api as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

/** A page whose API requests go to the real API, signed in as the accountant. */
async function realPage(width: number): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({
    viewport: { width, height: width > 600 ? 900 : 844 },
    locale: 'en-AU',
    timezoneId: 'Australia/Sydney',
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.route(
    (url) => url.origin === origin && /^\/(auth|companies|tax|gl)(\/|$)/.test(url.pathname),
    async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const response = await route.fetch({
        url: `${api.url}${u.pathname}${u.search}`,
        headers: {
          ...req.headers(),
          cookie: `lf_session=${cookie}`,
          'sec-fetch-site': 'same-origin',
        },
      });
      await route.fulfill({ response });
    },
  );
  return { page, errors };
}

async function shoot(page: Page, test: string, slug: string) {
  const ctx = resolveEvidenceContext({ ...process.env, LF_TASK_ID: TASK }, process.cwd());
  const date = new Date();
  const path = evidenceFilePath({
    evidenceRoot: ctx.evidenceRoot,
    taskId: ctx.taskId,
    scenarioId: 'SS-PLAT-566',
    slug,
    date,
  });
  await page.screenshot({ path, fullPage: true });
  evidence.push({
    scenario: 'SS-PLAT-566',
    file: relative(ctx.repoRoot, path).split(sep).join('/'),
    test,
    commit: ctx.commit,
    provider: ctx.provider,
    timestamp: date.toISOString(),
  });
}

describe('SS-PLAT-566 through the real API: the BAS screen lists earlier decreases still waiting for their note [T-0460]', () => {
  it('October recorded as lodged over HTTP', async () => {
    const r = await fetch(`${api.url}/tax/bas/lodgements`, {
      method: 'POST',
      headers: {
        'sec-fetch-site': 'same-origin',
        cookie: `lf_session=${cookie}`,
        'idempotency-key': `k-${randomUUID()}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        company_id: f.companyId,
        from: '2026-10-01',
        to: '2026-10-31',
        lodged_on: '2026-11-21',
      }),
    });
    expect(r.status).toBe(201);
  });

  for (const width of [1440, 390]) {
    const title = `SS-PLAT-566 real API: November lists the recorded and the unrecorded earlier period @ ${String(width)} [T-0460]`;
    it(
      title,
      async () => {
        const { page, errors } = await realPage(width);
        await page.goto(`${origin}/reports/bas?from=2026-11-01&to=2026-11-30`);
        const table = page.getByRole('table', {
          name: 'Earlier decreases still waiting for an adjustment note',
        });
        const rows = table.locator('tbody tr');
        await rows.first().waitFor();
        expect(await rows.count()).toBe(2);
        const text = await rows.allInnerTexts();
        expect(text[0]).toContain('SEPT-1');
        expect(text[0]).toContain('no lodgement record');
        expect(text[1]).toContain('OCT-1');
        expect(text[1]).toContain('1 Oct 2026 to 31 Oct 2026, lodged 21 Nov 2026');
        expect(text[1]).toContain('G1 and 1A');
        const region = page.getByRole('region', {
          name: 'Earlier decreases still waiting for an adjustment note',
        });
        expect(await region.innerText()).toContain(
          '2 decreases from earlier periods have no adjustment note held for this BAS',
        );
        // T-0488's warning about the unrecorded September stays on the page beside the list.
        expect(
          await page
            .getByRole('region', { name: 'Earlier period without a lodgement record' })
            .count(),
        ).toBe(1);
        const sw = await page.evaluate(() => document.documentElement.scrollWidth);
        expect(sw).toBeLessThanOrEqual(width);
        const axe = await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
          .analyze();
        expect(axe.violations.map((v) => v.id)).toEqual([]);
        await shoot(page, title, `bas-waiting-notes-real-api-${String(width)}`);
        expect(errors).toEqual([]);
        await page.context().close();
      },
      120_000,
    );
  }
});
