/**
 * SS-PLAT-454 (T-0462, DL-1645; T-0441 security review I-2): TanStack Router builds a match's
 * search as `{ ...raw, ...validated }` (router-core 1.171.34 `router.ts` matchRoutes), so a key a
 * `validateSearch` leaves out keeps its raw string. Every route's validator therefore returns
 * every key it knows, `undefined` when the value is invalid, and the leaf match never carries the
 * raw value. One case per route and key, through the real router. Also the pre-existing crash:
 * `?mailbox_error=__proto__` passed the validator and `CALLBACK_ERRORS['__proto__']` returned
 * `Object.prototype`, which React cannot render.
 */
import { createMemoryHistory } from '@tanstack/react-router';
import { describe, expect, it } from 'vitest';
import { createAppRouter } from './router.tsx';
import { searchKeysOf } from './search.ts';
import { callbackNotice, statusText, testResultText } from './settings/mailbox-logic.ts';
import type { BillsMailbox } from './settings/client.ts';

const ID = '01900000-0000-7000-8000-000000046201';

/** Route full path → one invalid value per search key it knows. */
const INVALID: Record<string, Record<string, string>> = {
  '/sign-in': { reason: 'evil', return_to: '/..//evil.example' },
  '/reports/control-exceptions': { week: 'evil' },
  '/reports/audit-log': {
    actor: '',
    action: '',
    entity_type: '',
    entity_id: '',
    from: '',
    to: '',
    before: '',
  },
  '/settings/sync-issues': { status: 'evil', after: 'evil' },
  '/settings/bills-mailbox': { mailbox: 'evil', mailbox_error: 'Evil!' },
  '/accounting/close': { period: '' },
  '/bank/statements': { account: 'evil', statement: 'evil', line: 'evil', closing: '1e9' },
  '/bank/match': { account: 'evil', statement: 'evil', line: 'evil', closing: '1e9' },
  '/bank/match/transaction': { account: 'evil', statement: 'evil', line: 'evil', closing: '1e9' },
  '/bank/reconciliation': { account: 'evil', statement: 'evil', line: 'evil', closing: '1e9' },
  '/accounting/journals': { status: 'evil' },
  '/sales/invoices/$invoiceId': { company_id: 'evil' },
  '/sales/credit-notes': { invoice: 'evil', credit_note: 'evil', refund: 'evil' },
  '/purchases/bills': { coded: 'evil' },
  '/purchases/bank-details': { change: '' },
  '/reports/trial-balance': { from: 'evil', to: '2026-13-01' },
  '/reports/profit-and-loss': { from: 'evil', to: '2026-13-01' },
  '/reports/balance-sheet': { as_at: 'evil' },
  '/reports/gl-detail': { from: 'evil', to: 'evil', account_id: 'evil', party_id: 'evil' },
  '/reports/aged-receivables': { as_of: 'evil' },
  '/reports/aged-payables': { as_of: 'evil' },
  '/reports/bas': { from: 'evil', to: '2026-13-01' },
};

const router = createAppRouter();
const validated = Object.values(router.routesById).filter(
  (r) => typeof r.options.validateSearch === 'function',
);

describe('SS-PLAT-454 every validateSearch returns every key it knows (I-2) [T-0462]', () => {
  it('SS-PLAT-454 the table covers every route with a validator, with exactly its keys', () => {
    const covered = Object.fromEntries(
      validated.map((r) => [
        r.fullPath,
        searchKeysOf(r.options.validateSearch as (s: Record<string, unknown>) => unknown),
      ]),
    );
    expect(Object.keys(covered).sort()).toEqual(Object.keys(INVALID).sort());
    for (const [path, keys] of Object.entries(covered)) {
      expect(keys, `${path}: validator built with everyKey()`).toBeDefined();
      expect([...(keys ?? [])].sort(), path).toEqual(Object.keys(INVALID[path] ?? {}).sort());
    }
  });

  for (const [path, keys] of Object.entries(INVALID)) {
    for (const [key, bad] of Object.entries(keys)) {
      it(`SS-PLAT-454 ${path} ?${key}=${JSON.stringify(bad)} reaches the page as undefined, not raw`, async () => {
        const href = `${path.replace('$invoiceId', ID)}?${new URLSearchParams({ [key]: bad }).toString()}`;
        const r = createAppRouter(createMemoryHistory({ initialEntries: [href] }));
        await r.load();
        const leaf = r.state.matches.at(-1);
        expect(leaf?.fullPath, href).toBe(path);
        expect(Object.hasOwn(leaf?.search ?? {}, key), href).toBe(true);
        expect((leaf?.search as Record<string, unknown> | undefined)?.[key], href).toBeUndefined();
      });
    }
  }

  it('SS-PLAT-454 a valid value still reaches the page', async () => {
    const r = createAppRouter(
      createMemoryHistory({ initialEntries: [`/accounting/journals?status=draft`] }),
    );
    await r.load();
    expect(r.state.matches.at(-1)?.search).toMatchObject({ status: 'draft' });
  });
});

describe('SS-PLAT-454 mailbox words never index Object.prototype [T-0462]', () => {
  it('SS-PLAT-454 ?mailbox_error=__proto__ (and constructor) gives the generic text, a string', () => {
    for (const code of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const notice = callbackNotice({ mailbox_error: code });
      expect(typeof notice?.text, code).toBe('string');
      expect(notice?.text, code).toBe('The mailbox was not connected. Start again from this page.');
      expect(testResultText(code), code).toBe('The test did not work. Try again later.');
    }
  });

  it('SS-PLAT-454 a poll error named like an Object.prototype member gives the generic text', () => {
    const m = {
      auth_method: 'password',
      provider: null,
      last_polled_at: '2026-12-21T01:00:00Z',
      last_error: 'constructor',
    } as unknown as BillsMailbox;
    expect(statusText(m)).toMatch(/The last check did not work\.$/);
  });
});
