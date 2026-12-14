/**
 * T-0408 (security review of T-0119/T-0392, `.agent/evidence/T-0392/security-review-1.md`):
 * PdfRenderer against a real Chromium (Playwright's browser, or LF_CHROMIUM_EXECUTABLE_PATH).
 * It needs no database; it lives in the db project because that is where the real-browser renders
 * run (invoice-pdf.db.test.ts, invoice-rendition.db.test.ts) with their 60 s timeouts.
 *
 * SS-PLAT-378 (M-1) — a browser closed out of band (crash, OOM kill) is relaunched on the next
 *   render instead of every later render failing until the worker restarts.
 * SS-PLAT-104 (I-1) — the renderer loads no file: and no http(s) subresource. data: is not routed
 *   by Playwright; under the invoice template's CSP (default-src 'none') a data: frame is blocked.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser } from 'playwright-core';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PdfRenderer, pdfRendererOptionsFromEnv } from './pdf.ts';

async function pdfText(pdf: Uint8Array): Promise<string> {
  const doc = await getDocument({ data: pdf.slice(), useSystemFonts: true }).promise;
  const parts: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const content = await (await doc.getPage(n)).getTextContent();
    for (const item of content.items) if ('str' in item) parts.push(item.str);
  }
  return parts.join(' ').replace(/\s+/g, ' ');
}

afterEach(() => vi.restoreAllMocks());

describe('SS-PLAT-378 a real Chromium closed out of band is relaunched [T-0408, M-1]', () => {
  it('SS-PLAT-378 render, close the browser behind the renderer, render again: both renders succeed', async () => {
    const realLaunch = chromium.launch.bind(chromium);
    const launched: Browser[] = [];
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async (opts) => {
      const b = await realLaunch(opts);
      launched.push(b);
      return b;
    });
    const renderer = new PdfRenderer(pdfRendererOptionsFromEnv(process.env));
    try {
      const html = (n: number) => `<html><body><p>render ${String(n)}</p></body></html>`;
      expect(await pdfText(await renderer.render(html(1), { timeoutMs: 30_000 }))).toContain(
        'render 1',
      );
      expect(launched).toHaveLength(1);
      await launched[0]?.close(); // out of band, as an OOM kill or crash would
      expect(await pdfText(await renderer.render(html(2), { timeoutMs: 30_000 }))).toContain(
        'render 2',
      );
      expect(await pdfText(await renderer.render(html(3), { timeoutMs: 30_000 }))).toContain(
        'render 3',
      );
      expect(launch).toHaveBeenCalledTimes(2);
    } finally {
      await renderer.close();
      for (const b of launched) await b.close().catch(() => {});
    }
  }, 90_000);
});

describe('SS-PLAT-104 the renderer loads no file: and no http(s) subresource [T-0408, I-1]', () => {
  const renderer = new PdfRenderer(pdfRendererOptionsFromEnv(process.env));
  let dir = '';
  let server: Server;
  let port = 0;
  const connections: Socket[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lf-t0408-'));
    server = createServer((socket) => {
      connections.push(socket);
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });

  afterAll(async () => {
    await renderer.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it('SS-PLAT-104 file: frames, objects, embeds, images and stylesheets of a planted local file do not reach the PDF', async () => {
    const secret = ['PLANTED', 'LOCAL', 'FILE', String(Date.now())].join('-');
    const txt = join(dir, 'secret.txt');
    const html = join(dir, 'secret.html');
    const css = join(dir, 'secret.css');
    writeFileSync(txt, secret);
    writeFileSync(html, `<html><body><p>${secret}</p></body></html>`);
    writeFileSync(css, `body::after { content: "${secret}"; }`);
    const u = (p: string) => pathToFileURL(p).href;
    const doc =
      '<html><head>' +
      `<link rel="stylesheet" href="${u(css)}">` +
      `<style>@import url("${u(css)}");</style>` +
      '</head><body><p>static</p>' +
      `<iframe src="${u(txt)}"></iframe><iframe src="${u(html)}"></iframe>` +
      `<object data="${u(html)}"></object><embed src="${u(txt)}">` +
      `<img src="${u(txt)}">` +
      '</body></html>';
    const text = await pdfText(await renderer.render(doc, { timeoutMs: 30_000 }));
    expect(text).toContain('static');
    expect(text).not.toContain(secret);
  }, 60_000);

  it('SS-PLAT-104 http and https subresources open no connection (link, @import, @font-face, url(), img, iframe, svg image, meta refresh)', async () => {
    const before = connections.length;
    const origins = [`http://127.0.0.1:${String(port)}`, `https://127.0.0.1:${String(port)}`];
    const parts = origins.map(
      (o) =>
        `<link rel="stylesheet" href="${o}/a.css">` +
        `<style>@import url("${o}/b.css"); @font-face { font-family: X; src: url("${o}/f.woff"); }` +
        ` .bg { background: url("${o}/bg.png"); font-family: X; }</style>` +
        `<p class="bg">x</p><img src="${o}/i.png"><iframe src="${o}/frame"></iframe>` +
        `<svg width="10" height="10"><image href="${o}/s.png" width="10" height="10"/></svg>`,
    );
    const doc =
      `<html><head><meta http-equiv="refresh" content="0; url=${origins[0] ?? ''}/r"></head>` +
      `<body><p>static</p>${parts.join('')}</body></html>`;
    const text = await pdfText(await renderer.render(doc, { timeoutMs: 30_000 }));
    expect(text).toContain('static');
    expect(connections.length - before).toBe(0);
  }, 60_000);

  it('SS-PLAT-104 data: is not routed, so a data: frame renders without a CSP; the invoice template CSP blocks it', async () => {
    const marker = ['DATA', 'FRAME', 'TEXT'].join('-');
    const frame = `<iframe src="data:text/html,<p>${marker}</p>"></iframe>`;
    const open = await pdfText(
      await renderer.render(`<html><body><p>static</p>${frame}</body></html>`, {
        timeoutMs: 30_000,
      }),
    );
    expect(open).toContain(marker); // the I-1 correction: data: is not aborted by the route
    const csp =
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">';
    const guarded = await pdfText(
      await renderer.render(`<html><head>${csp}</head><body><p>static</p>${frame}</body></html>`, {
        timeoutMs: 30_000,
      }),
    );
    expect(guarded).toContain('static');
    expect(guarded).not.toContain(marker);
  }, 60_000);
});
