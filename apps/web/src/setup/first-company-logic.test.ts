/** "Set up your company" wording and checks (T-0516, SS-PLAT-576, ADR-0150 decision 8, DL-1809). */
import { describe, expect, it } from 'vitest';
import {
  BASIS_CHOICES,
  BASIS_NOTE,
  blankAnswers,
  isNoCompany,
  periodLabel,
  problemsOf,
  requestOf,
} from './first-company-logic.ts';

describe('first company screen logic [T-0516]', () => {
  it('only a successful empty list means "no company yet"', () => {
    expect(isNoCompany([])).toBe(true);
    expect(isNoCompany([{ id: 'c', name: 'Harbour Co', base_currency: 'AUD' }])).toBe(false);
    expect(isNoCompany(null)).toBe(false);
    expect(isNoCompany(undefined)).toBe(false);
    expect(isNoCompany({})).toBe(false);
  });

  it('names each BAS period in words, the first one as the current one', () => {
    expect(periodLabel({ from: '2026-10-01', to: '2026-12-31' }, 'quarterly', true)).toBe(
      'October to December 2026 (this quarter)',
    );
    expect(periodLabel({ from: '2026-07-01', to: '2026-09-30' }, 'quarterly', false)).toBe(
      'July to September 2026',
    );
    expect(periodLabel({ from: '2026-12-01', to: '2026-12-31' }, 'monthly', true)).toBe(
      'December 2026 (this month)',
    );
    expect(periodLabel({ from: '2026-07-01', to: '2027-06-30' }, 'annual', true)).toBe(
      'July 2026 to June 2027 (this year)',
    );
  });

  it('says the GST basis is required and when it can still be corrected (DL-1809)', () => {
    expect(BASIS_CHOICES.map((b) => b.value)).toEqual(['accrual', 'cash']);
    expect(blankAnswers().gstBasis).toBeNull();
    expect(BASIS_NOTE).toMatch(/registered with the ATO/);
    expect(BASIS_NOTE).toMatch(
      /until you record your first BAS, single-supply contract or GST adjustment/,
    );
    expect(BASIS_NOTE).toMatch(/not after that/);
  });

  it('lists what is missing in plain words, and builds the request', () => {
    const blank = blankAnswers();
    expect(problemsOf(blank)).toEqual([
      'Enter the legal name.',
      'Enter the 11-digit ABN.',
      'Choose how you report GST.',
      'Choose the first BAS period.',
    ]);
    const filled = {
      ...blank,
      legalName: ' Harbour Co Pty Ltd ',
      tradingName: '',
      abn: '51 824 753 556',
      gstBasis: 'cash' as const,
      firstBasPeriodFrom: '2026-10-01',
    };
    expect(problemsOf(filled)).toEqual([]);
    expect(problemsOf({ ...filled, gstRegistered: false })).toEqual([
      'LedgerForce currently needs a business registered for GST.',
    ]);
    expect(requestOf(filled)).toEqual({
      legal_name: 'Harbour Co Pty Ltd',
      abn: '51824753556',
      fiscal_year_start_month: 7,
      gst_registered: true,
      gst_basis: 'cash',
      bas_frequency: 'quarterly',
      first_bas_period_from: '2026-10-01',
    });
    expect(requestOf({ ...filled, tradingName: 'Harbour Co' })).toMatchObject({
      trading_name: 'Harbour Co',
    });
  });
});
