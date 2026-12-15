/**
 * T-0119 (ADR-0136, RQ-0234): the rendering orchestration of the stored invoice PDF, with a fake
 * renderer — what is accepted as a PDF, which failures are permanent (straight to a Sync issue) and
 * which retry, and how the worker finds its Chromium.
 */
import { createHash } from 'node:crypto';
import { chromium, type Browser } from 'playwright-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkRenderSize,
  DOCUMENT_RENDITION_MAX_BYTES,
  INVOICE_RENDER_LIMITS,
  renderCheckedPdf,
  RenditionError,
  type PdfRenderPort,
} from './invoice-rendition.ts';
import { PdfRenderer, pdfRendererOptionsFromEnv } from './pdf.ts';

afterEach(() => vi.restoreAllMocks());

const pdfBytes = (body = 'x') => new TextEncoder().encode(`%PDF-1.7\n${body}\n%%EOF`);

function fakeRenderer(out: Uint8Array | Error): PdfRenderPort & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    render: async (html: string) => {
      calls.push(html);
      if (out instanceof Error) throw out;
      return out;
    },
  };
}

describe('SS-PLAT-349 rendering orchestration [T-0119]', () => {
  it('SS-PLAT-349 returns the rendered PDF with its sha256 and hands the renderer the HTML', async () => {
    const r = fakeRenderer(pdfBytes('invoice'));
    const out = await renderCheckedPdf(r, '<html>INV-1</html>');
    expect(r.calls).toEqual(['<html>INV-1</html>']);
    expect(Buffer.from(out.content.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    expect(out.sha256).toBe(createHash('sha256').update(out.content).digest('hex'));
  });

  it('SS-PLAT-349 output that is not a PDF is a permanent failure (no retries)', async () => {
    const err = await renderCheckedPdf(
      fakeRenderer(new TextEncoder().encode('<html>')),
      '<p>',
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RenditionError);
    expect(err).toMatchObject({ code: 'NOT_A_PDF', retryable: false });
  });

  it('SS-PLAT-349 an empty or oversized PDF is a permanent failure', async () => {
    await expect(renderCheckedPdf(fakeRenderer(new Uint8Array()), '<p>')).rejects.toMatchObject({
      code: 'NOT_A_PDF',
      retryable: false,
    });
    const big = new Uint8Array(DOCUMENT_RENDITION_MAX_BYTES + 1);
    big.set(pdfBytes());
    await expect(renderCheckedPdf(fakeRenderer(big), '<p>')).rejects.toMatchObject({
      code: 'TOO_LARGE',
      retryable: false,
    });
    expect(DOCUMENT_RENDITION_MAX_BYTES).toBe(10_485_760); // the table's CHECK (10 MB)
  });

  it('SS-PLAT-349 a renderer failure (Chromium crash, timeout) is passed on unchanged so it retries', async () => {
    const crash = new Error('PDF render exceeded 30000 ms');
    const err = await renderCheckedPdf(fakeRenderer(crash), '<p>').catch((e: unknown) => e);
    expect(err).toBe(crash);
    expect((err as { retryable?: unknown }).retryable).toBeUndefined();
  });
});

describe('SS-PLAT-351 the worker launches the image Chromium [T-0119]', () => {
  it('SS-PLAT-351 LF_CHROMIUM_EXECUTABLE_PATH: unset uses the Playwright browser; absolute path is used; anything else is refused', () => {
    expect(pdfRendererOptionsFromEnv({})).toEqual({});
    expect(pdfRendererOptionsFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '' })).toEqual({});
    expect(
      pdfRendererOptionsFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '/usr/local/bin/lf-chromium' }),
    ).toEqual({ executablePath: '/usr/local/bin/lf-chromium' });
    for (const bad of ['chromium', './chromium', '/usr/bin/../bin/chromium', '/x\n']) {
      expect(() => pdfRendererOptionsFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: bad })).toThrow(
        /LF_CHROMIUM_EXECUTABLE_PATH/,
      );
    }
  });

  it('SS-PLAT-351 PdfRenderer launches the configured executable headless, without enabling the sandbox flag', async () => {
    const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('no browser here'));
    const renderer = new PdfRenderer({ executablePath: '/usr/local/bin/lf-chromium' });
    await expect(renderer.render('<p>', { timeoutMs: 1_000 })).rejects.toThrow('no browser here');
    expect(launch).toHaveBeenCalledWith({
      headless: true,
      executablePath: '/usr/local/bin/lf-chromium',
    });
    launch.mockResolvedValue({
      close: async () => {},
      on: () => {},
      isConnected: () => true,
    } as unknown as Browser);
    const plain = new PdfRenderer();
    await plain.close();
    await expect(plain.render('<p>', { timeoutMs: 5 })).rejects.toThrow();
    expect(launch).toHaveBeenLastCalledWith({ headless: true });
    await plain.close();
  });
});

/**
 * SS-PLAT-413 (T-0390, RQ-0249 F4, DL-1573, security review M-2): an invoice too large to render is
 * refused before Chromium with a permanent TOO_LARGE (dead letter at once, no retry schedule). The
 * line bound equals the database's (invoice_line.line_no 1..1000), so no postable invoice loses its
 * PDF; the HTML bound (4 MiB) is above the largest valid invoice (≈ 3 MB with escapes and logo).
 */
describe('SS-PLAT-413 invoice render size cap [T-0390]', () => {
  it('SS-PLAT-413 the default limits are the database line limit and 4 MiB of HTML', () => {
    expect(INVOICE_RENDER_LIMITS).toEqual({ maxLines: 1000, maxHtmlBytes: 4 * 1024 * 1024 });
  });

  it('SS-PLAT-413 at the limits the invoice may render', () => {
    expect(() => checkRenderSize(1000, 'x'.repeat(4 * 1024 * 1024))).not.toThrow();
  });

  it('SS-PLAT-413 one line or one byte over is a permanent TOO_LARGE', () => {
    for (const [lines, html] of [
      [1001, '<p>x</p>'],
      [1, 'x'.repeat(4 * 1024 * 1024 + 1)],
    ] as const) {
      let error: unknown;
      try {
        checkRenderSize(lines, html);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(RenditionError);
      expect(error).toMatchObject({ code: 'TOO_LARGE', retryable: false });
    }
  });

  it('SS-PLAT-413 the HTML bound counts UTF-8 bytes, not characters', () => {
    // 'é' is two bytes: 2 Mi characters = 4 MiB + 2 bytes.
    expect(() => checkRenderSize(1, 'é'.repeat(2 * 1024 * 1024 + 1))).toThrow(RenditionError);
  });

  it('SS-PLAT-413 limits can be lowered per call (tests, a smaller install)', () => {
    expect(() => checkRenderSize(3, '<p/>', { maxLines: 2, maxHtmlBytes: 100 })).toThrow(
      /3 lines; at most 2/,
    );
  });
});
