/**
 * SS-PLAT-305 (unit): the Tax settings screen's wording and choices for `credit_note_bas`
 * (T-0298, ADR-0131, ADR-0124, GP-029, DL-1226). The API decides; these helpers only offer the
 * choices, state the rules and say the refusals in words.
 */
import { describe, expect, it } from 'vitest';
import { AdminApiError } from '../admin/client.ts';
import {
  basPeriodStartHint,
  creditNoteBasChoices,
  creditNoteBasFor,
  creditNoteBasText,
  isBasPeriodStart,
  taxRefusal,
} from './settings-logic.ts';

describe('SS-PLAT-305 credit_note_bas choices on the Tax settings screen', () => {
  it('SS-PLAT-305 offers net (the default, as Xero/QuickBooks) and the ATO adjustment, which is accruals-only [T-0298]', () => {
    const accrual = creditNoteBasChoices('accrual');
    expect(accrual.map((c) => [c.value, c.disabled])).toEqual([
      ['net', false],
      ['ato_adjustment', false],
    ]);
    expect(accrual[0]?.gloss).toMatch(/G1 and 1A/);
    expect(accrual[0]?.gloss).toMatch(/Xero and QuickBooks/);
    expect(accrual[1]?.gloss).toMatch(/1B/);
    expect(accrual[1]?.gloss).toMatch(/G1 is not changed/);
    const cash = creditNoteBasChoices('cash');
    expect(cash.map((c) => [c.value, c.disabled])).toEqual([
      ['net', false],
      ['ato_adjustment', true],
    ]);
    expect(cash[1]?.why).toMatch(/accruals basis/);
    // No basis chosen yet: nothing is disabled; the API decides on save.
    expect(creditNoteBasChoices('').every((c) => !c.disabled)).toBe(true);
  });

  it('SS-PLAT-305 the value sent is net on the cash basis, the choice otherwise [T-0298]', () => {
    expect(creditNoteBasFor('cash', 'ato_adjustment')).toBe('net');
    expect(creditNoteBasFor('cash', 'net')).toBe('net');
    expect(creditNoteBasFor('accrual', 'ato_adjustment')).toBe('ato_adjustment');
    expect(creditNoteBasFor('', 'ato_adjustment')).toBe('ato_adjustment');
  });

  it('SS-PLAT-305 says when a change may start for each BAS frequency, and checks a month [T-0298]', () => {
    expect(basPeriodStartHint('monthly')).toMatch(/first day of any month/);
    expect(basPeriodStartHint('quarterly')).toMatch(/1 July, 1 October, 1 January or 1 April/);
    expect(basPeriodStartHint('annual')).toMatch(/1 July/);
    expect(basPeriodStartHint('')).toMatch(/start of a BAS period/);
    expect(isBasPeriodStart('2027-02', 'monthly')).toBe(true);
    expect(isBasPeriodStart('2027-02', 'quarterly')).toBe(false);
    for (const m of ['2027-01', '2027-04', '2027-07', '2027-10'])
      expect(isBasPeriodStart(m, 'quarterly')).toBe(true);
    expect(isBasPeriodStart('2027-07', 'annual')).toBe(true);
    expect(isBasPeriodStart('2027-01', 'annual')).toBe(false);
    expect(isBasPeriodStart('', 'quarterly')).toBe(true);
  });

  it('SS-PLAT-305 names the setting in force in plain words [T-0298]', () => {
    expect(creditNoteBasText('net')).toMatch(/netted against sales \(G1 and 1A\)/);
    expect(creditNoteBasText('ato_adjustment')).toMatch(/ATO adjustment at 1B/);
  });

  it('SS-PLAT-305 says both refusals in plain words with the dates the API gave [T-0298]', () => {
    expect(
      taxRefusal(
        new AdminApiError(422, {
          error: 'CREDIT_NOTE_BAS_NEEDS_ACCRUALS',
          message: 'credit_note_bas = ato_adjustment applies only on the accruals basis',
        }),
      ),
    ).toMatch(/only on the accruals basis.*Choose “Net against sales”/);
    const mid = taxRefusal(
      new AdminApiError(422, {
        error: 'CREDIT_NOTE_BAS_NOT_PERIOD_START',
        message:
          'credit_note_bas would change to net on 2027-05-01, inside the quarterly BAS period 2027-04-01 to 2027-06-30; a change must start a BAS period, so one BAS never mixes both presentations (the next period starts 2027-07-01)',
      }),
    );
    expect(mid).toMatch(/must start at the beginning of a BAS period/);
    expect(mid).toMatch(/1 Jul 2027/);
  });
});
