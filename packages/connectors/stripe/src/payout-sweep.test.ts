/**
 * The payout sweep logs and returns an error's class and code, never its text (T-0448, the T-0402
 * security review L4; SS-PLAT-442). Pure: the database is a stand-in whose transaction throws an
 * error carrying a company UUID and an amount, as a guard message would.
 */
import type { Database } from '@ledgerforce/db';
import type { Kysely } from 'kysely';
import { describe, expect, it } from 'vitest';
import { StripeApiError } from './client.ts';
import { errorSummary } from './payout-not-posted.ts';
import { sweepStripePayouts } from './payout-sweep.ts';

const SENSITIVE = 'company 0190aaaa-0000-7000-8000-00000000beef amount 1351.32';
const TENANT = '01900000-0000-7000-8000-000000044802';
const day = (d: string) => Date.parse(`${d}T00:00:00Z`) / 1000;

class GuardError extends Error {
  readonly code = '23514';
  constructor() {
    super(`payout failure amount 1.00 must equal ${SENSITIVE}`);
    this.name = 'GuardError';
  }
}

const failingDb = {
  transaction: () => ({
    execute: () => Promise.reject(new GuardError()),
  }),
} as unknown as Kysely<Database>;

const payout = {
  id: 'po_1T0448UnitSweep001',
  object: 'payout',
  amount: 1000,
  arrival_date: day('2026-12-10'),
  automatic: true,
  currency: 'aud',
  livemode: false,
  reconciliation_status: 'completed',
  statement_descriptor: null,
  status: 'paid',
};

describe('SS-PLAT-442 the sweep logs an error class and code, not raw error text [T-0448]', () => {
  it('SS-PLAT-442 a payout that throws is logged and returned with class and code only', async () => {
    const lines: Record<string, unknown>[] = [];
    const result = await sweepStripePayouts(
      failingDb,
      {
        mode: 'test',
        log: (l) => lines.push(l),
        payouts: {
          tenantId: TENANT,
          companyId: TENANT,
          client: {
            listPayouts: ({ status }) => Promise.resolve(status === 'paid' ? [payout] : []),
            listPayoutBalanceTransactions: () => Promise.reject(new Error('not called')),
            retrieveBalanceTransaction: () => Promise.reject(new Error('not called')),
          },
        },
      },
      new Date('2026-12-21T16:05:00Z'),
    );
    expect(result.failed).toEqual([
      {
        stripePayoutId: payout.id,
        status: 'paid',
        errorClass: 'GuardError',
        errorCode: '23514',
      },
    ]);
    expect(lines).toEqual([
      {
        level: 'error',
        event: 'stripe.payout_sweep_failed',
        stripePayoutId: payout.id,
        errorClass: 'GuardError',
        errorCode: '23514',
      },
    ]);
    const all = JSON.stringify({ result, lines });
    expect(all).not.toContain('beef');
    expect(all).not.toContain('1351.32');
  });

  it('errorSummary keeps a well-formed name and code and drops everything else', () => {
    expect(errorSummary(new GuardError())).toEqual({
      errorClass: 'GuardError',
      errorCode: '23514',
    });
    expect(
      errorSummary(Object.assign(new Error('x'), { errorCode: 'INVALID_PAYOUT', code: 'other' })),
    ).toEqual({ errorClass: 'Error', errorCode: 'INVALID_PAYOUT' });
    expect(errorSummary({ name: 'bad name with spaces', code: `has spaces ${SENSITIVE}` })).toEqual(
      { errorClass: 'Error', errorCode: null },
    );
    expect(errorSummary('a string')).toEqual({ errorClass: 'Error', errorCode: null });
    // T-0448 review I-a: the Stripe client keeps its code in `stripeCode`.
    expect(errorSummary(new StripeApiError(400, 'parameter_invalid', `raw ${SENSITIVE}`))).toEqual({
      errorClass: 'StripeApiError',
      errorCode: 'parameter_invalid',
    });
  });
});
