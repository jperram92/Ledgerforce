/**
 * SS-PLAT-576 (T-0516, ADR-0150): a tenant without a company opens on "Set up your company" for
 * the Owner, on a plain message for everyone else, whatever page was asked for; once the company
 * exists the page asked for shows. A failing or unknown company list leaves pages as they are.
 */
import { createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App.tsx';
import type { AppEnv } from '../env.tsx';

const SAM = { tenant_id: 't1', user_id: 'u1', display_name: 'Sam Nguyen' };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const OPTIONS = (canCreate: boolean) => ({
  today: '2026-12-27',
  has_company: false,
  can_create: canCreate,
  base_currency: 'AUD',
  chart_template: 'au-services-smb',
  fiscal_year: { start: '2026-07-01', end: '2027-06-30' },
  first_bas_periods: [
    { from: '2026-10-01', to: '2026-12-31' },
    { from: '2027-01-01', to: '2027-03-31' },
  ],
});

type Call = { method: string; path: string; body: unknown; key: string | null };

function start(
  path: string,
  o: { canCreate: boolean; companies?: (n: number) => Response; options?: Response },
) {
  const calls: Call[] = [];
  let created = false;
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : '';
    const [p] = url.split('?');
    const method = init?.method ?? 'GET';
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      method,
      path: p ?? '',
      body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null,
      key: headers['idempotency-key'] ?? null,
    });
    if (p === '/auth/me') return Promise.resolve(json(200, SAM));
    if (p === '/companies' && method === 'GET')
      return Promise.resolve(
        o.companies
          ? o.companies(calls.length)
          : json(200, created ? [{ id: 'c1', name: 'Harbour Co', base_currency: 'AUD' }] : []),
      );
    if (p === '/companies/setup-options')
      return Promise.resolve(o.options ?? json(200, OPTIONS(o.canCreate)));
    if (p === '/companies' && method === 'POST') {
      created = true;
      return Promise.resolve(json(201, { company_id: 'c1', name: 'Harbour Co', replayed: false }));
    }
    return Promise.resolve(json(404, { error: 'not_found' }));
  });
  const env: AppEnv = { apiBase: '', fetch, goExternal: vi.fn() };
  render(<App env={env} history={createMemoryHistory({ initialEntries: [path] })} />);
  return { calls };
}

describe('SS-PLAT-576 before the first company [T-0516]', () => {
  it('the Owner gets "Set up your company" on any page, fills it in and lands on the page asked for', async () => {
    const user = userEvent.setup();
    const { calls } = start('/sales', { canCreate: true });
    expect(
      // The first render of the file loads the whole app: more than the default second when busy.
      await screen.findByRole(
        'heading',
        { level: 1, name: 'Set up your company' },
        { timeout: 10_000 },
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 1, name: 'Sales' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Create the company' }));
    expect(screen.getByRole('alert').textContent).toContain('Enter the legal name.');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);

    await user.type(screen.getByRole('textbox', { name: /^Legal name/ }), 'Harbour Co Pty Ltd');
    await user.type(screen.getByRole('textbox', { name: /^ABN/ }), '51 824 753 556');
    await user.click(screen.getByRole('radio', { name: /Accrual/ }));
    // Accounting review 1 M1: the question, both periods, neither chosen for the owner.
    const group = screen.getByRole('group', {
      name: 'Choose the first BAS period that will be complete in LedgerForce: every sale and purchase from its first day is entered here.',
    });
    const current = screen.getByRole('radio', {
      name: /October to December 2026 \(this quarter\)/,
    }) as HTMLInputElement;
    const next = screen.getByRole('radio', {
      name: /January to March 2027 \(next quarter\)/,
    }) as HTMLInputElement;
    expect(group.contains(current) && group.contains(next)).toBe(true);
    expect(current.checked || next.checked).toBe(false);
    expect(group.textContent).toContain(
      'If sales or purchases of this quarter are only in your old system, choose the next quarter and lodge this one from the old system.',
    );
    // Accounting re-review 2 n1: what was entered here before the first period goes into that BAS.
    expect(group.textContent).toContain(
      'When you lodge those from the old system, include any sale or purchase dated before the first period that you entered in LedgerForce.',
    );
    await user.click(screen.getByRole('button', { name: 'Create the company' }));
    expect(screen.getByRole('alert').textContent).toContain('Choose the first BAS period.');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    await user.click(next);
    expect(screen.getByText(/not after that/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Create the company' }));

    await waitFor(() => {
      expect(calls.find((c) => c.method === 'POST')).toBeTruthy();
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.key).toMatch(/^first-company-/);
    expect(post?.body).toEqual({
      legal_name: 'Harbour Co Pty Ltd',
      abn: '51824753556',
      fiscal_year_start_month: 7,
      gst_registered: true,
      gst_basis: 'accrual',
      bas_frequency: 'quarterly',
      first_bas_period_from: '2027-01-01',
    });
    expect(await screen.findByRole('heading', { level: 1, name: 'Sales' })).toBeTruthy();
  }, 20_000);

  it('someone who may not create it is told the owner has not set it up yet', async () => {
    start('/bank', { canCreate: false });
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Your company is not set up yet' }),
    ).toBeTruthy();
    expect(screen.getByText(/Your owner has not set up the company yet/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Create the company' })).toBeNull();
  });

  it('a company list that fails leaves the page as it is', async () => {
    start('/settings', { canCreate: true, companies: () => json(500, { error: 'x' }) });
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Set up your company' })).toBeNull();
  });
  it('setup options that fail show an error with Try again, not "the owner has not set it up"', async () => {
    start('/', { canCreate: true, options: json(500, { error: 'x' }) });
    expect(
      await screen.findByRole('heading', { name: 'We could not load the company setup' }),
    ).toBeTruthy();
    expect(screen.queryByText(/Your owner has not set up/)).toBeNull();
    expect(screen.getByRole('button', { name: /Try again/ })).toBeTruthy();
  });
});
