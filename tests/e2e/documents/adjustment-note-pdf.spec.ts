/**
 * SS-PLAT-375 visual evidence (T-0293, ADR-0140 R4): an issued adjustment note — the GP-057b
 * decrease of the adjustment-notes DB test (10,000 → 9,000: 1,000.00 + GST 100.00 = 1,100.00) —
 * rendered by the product's own template and PdfRenderer, then rasterised with pdfjs-dist in the
 * test browser like the invoice PDF evidence (SS-PLAT-104). The HTML is also shown at 1440 and 390
 * with axe WCAG 2.2 AA. The database path (issueAdjustmentNote → adjustmentNoteOf) is covered by
 * packages/modules/ar/src/adjustment-notes.db.test.ts.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { AxeBuilder } from '@axe-core/playwright';
import { test, expect } from '@ledgerforce/testing/evidence';
import {
  PdfRenderer,
  renderAdjustmentNoteHtml,
  type AdjustmentNoteDocument,
} from '../../../packages/modules/documents/src/index.ts';

test.use({ evidenceTaskId: 'T-0293' });

const DOCUMENTS = resolve(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'packages',
  'modules',
  'documents',
);
const PDFJS_BUILD = join(
  dirname(createRequire(join(DOCUMENTS, 'package.json')).resolve('pdfjs-dist/package.json')),
  'build',
);
const ORIGIN = 'http://lf-evidence.invalid';

const NOTE: AdjustmentNoteDocument = {
  adjustmentNoteNo: 'CN-000007',
  issueDate: '2026-11-20',
  sourceDate: '2026-11-20',
  supplier: { legalName: 'Northwind Consulting Pty Ltd', abn: '51824753556' },
  customer: { name: 'Acme 01 Pty Ltd', abn: null },
  contractReference: 'ADJ-1',
  reason: 'Scope reduced at the customer request',
  adjusts: 'GST attributed on ADJ-1 on 2026-11-05',
  decreaseNet: '1000.0000',
  decreaseTax: '100.0000',
  decreaseGross: '1100.0000',
};

test('SS-PLAT-375 the issued adjustment note PDF shows title, number, date, ABN, reason, document adjusted and the decrease on one A4 page [T-0293]', async ({
  page,
  evidence,
}) => {
  test.setTimeout(60_000);
  const renderer = new PdfRenderer();
  let pdf: Uint8Array;
  try {
    pdf = await renderer.render(renderAdjustmentNoteHtml(NOTE), { timeoutMs: 30_000 });
  } finally {
    await renderer.close();
  }
  expect(Buffer.from(pdf.subarray(0, 5)).toString('latin1')).toBe('%PDF-');

  await page.route(`${ORIGIN}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/note.pdf') {
      return route.fulfill({ body: Buffer.from(pdf), contentType: 'application/pdf' });
    }
    if (path === '/') {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><meta charset="utf-8"><title>Adjustment note PDF</title><body style="margin:0;background:#888"><div id="pages"></div></body>',
      });
    }
    const file = path.slice(1);
    if (!/^pdf(\.worker)?\.mjs$/.test(file)) return route.fulfill({ status: 404 });
    return route.fulfill({
      body: readFileSync(join(PDFJS_BUILD, file)),
      contentType: 'text/javascript',
    });
  });
  await page.setViewportSize({ width: 900, height: 1300 });
  await page.goto(`${ORIGIN}/`);

  const result = await page.evaluate(async (origin) => {
    const pdfjs = await import(`${origin}/pdf.mjs`);
    pdfjs.GlobalWorkerOptions.workerSrc = `${origin}/pdf.worker.mjs`;
    const doc = await pdfjs.getDocument({ url: `${origin}/note.pdf` }).promise;
    const texts: string[] = [];
    const sizes: number[][] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const p = await doc.getPage(n);
      const base = p.getViewport({ scale: 1 });
      sizes.push([base.width, base.height]);
      const content = await p.getTextContent();
      for (const item of content.items) if ('str' in item) texts.push(item.str);
      const viewport = p.getViewport({ scale: 1.4 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      canvas.style.cssText = 'display:block;margin:16px auto;background:#fff';
      const host = document.getElementById('pages');
      const ctx = canvas.getContext('2d');
      if (!host || !ctx) throw new Error('evidence page has no #pages host or 2D canvas');
      host.appendChild(canvas);
      await p.render({ canvasContext: ctx, viewport }).promise;
    }
    return { pages: doc.numPages, sizes, text: texts.join(' ').replace(/\s+/g, ' ') };
  }, ORIGIN);

  expect(result.pages).toBe(1);
  const [w = 0, h = 0] = result.sizes[0] ?? [];
  expect(Math.abs(w - 595.28)).toBeLessThan(1);
  expect(Math.abs(h - 841.89)).toBeLessThan(1.5);
  expect(result.text).toContain('Adjustment note');
  expect(result.text).toContain('CN-000007');
  expect(result.text).toContain('20 Nov 2026');
  expect(result.text).toContain('51 824 753 556');
  expect(result.text).toContain('Scope reduced at the customer request');
  expect(result.text).toContain('GST attributed on ADJ-1 on 2026-11-05');
  expect(result.text).toMatch(/GST\s*\$100\.00/);
  expect(result.text).toMatch(/Total decrease\s*\$1,100\.00/);
  await expect(page.locator('canvas')).toHaveCount(1);
  await evidence('SS-PLAT-375', 'adjustment-note-pdf-page-1');
});

for (const width of [1440, 390]) {
  test(`SS-PLAT-375 the adjustment note HTML at ${String(width)} has no horizontal scroll and no axe violations [T-0293]`, async ({
    page,
    evidence,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.setContent(renderAdjustmentNoteHtml(NOTE));
    await expect(page.getByRole('heading', { level: 1, name: 'Adjustment note' })).toBeVisible();
    const sw = await page.evaluate(() => document.documentElement.scrollWidth);
    expect(sw, 'no horizontal scroll').toBeLessThanOrEqual(width);
    const axe = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze();
    expect(
      axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    ).toEqual([]);
    await evidence('SS-PLAT-375', `adjustment-note-html-${String(width)}`);
  });
}
