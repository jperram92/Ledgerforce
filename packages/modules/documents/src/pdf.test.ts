import { afterEach, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { PdfRenderer, pdfRendererFromEnv, pdfRendererOptionsFromEnv } from './pdf.ts';

afterEach(() => vi.restoreAllMocks());

describe('PdfRenderer timeout [T-0041]', () => {
  it('applies the document deadline to browser startup', async () => {
    const page = {
      setDefaultTimeout: vi.fn(),
      setContent: vi.fn(async () => {}),
      pdf: vi.fn(async () => new Uint8Array([1])),
    };
    const context = {
      route: vi.fn(async () => {}),
      newPage: vi.fn(async () => page),
      close: vi.fn(async () => {}),
    };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => {}),
      // A real Browser has both (T-0408: the renderer watches for a disconnect).
      on: vi.fn(),
      isConnected: () => true,
    } as unknown as Browser;
    vi.spyOn(chromium, 'launch').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(browser), 80)),
    );
    const renderer = new PdfRenderer();
    await expect(renderer.render('<html></html>', { timeoutMs: 15 })).rejects.toThrow(
      /PDF render exceeded 15 ms/,
    );
    await renderer.close();
    expect(browser.newContext).not.toHaveBeenCalled();
  });

  it('closes a browser context that arrives after the render deadline', async () => {
    const context = {
      close: vi.fn(async () => {}),
    };
    const browser = {
      newContext: vi.fn(() => new Promise((resolve) => setTimeout(() => resolve(context), 80))),
      close: vi.fn(async () => {}),
      // A real Browser has both (T-0408: the renderer watches for a disconnect).
      on: vi.fn(),
      isConnected: () => true,
    } as unknown as Browser;
    vi.spyOn(chromium, 'launch').mockResolvedValue(browser);
    const renderer = new PdfRenderer();
    await expect(renderer.render('<html></html>', { timeoutMs: 15 })).rejects.toThrow(
      /PDF render exceeded 15 ms/,
    );
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(context.close).toHaveBeenCalledOnce();
    await renderer.close();
  });

  it('uses the remaining deadline for PDF generation and closes the context', async () => {
    const context = {
      route: vi.fn(async () => {}),
      newPage: vi.fn(async () => ({
        setDefaultTimeout: vi.fn(),
        setContent: vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
        }),
        pdf: vi.fn(() => new Promise<Uint8Array>(() => {})),
      })),
      close: vi.fn(async () => {}),
    };
    const browser = {
      newContext: vi.fn(async () => context),
      close: vi.fn(async () => {}),
      // A real Browser has both (T-0408: the renderer watches for a disconnect).
      on: vi.fn(),
      isConnected: () => true,
    } as unknown as Browser;
    vi.spyOn(chromium, 'launch').mockResolvedValue(browser);
    const renderer = new PdfRenderer();

    await expect(renderer.render('<html></html>', { timeoutMs: 60 })).rejects.toThrow(
      /PDF render exceeded 60 ms/,
    );
    expect(context.close).toHaveBeenCalledOnce();
    await renderer.close();
  });

  it('retries browser startup after a launch failure', async () => {
    const browser = {
      newContext: vi.fn(async () => ({
        route: vi.fn(async () => {}),
        newPage: vi.fn(async () => ({
          setDefaultTimeout: vi.fn(),
          setContent: vi.fn(async () => {}),
          pdf: vi.fn(async () => new Uint8Array([1])),
        })),
        close: vi.fn(async () => {}),
      })),
      close: vi.fn(async () => {}),
      // A real Browser has both (T-0408: the renderer watches for a disconnect).
      on: vi.fn(),
      isConnected: () => true,
    } as unknown as Browser;
    const launch = vi
      .spyOn(chromium, 'launch')
      .mockRejectedValueOnce(new Error('temporary startup failure'))
      .mockResolvedValueOnce(browser);
    const renderer = new PdfRenderer();

    await expect(renderer.render('<html></html>')).rejects.toThrow('temporary startup failure');
    await expect(renderer.render('<html></html>')).resolves.toEqual(new Uint8Array([1]));
    expect(launch).toHaveBeenCalledTimes(2);
    await renderer.close();
  });
});

/** A fake browser whose `disconnected` listeners the test can fire, as Playwright does on a crash. */
function fakeBrowser(pdfByte: number) {
  const listeners: (() => void)[] = [];
  let connected = true;
  const browser = {
    on: vi.fn((event: string, fn: () => void) => {
      if (event === 'disconnected') listeners.push(fn);
      return browser;
    }),
    isConnected: () => connected,
    newContext: vi.fn(async () => {
      if (!connected) throw new Error('Target page, context or browser has been closed');
      return {
        route: vi.fn(async () => {}),
        newPage: vi.fn(async () => ({
          setDefaultTimeout: vi.fn(),
          setContent: vi.fn(async () => {}),
          pdf: vi.fn(async () => new Uint8Array([pdfByte])),
        })),
        close: vi.fn(async () => {}),
      };
    }),
    close: vi.fn(async () => {}),
  };
  return {
    browser: browser as unknown as Browser,
    crash: () => {
      connected = false;
      for (const fn of listeners) fn();
    },
    dropSilently: () => {
      connected = false;
    },
  };
}

describe('SS-PLAT-378 the renderer relaunches Chromium after it dies [T-0408, M-1]', () => {
  it('SS-PLAT-378 a browser that disconnected (crash, OOM kill) is replaced on the next render', async () => {
    const first = fakeBrowser(1);
    const second = fakeBrowser(2);
    const launch = vi
      .spyOn(chromium, 'launch')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(second.browser);
    const renderer = new PdfRenderer();
    await expect(renderer.render('<p>')).resolves.toEqual(new Uint8Array([1]));
    first.crash();
    await expect(renderer.render('<p>')).resolves.toEqual(new Uint8Array([2]));
    await expect(renderer.render('<p>')).resolves.toEqual(new Uint8Array([2]));
    expect(launch).toHaveBeenCalledTimes(2);
    await renderer.close();
  });

  it('SS-PLAT-378 a cached browser that reports isConnected() false is relaunched even without the event', async () => {
    const first = fakeBrowser(1);
    const second = fakeBrowser(2);
    vi.spyOn(chromium, 'launch')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(second.browser);
    const renderer = new PdfRenderer();
    await renderer.render('<p>');
    first.dropSilently();
    await expect(renderer.render('<p>')).resolves.toEqual(new Uint8Array([2]));
    await renderer.close();
  });

  it('SS-PLAT-378 a late disconnect of the old browser does not discard its replacement', async () => {
    const first = fakeBrowser(1);
    const second = fakeBrowser(2);
    const launch = vi
      .spyOn(chromium, 'launch')
      .mockResolvedValueOnce(first.browser)
      .mockResolvedValueOnce(second.browser);
    const renderer = new PdfRenderer();
    await renderer.render('<p>');
    first.dropSilently();
    await renderer.render('<p>'); // relaunched: second
    first.crash(); // the old browser's event arrives late
    await expect(renderer.render('<p>')).resolves.toEqual(new Uint8Array([2]));
    expect(launch).toHaveBeenCalledTimes(2);
    await renderer.close();
  });
});

describe('SS-PLAT-380 no renderer binary under a writable directory [T-0408, L-1]', () => {
  it('SS-PLAT-380 paths under /tmp, /var/tmp, /dev/shm, $HOME or $TMPDIR are refused', () => {
    for (const bad of [
      '/tmp/chromium',
      '/tmp/.cache/ms-playwright/chromium-1243/chrome-linux/chrome',
      '/var/tmp/chrome',
      '/dev/shm/chrome',
      '/tmp',
    ]) {
      expect(() => pdfRendererOptionsFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: bad }), bad).toThrow(
        /LF_CHROMIUM_EXECUTABLE_PATH .*writable/,
      );
    }
    expect(() =>
      pdfRendererOptionsFromEnv({
        LF_CHROMIUM_EXECUTABLE_PATH: '/home/node/chrome/chrome',
        HOME: '/home/node',
      }),
    ).toThrow(/writable/);
    expect(() =>
      pdfRendererOptionsFromEnv({
        LF_CHROMIUM_EXECUTABLE_PATH: '/scratch/x/chrome',
        TMPDIR: '/scratch/x/',
      }),
    ).toThrow(/writable/);
    // A prefix that is not a path segment is not "under" the directory.
    expect(
      pdfRendererOptionsFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '/tmpfs-ro/chrome', HOME: '/tmp' }),
    ).toEqual({ executablePath: '/tmpfs-ro/chrome' });
    expect(
      pdfRendererOptionsFromEnv({
        LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium',
        HOME: '/',
      }),
    ).toEqual({ executablePath: '/usr/lib/chromium/chromium' });
  });

  it('SS-PLAT-380 no renderer is created when none is configured; a configured one launches that binary', async () => {
    expect(pdfRendererFromEnv({})).toBeNull();
    expect(pdfRendererFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '' })).toBeNull();
    expect(() => pdfRendererFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '/tmp/chrome' })).toThrow(
      /writable/,
    );
    const launch = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error('no browser here'));
    const r = pdfRendererFromEnv({ LF_CHROMIUM_EXECUTABLE_PATH: '/usr/lib/chromium/chromium' });
    expect(r).toBeInstanceOf(PdfRenderer);
    await expect(r?.render('<p>', { timeoutMs: 1_000 })).rejects.toThrow('no browser here');
    expect(launch).toHaveBeenCalledWith({
      headless: true,
      executablePath: '/usr/lib/chromium/chromium',
    });
    await r?.close();
  });
});
