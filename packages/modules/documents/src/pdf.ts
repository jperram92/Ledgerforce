/**
 * HTML → PDF with headless Chromium through playwright-core (ADR-0045, T-0041).
 *
 * Rules (ADR-0045, wording corrected by T-0408): the page receives a complete HTML string
 * (setContent; no URL is navigated to); JavaScript is disabled; the context is offline and every
 * request Playwright routes (http, https, file) is aborted, so a template can neither run code nor
 * fetch anything. data: URLs are not routed by Playwright: the templates' CSP (default-src 'none',
 * img-src data:) is what limits them to images. One browser per renderer, relaunched when it
 * disconnects (crash, OOM kill; T-0408); one page per document, a timeout per render. A4 with
 * printed backgrounds.
 *
 * No image ships Chromium (T-0392, DL-1474, ADR-0136 amendment 1). A renderer exists only when
 * `LF_CHROMIUM_EXECUTABLE_PATH` names a binary outside every writable directory (`pdfRendererFromEnv`,
 * T-0408); the worker then launches it with Playwright's usual switches (`--no-sandbox` by default;
 * ADR-0136 rule 4). `new PdfRenderer()` without a path uses Playwright's own browser — for tests
 * and the smoke CLI only.
 */
import { chromium, type Browser, type BrowserContext } from 'playwright-core';

export interface PdfRendererOptions {
  /** Absolute path of the Chromium binary to launch; unset uses Playwright's browser. */
  readonly executablePath?: string;
}

/**
 * Directories a process can usually write to (L-1 of the T-0392 security review): a binary under
 * one of them could be replaced by anyone with a file-write primitive, and HOME=/tmp in the image
 * puts Playwright's default browser cache there.
 */
const WRITABLE_DIRS = ['/tmp', '/var/tmp', '/dev/shm'] as const;

function isUnder(path: string, dir: string): boolean {
  const d = dir.replace(/\/+$/, '');
  return d !== '' && (path === d || path.startsWith(`${d}/`));
}

/**
 * Renderer options from the environment: `LF_CHROMIUM_EXECUTABLE_PATH` (absolute, normalised, and
 * not under /tmp, /var/tmp, /dev/shm, $HOME or $TMPDIR — T-0408).
 */
export function pdfRendererOptionsFromEnv(env: NodeJS.ProcessEnv): PdfRendererOptions {
  const path = env['LF_CHROMIUM_EXECUTABLE_PATH'];
  if (path === undefined || path === '') return {};
  if (
    !/^(\/[A-Za-z0-9._+-]+)+$/.test(path) ||
    path.split('/').some((p) => p === '.' || p === '..')
  ) {
    throw new Error('LF_CHROMIUM_EXECUTABLE_PATH must be an absolute, normalised file path');
  }
  const writable = [...WRITABLE_DIRS, env['HOME'] ?? '', env['TMPDIR'] ?? ''];
  const hit = writable.find((d) => isUnder(path, d));
  if (hit !== undefined) {
    throw new Error(
      `LF_CHROMIUM_EXECUTABLE_PATH must not be under the writable directory ${hit}: install the browser in a root-owned, read-only location`,
    );
  }
  return { executablePath: path };
}

/**
 * The renderer the environment configures, or null when LF_CHROMIUM_EXECUTABLE_PATH is unset or
 * empty: no renderer is created then, so nothing falls back to a browser under $HOME (T-0408, L-1).
 * A malformed or writable path throws at start.
 */
export function pdfRendererFromEnv(env: NodeJS.ProcessEnv): PdfRenderer | null {
  const options = pdfRendererOptionsFromEnv(env);
  return options.executablePath === undefined ? null : new PdfRenderer(options);
}

export interface RenderOptions {
  /** Upper bound for one document, default 30 s. */
  readonly timeoutMs?: number;
}

function withinDeadline<T>(
  operation: Promise<T>,
  deadline: number,
  timeout: number,
  onLateValue?: (value: T) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    void operation.then(
      (value) => onLateValue?.(value),
      () => {},
    );
    return Promise.reject(new Error(`PDF render exceeded ${String(timeout)} ms`));
  }
  const guarded = operation.then((value) => {
    if (expired) onLateValue?.(value);
    return value;
  });
  return Promise.race([
    guarded,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(new Error(`PDF render exceeded ${String(timeout)} ms`));
      }, remaining);
    }),
  ]).finally(() => clearTimeout(timer));
}

function closeQuietly(context: BrowserContext): void {
  void context.close().catch(() => {});
}

export class PdfRenderer {
  #browser: Promise<Browser> | null = null;
  readonly #options: PdfRendererOptions;

  constructor(options: PdfRendererOptions = {}) {
    this.#options = options;
  }

  private browser(): Promise<Browser> {
    if (!this.#browser) {
      const pending = chromium.launch(
        this.#options.executablePath
          ? { headless: true, executablePath: this.#options.executablePath }
          : { headless: true },
      );
      this.#browser = pending;
      void pending.then(
        // A browser that dies later (crash, OOM kill, closed out of band) is dropped, so the next
        // render launches a new one instead of failing until the process restarts (T-0408, M-1).
        (browser) =>
          browser.on('disconnected', () => {
            if (this.#browser === pending) this.#browser = null;
          }),
        () => {
          if (this.#browser === pending) this.#browser = null;
        },
      );
    }
    return this.#browser;
  }

  /** The cached browser if it is still connected; otherwise drops it and launches a new one. */
  private async connectedBrowser(deadline: number, timeout: number): Promise<Browser> {
    const cached = this.#browser;
    const browser = await withinDeadline(this.browser(), deadline, timeout);
    if (browser.isConnected()) return browser;
    if (this.#browser === cached) this.#browser = null;
    return withinDeadline(this.browser(), deadline, timeout);
  }

  async render(html: string, opts: RenderOptions = {}): Promise<Uint8Array> {
    const timeout = opts.timeoutMs ?? 30_000;
    const deadline = Date.now() + timeout;
    const browser = await this.connectedBrowser(deadline, timeout);
    let context: BrowserContext | null = null;
    try {
      context = await withinDeadline(
        browser.newContext({ javaScriptEnabled: false, offline: true }),
        deadline,
        timeout,
        closeQuietly,
      );
      await withinDeadline(
        context.route('**/*', (route) => route.abort()),
        deadline,
        timeout,
      );
      const page = await withinDeadline(context.newPage(), deadline, timeout);
      page.setDefaultTimeout(Math.max(1, deadline - Date.now()));
      await withinDeadline(
        page.setContent(html, { waitUntil: 'load', timeout: Math.max(1, deadline - Date.now()) }),
        deadline,
        timeout,
      );
      const pdf = await withinDeadline(
        page.pdf({ format: 'A4', printBackground: true }),
        deadline,
        timeout,
      );
      return new Uint8Array(pdf);
    } finally {
      if (context) {
        const closing = context.close();
        if (Date.now() < deadline) await withinDeadline(closing, deadline, timeout);
        else void closing.catch(() => {});
      }
    }
  }

  async close(): Promise<void> {
    const b = this.#browser;
    this.#browser = null;
    if (b) await (await b).close();
  }
}
