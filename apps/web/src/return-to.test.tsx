/**
 * SS-PLAT-430 (T-0441, DL-1608, T-0391 security review I-4): the sign-in page keeps `return_to`
 * from its URL only when it is a same-origin relative path, and passes it to the tenant login URL;
 * anything else is dropped (sign-in still works, and lands on / afterwards).
 * SS-PLAT-429: after sign-in the invoice page opens the company named in its URL.
 */
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from './App.tsx';
import type { AppEnv } from './env.tsx';
import { sameOriginReturnPath } from './return-to.ts';

const PAGE =
  '/sales/invoices/01900000-0000-7000-8000-000000044101?company_id=01900000-0000-7000-8000-000000044102';

describe('SS-PLAT-430 sameOriginReturnPath [T-0441]', () => {
  it('SS-PLAT-430 accepts same-origin relative paths', () => {
    for (const ok of [PAGE, '/', '/sales/invoices', '/a/b?c=d&e=%2F']) {
      expect(sameOriginReturnPath(ok), ok).toBe(ok);
    }
  });

  it('SS-PLAT-430 refuses everything else', () => {
    for (const bad of [
      'https://evil.example/',
      '//evil.example',
      '///evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      'javascript:alert(1)',
      'evil.example',
      ' /sales',
      '/sales\n/x',
      '/sales\t',
      '/sa les',
      '/sales#x',
      '',
      `/${'a'.repeat(512)}`,
      undefined,
      null,
      42,
      ['/a'],
    ]) {
      expect(sameOriginReturnPath(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

function start(path: string) {
  const fetch = vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(new Response('{}', { status: 404 })),
  );
  const goExternal = vi.fn<(url: string) => void>();
  const env: AppEnv = { apiBase: '', fetch, goExternal };
  render(<App env={env} history={createMemoryHistory({ initialEntries: [path] })} />);
  return { goExternal };
}

async function signIn(path: string) {
  const user = userEvent.setup();
  const { goExternal } = start(path);
  const box = await screen.findByRole('textbox', { name: "Your organisation's sign-in name" });
  await user.type(box, 'harbour-co');
  await user.click(screen.getByRole('button', { name: 'Continue to sign in' }));
  return goExternal;
}

describe('SS-PLAT-430 the sign-in page carries a safe return path to the login URL [T-0441]', () => {
  it('SS-PLAT-430 a same-origin return path goes to the tenant login, and the page says where it leads', async () => {
    const goExternal = await signIn(`/sign-in?return_to=${encodeURIComponent(PAGE)}`);
    expect(goExternal).toHaveBeenCalledWith(
      `/t/harbour-co/auth/login?return_to=${encodeURIComponent(PAGE)}`,
    );
    expect(screen.getByRole('status').textContent).toBe(
      'Sign in to continue. You will come back to the page you opened.',
    );
  });

  it('SS-PLAT-430 any other return path is dropped: plain login, no notice', async () => {
    for (const bad of ['https://evil.example/', '//evil.example', '/\\evil.example']) {
      const goExternal = await signIn(`/sign-in?return_to=${encodeURIComponent(bad)}`);
      expect(goExternal, bad).toHaveBeenCalledWith('/t/harbour-co/auth/login');
      expect(screen.queryByRole('status'), bad).toBeNull();
      document.body.innerHTML = '';
    }
  });
});
