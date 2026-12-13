/**
 * `node apps/worker/src/cli/pdf-smoke.ts` — render the GP-001 smoke invoice with the configured
 * Chromium (LF_CHROMIUM_EXECUTABLE_PATH; T-0119, ADR-0136). Exit 0 with the PDF's size and sha256,
 * exit 1 if Chromium cannot render. No database, no network.
 */
import { PdfRenderer, pdfRendererOptionsFromEnv } from '@ledgerforce/documents';
import { renderSmokePdf } from '../pdf-smoke.ts';

const renderer = new PdfRenderer(pdfRendererOptionsFromEnv(process.env));
try {
  const out = await renderSmokePdf(renderer);
  console.log(
    `pdf-smoke: rendered GP-001 invoice PDF, ${String(out.bytes)} bytes, sha256 ${out.sha256}`,
  );
} catch (error) {
  console.error(`pdf-smoke: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await renderer.close().catch(() => {});
}
