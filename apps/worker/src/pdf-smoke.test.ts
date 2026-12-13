/**
 * SS-PLAT-351 (T-0119 AC-1, ADR-0136 rule 2): the image's PDF smoke check renders the GP-001
 * invoice from the real template and refuses anything that is not a PDF. The CLI itself runs with
 * the image's Chromium at build time and in the install smoke.
 */
import { describe, expect, it } from 'vitest';
import { GP001_SMOKE_INVOICE, renderSmokePdf } from './pdf-smoke.ts';

describe('SS-PLAT-351 worker PDF smoke [T-0119]', () => {
  it('SS-PLAT-351 renders the GP-001 invoice HTML (GST 125.00, total 1,375.00) and reports the PDF', async () => {
    const seen: string[] = [];
    const out = await renderSmokePdf({
      render: async (html) => {
        seen.push(html);
        return new TextEncoder().encode('%PDF-1.7\n%%EOF');
      },
    });
    expect(out.bytes).toBe(14);
    expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain(GP001_SMOKE_INVOICE.invoiceNo);
    expect(seen[0]).toContain('$125.00');
    expect(seen[0]).toContain('$1,375.00');
  });

  it('SS-PLAT-351 fails when the browser returns no PDF', async () => {
    await expect(
      renderSmokePdf({ render: async () => new TextEncoder().encode('<html>') }),
    ).rejects.toMatchObject({ code: 'NOT_A_PDF' });
  });
});
