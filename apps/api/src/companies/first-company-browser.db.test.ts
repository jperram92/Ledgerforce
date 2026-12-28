/**
 * SS-PLAT-576 through the real API (T-0516, ADR-0150 decision 8, DL-1809): a tenant with no
 * company. The web app, served by Vite, talks to the real NestJS API on a real PostgreSQL as
 * lf_app; Chromium (Playwright) opens a page as the Owner, gets "Set up your company" instead,
 * answers it with the keyboard and mouse, creates the company and lands on the page it asked for.
 * An accountant of a tenant with no company is told the owner has not set it up yet. At 1440 and
 * 390 with axe (WCAG 2.2 AA) and no horizontal scroll. The page's fetch requests go to the API with
 * the person's session cookie; nothing else is changed.
 */
import 'reflect-metadata';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { createDb, withTenant, type Database } from '@ledgerforce/db';
import { createTestDatabase, type TestDatabase } from '@ledgerforce/db/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import {
  appendManifestEntries,
  evidenceFilePath,
  resolveEvidenceContext,
  type EvidenceEntry,
} from '@ledgerforce/testing/evidence';
import { chromium, type Browser, type Page } from '@playwright/test';
import type { Kysely } from 'kysely';
import { createViteServer } from 'vitest/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const WEB = resolve(import.meta.dirname, '..', '..', '..', 'web');
const TASK = 'T-0516';
const SCENARIO = 'SS-PLAT-576';

let tdb: TestDatabase;
let db: Kysely<Database>;
let api: Api;
let browser: Browser;
let web: Awaited<ReturnType<typeof createViteServer>> | undefined;
let origin = '';
let cacheDir = '';
const evidence: Omit<EvidenceEntry, 'result'>[] = [];
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

/** A tenant with one person in `role` and no company; answers the person's session cookie. */
async function personWithoutCompany(role: string): Promise<{ tenant: string; cookie: string }> {
  const tenant = randomUUID();
  const user = randomUUID();
  await withTenant(db, tenant, async (trx) => {
    await trx
      .insertInto('app.tenant')
      .values({ id: tenant, name: `T ${tenant}` })
      .execute();
    await trx
      .insertInto('app.app_user')
      .values({
        id: user,
        email: `${role}@${tenant}.test`,
        display_name: 'Sam Nguyen',
        status: 'active',
      })
      .execute();
    await trx.insertInto('app.user_role').values({ user_id: user, role }).execute();
  });
  if (!api.sessions) throw new Error('no sessions');
  const cookie = await api.sessions.create(tenant, {
    userId: user,
    amr: ['pwd', 'otp'],
    acr: 'urn:ledgerforce:loa:mfa',
    authTime: new Date(),
  });
  return { tenant, cookie };
}

beforeAll(async () => {
  tdb = await createTestDatabase({ migrate: true });
  db = createDb(tdb.url('lf_app'), 2);
  api = await createApi({ databaseUrl: tdb.url('lf_app'), sessions: {}, kms });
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
    const ctx = resolveEvidenceContext({ ...process.env, LF_TASK_ID: TASK }, process.cwd());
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
  await db?.destroy();
  await tdb?.close();
});

/** A page whose fetch requests go to the real API with `cookie`. */
async function realPage(width: number, cookie: string) {
  const context = await browser.newContext({
    viewport: { width, height: width > 600 ? 900 : 844 },
    locale: 'en-AU',
    timezoneId: 'Australia/Sydney',
  });
  const page = await context.newPage();
  const errors: string[] = [];
  const posts: { path: string; key: string | undefined }[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await page.route(
    (url) => url.origin === origin,
    async (route) => {
      const req = route.request();
      if (req.resourceType() !== 'fetch') return route.fallback();
      const u = new URL(req.url());
      if (req.method() === 'POST')
        posts.push({ path: u.pathname, key: req.headers()['idempotency-key'] });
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
  return { page, errors, posts };
}

async function checks(page: Page, width: number) {
  const sw = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(sw).toBeLessThanOrEqual(width);
  const axe = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
}

async function shoot(page: Page, test: string, slug: string) {
  const ctx = resolveEvidenceContext({ ...process.env, LF_TASK_ID: TASK }, process.cwd());
  const date = new Date();
  const path = evidenceFilePath({
    evidenceRoot: ctx.evidenceRoot,
    taskId: ctx.taskId,
    scenarioId: SCENARIO,
    slug,
    date,
  });
  await page.screenshot({ path, fullPage: true });
  evidence.push({
    scenario: SCENARIO,
    file: relative(ctx.repoRoot, path).split(sep).join('/'),
    test,
    commit: ctx.commit,
    provider: ctx.provider,
    timestamp: date.toISOString(),
  });
}

describe('SS-PLAT-576 through the real API: before the first company [T-0516]', () => {
  for (const width of [1440, 390]) {
    const title = `${SCENARIO} real API: the Owner sets up the company and lands on the page asked for @ ${String(width)} [T-0516]`;
    it(
      title,
      async () => {
        const owner = await personWithoutCompany('owner');
        const { page, errors, posts } = await realPage(width, owner.cookie);
        await page.goto(`${origin}/settings`);
        await page.getByRole('heading', { level: 1, name: 'Set up your company' }).waitFor();
        expect(await page.getByRole('heading', { level: 1, name: 'Settings' }).count()).toBe(0);
        // Neither BAS period nor the GST basis is preselected (accounting review 1 M1).
        const periods = page.getByRole('group', {
          name: 'Choose the first BAS period that will be complete in LedgerForce: every sale and purchase from its first day is entered here.',
        });
        expect(await periods.getByRole('radio').count()).toBe(2);
        expect(await periods.getByRole('radio', { checked: true }).count()).toBe(0);
        expect(await periods.innerText()).toContain(
          'choose the next quarter and lodge this one from the old system',
        );
        const current = periods.getByRole('radio', { name: /\(this quarter\)/ });
        const basis = page.getByRole('group', { name: 'How do you report GST?' });
        expect(await basis.getByRole('radio', { checked: true }).count()).toBe(0);
        expect(await basis.innerText()).toContain(
          'until you record your first BAS, single-supply contract or GST adjustment in LedgerForce, and not after that',
        );

        // Sending with nothing filled in says what is missing and sends nothing.
        await page.getByRole('button', { name: 'Create the company' }).click();
        const alert = page.getByRole('alert');
        expect(await alert.innerText()).toContain('Enter the legal name.');
        expect(posts).toEqual([]);
        await shoot(page, title, `first-company-missing-${String(width)}`);

        await page.getByRole('textbox', { name: /^Legal name/ }).fill('Harbour Co Pty Ltd');
        await page.getByRole('textbox', { name: /^Name customers see/ }).fill('Harbour Co');
        await page.getByRole('textbox', { name: /^ABN/ }).fill('51 824 753 556');
        await basis.getByRole('radio', { name: /^Accrual/ }).check();
        await current.check();
        // What was missing follows the answers: nothing is missing now.
        expect(await page.getByRole('alert').count()).toBe(0);
        await checks(page, width);
        await shoot(page, title, `first-company-form-${String(width)}`);

        await page.getByRole('button', { name: 'Create the company' }).click();
        await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor();
        expect(posts.map((p) => p.path)).toEqual(['/companies']);
        expect(posts[0]?.key).toMatch(/^first-company-/);
        const listed = await tdb.admin.query<{ name: string; legal_name: string; abn: string }>(
          'SELECT name, legal_name, abn FROM app.company WHERE tenant_id = $1',
          [owner.tenant],
        );
        expect(listed.rows).toEqual([
          { name: 'Harbour Co', legal_name: 'Harbour Co Pty Ltd', abn: '51824753556' },
        ]);
        await checks(page, width);
        await shoot(page, title, `first-company-created-${String(width)}`);
        expect(errors).toEqual([]);
        await page.context().close();
      },
      120_000,
    );
  }

  it(`${SCENARIO} real API: an accountant sees that the owner has not set up the company yet [T-0516]`, async () => {
    const width = 1440;
    const accountant = await personWithoutCompany('accountant');
    const { page, errors } = await realPage(width, accountant.cookie);
    await page.goto(`${origin}/sales`);
    await page.getByRole('heading', { level: 1, name: 'Your company is not set up yet' }).waitFor();
    expect(await page.getByText('Your owner has not set up the company yet').count()).toBe(1);
    expect(await page.getByRole('button', { name: 'Create the company' }).count()).toBe(0);
    await checks(page, width);
    await shoot(
      page,
      `${SCENARIO} real API: an accountant sees that the owner has not set up the company yet [T-0516]`,
      'first-company-not-owner-1440',
    );
    expect(errors).toEqual([]);
    await page.context().close();
  }, 120_000);
});
