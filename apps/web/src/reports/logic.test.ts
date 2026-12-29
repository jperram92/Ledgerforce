/** Report screen helpers (T-0089): CSV export, dates, search params, plain words. */
import { describe, expect, it } from 'vitest';
import { AdminApiError } from '../admin/client.ts';
import {
  basDefaultNote,
  basNotStarted,
  booksStartHeading,
  booksStartNotes,
  booksStartText,
  basOldestUnrecorded,
  basPeriod,
  csvAmount,
  csvText,
  dateRange,
  dayOnly,
  localToday,
  monthStart,
  readersOf,
  reportMessage,
  subtypeWord,
  toCsv,
} from './logic.ts';

describe('CSV export [T-0089]', () => {
  it('joins rows with CRLF behind a byte-order mark and quotes only when needed', () => {
    expect(
      toCsv([
        ['Code', 'Account'],
        [csvText('1010'), csvText('Operating, main')],
        [csvText('3000'), csvText('Say "hi"\nthere')],
      ]),
    ).toBe('\uFEFFCode,Account\r\n1010,"Operating, main"\r\n3000,"Say ""hi""\nthere"\r\n');
  });

  it('defuses spreadsheet formulas in text but keeps amounts as plain numbers', () => {
    expect(csvText('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvText('+61 2')).toBe("'+61 2");
    expect(csvText('-x')).toBe("'-x");
    expect(csvText('@SUM')).toBe("'@SUM");
    expect(csvAmount('-1100.0000')).toBe('-1100.00');
    expect(csvAmount('12450.0000')).toBe('12450.00');
    expect(csvAmount('0.005')).toBe('0.01');
  });

  it('refuses a JS number as an amount', () => {
    expect(() => csvAmount(1.5 as unknown as string)).toThrow(TypeError);
  });
});

describe('dates [T-0089]', () => {
  it('reads today and the month start in local time', () => {
    const d = new Date(2026, 10, 13, 23, 30);
    expect(localToday(d)).toBe('2026-11-13');
    expect(monthStart('2026-11-13')).toBe('2026-11-01');
  });

  it('keeps only real YYYY-MM-DD days from the URL', () => {
    expect(dayOnly('2026-11-30')).toBe('2026-11-30');
    expect(dayOnly('2026-02-30')).toBeUndefined();
    expect(dayOnly('30-11-2026')).toBeUndefined();
    expect(dayOnly(7)).toBeUndefined();
  });

  it('defaults a range to this month, and an open start only where the report allows it', () => {
    expect(dateRange({}, '2026-11-13', true)).toEqual({ from: '2026-11-01', to: '2026-11-13' });
    expect(dateRange({ to: '2026-10-31' }, '2026-11-13', true)).toEqual({
      from: null,
      to: '2026-10-31',
    });
    expect(dateRange({ to: '2026-10-31' }, '2026-11-13', false)).toEqual({
      from: '2026-10-01',
      to: '2026-10-31',
    });
    expect(dateRange({ from: '2026-07-01' }, '2026-11-13', false)).toEqual({
      from: '2026-07-01',
      to: '2026-11-13',
    });
  });
});

describe('plain words [T-0089]', () => {
  it('names account kinds, and falls back to the subtype in words', () => {
    expect(subtypeWord('operating_revenue')).toBe('Operating income');
    expect(subtypeWord('receivable')).toBe('Money customers owe you');
    expect(subtypeWord('made_up_kind')).toBe('Made up kind');
  });

  it('lists the roles that hold a permission from the role templates', () => {
    expect(readersOf('reports.run')).toBe('Owners, Finance Admins, Accountants and Auditors');
  });

  it('explains report refusals, and keeps other errors to the shared wording', () => {
    expect(
      reportMessage(new AdminApiError(422, { error: 'NO_FISCAL_YEAR', message: 'x' })),
    ).toMatch(/no financial year that holds this date/);
    expect(
      reportMessage(new AdminApiError(400, { error: 'invalid_report_query', message: 'x' })),
    ).toMatch(/Check the dates/);
    expect(reportMessage(new Error('offline'))).toMatch(/did not answer/);
  });
});

describe('BAS preparation period [T-0420]', () => {
  it('defaults to the last full month before today, also across a year end', () => {
    expect(basPeriod({}, '2026-11-15')).toEqual({ from: '2026-10-01', to: '2026-10-31' });
    expect(basPeriod({}, '2027-01-03')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(basPeriod({}, '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
  });

  it('completes a half-given period to its month', () => {
    expect(basPeriod({ from: '2026-07-01' }, '2026-11-15')).toEqual({
      from: '2026-07-01',
      to: '2026-07-31',
    });
    expect(basPeriod({ to: '2026-09-30' }, '2026-11-15')).toEqual({
      from: '2026-09-01',
      to: '2026-09-30',
    });
    expect(basPeriod({ from: '2026-07-01', to: '2026-09-30' }, '2026-11-15')).toEqual({
      from: '2026-07-01',
      to: '2026-09-30',
    });
  });
});

describe('SS-PLAT-536 BAS default period from the API [T-0481]', () => {
  const quarter = {
    from: '2026-07-01',
    to: '2026-09-30',
    frequency: 'quarterly' as const,
    ended: true,
    part_of_period: false,
    settings_change_on: null,
    settings_start_on: null,
    today: '2026-10-01',
    time_zone: 'Australia/Sydney',
  };

  it('opens on the API default when no from or to is given; explicit from/to still win', () => {
    expect(basPeriod({}, '2026-09-30', quarter)).toEqual({ from: '2026-07-01', to: '2026-09-30' });
    expect(basPeriod({ from: '2026-08-01', to: '2026-08-31' }, '2026-09-30', quarter)).toEqual({
      from: '2026-08-01',
      to: '2026-08-31',
    });
    expect(basPeriod({ from: '2026-08-01' }, '2026-09-30', quarter)).toEqual({
      from: '2026-08-01',
      to: '2026-08-31',
    });
  });

  it('says which period was opened and by which day and time zone', () => {
    expect(basDefaultNote(quarter)).toBe(
      'Opened on the last full quarter for the BAS frequency in force, as at 1 Oct 2026 (Australia/Sydney).',
    );
    expect(basDefaultNote({ ...quarter, frequency: 'monthly' })).toContain('last full month');
    expect(basDefaultNote({ ...quarter, frequency: 'annual' })).toContain(
      'last full financial year',
    );
    expect(basDefaultNote({ ...quarter, frequency: null })).toBe(
      'No BAS frequency is in force, so this opened on the last full month, as at 1 Oct 2026 (Australia/Sydney).',
    );
  });
});

describe('T-0516 accounting review 1 M1: the first BAS period has not started', () => {
  const base = {
    from: '2026-11-01',
    to: '2026-11-30',
    frequency: null,
    ended: true,
    part_of_period: false,
    settings_change_on: null,
    settings_start_on: null,
    today: '2026-12-28',
    time_zone: 'Australia/Sydney',
  };
  it('says when preparing starts and what to do with earlier periods; null otherwise', () => {
    expect(basNotStarted({ ...base, settings_first_from: '2027-01-01' })).toBe(
      'LedgerForce prepares your BAS from 1 Jan 2027, the first BAS period chosen when the company was set up. Lodge any earlier BAS that is still due from your old system. Include any sale or purchase dated before that day that you entered in LedgerForce.',
    );
    expect(basNotStarted({ ...base, settings_first_from: null })).toBeNull();
    expect(basNotStarted(base)).toBeNull();
    expect(
      basNotStarted({ ...base, frequency: 'quarterly', settings_first_from: '2027-01-01' }),
    ).toBeNull();
  });
});

describe('SS-PLAT-536 BAS default note after accounting review 1 (DL-1759) [T-0481]', () => {
  const base = {
    from: '2026-10-01',
    to: '2026-12-31',
    frequency: 'quarterly' as const,
    ended: false,
    part_of_period: false,
    settings_change_on: null,
    settings_start_on: null,
    today: '2026-11-15',
    time_zone: 'Australia/Sydney',
  };

  it('P1: the period in progress says it has not ended, with its dates, and never that no frequency is in force', () => {
    const note = basDefaultNote(base);
    expect(note).toBe(
      'Your first BAS period in LedgerForce, 1 Oct 2026 to 31 Dec 2026, has not ended yet. A lodgement can be recorded once it has ended.',
    );
    expect(note).not.toContain('No BAS frequency');
  });

  it('a period cut at a settings change says part of a quarter or year, its dates, and asks to check with the ATO', () => {
    expect(
      basDefaultNote({
        ...base,
        from: '2026-11-01',
        ended: true,
        part_of_period: true,
        settings_change_on: '2026-11-01',
        today: '2027-01-03',
      }),
    ).toBe(
      'Opened on 1 Nov 2026 to 31 Dec 2026, part of a quarter, because the BAS settings change on 1 Nov 2026. Check that the ATO gave you a BAS for these dates.',
    );
    expect(
      basDefaultNote({
        ...base,
        frequency: 'annual',
        from: '2026-07-01',
        to: '2026-12-31',
        ended: true,
        part_of_period: true,
        settings_change_on: '2027-01-01',
        today: '2027-01-03',
      }),
    ).toBe(
      'Opened on 1 July 2026 to 31 Dec 2026, part of a financial year, because the BAS settings change on 1 Jan 2027. Check that the ATO gave you a BAS for these dates.',
    );
    expect(
      basDefaultNote({
        ...base,
        from: '2026-11-01',
        part_of_period: true,
        settings_start_on: '2026-11-01',
      }),
    ).toBe(
      'Your first BAS period in LedgerForce, 1 Nov 2026 to 31 Dec 2026, has not ended yet. A lodgement can be recorded once it has ended. It is part of a quarter, because the BAS settings start on 1 Nov 2026. Check that the ATO gave you a BAS for these dates.',
    );
  });
});

describe('SS-PLAT-551 the oldest BAS period not recorded as lodged in LedgerForce [T-0503]', () => {
  const whole = {
    from: '2025-10-01',
    to: '2025-12-31',
    frequency: 'quarterly' as const,
    bas_period: { from: '2025-10-01', to: '2025-12-31' },
    recorded_in_period: [],
    part_of_period: false,
    settings_change_on: null,
    settings_start_on: null,
    recorded_before: true,
  };
  const oldest = { period: whole, today: '2026-11-15', time_zone: 'Australia/Sydney' };
  const shownQ3 = { from: '2026-07-01', to: '2026-09-30' };
  const LODGED_ELSEWHERE =
    'If you lodged it before you started using LedgerForce, open it, record that lodgement here and then use “Record what was lodged” to enter the BAS as you lodged it, so this link moves on to the next days not recorded.';

  it('SS-PLAT-551 names the period, says "not recorded as lodged in LedgerForce" and does not claim it is unlodged', () => {
    expect(basOldestUnrecorded(oldest, shownQ3)).toEqual({
      text: 'The oldest BAS period not recorded as lodged in LedgerForce is 1 Oct 2025 to 31 Dec 2025. It may have been lodged with the ATO without being recorded here.',
      link: 'Open 1 Oct 2025 to 31 Dec 2025',
      search: { from: '2025-10-01', to: '2025-12-31' },
    });
  });

  it('SS-PLAT-551 review M1: a partly recorded period names its uncovered days and says which part is recorded', () => {
    const part = {
      ...whole,
      from: '2025-12-01',
      recorded_in_period: [{ from: '2025-10-01', to: '2025-11-30' }],
    };
    expect(basOldestUnrecorded({ ...oldest, period: part }, shownQ3)).toEqual({
      text: 'The oldest days not recorded as lodged in LedgerForce are 1 Dec 2025 to 31 Dec 2025, in the BAS period 1 Oct 2025 to 31 Dec 2025: 1 Oct 2025 to 30 Nov 2025 of it is already recorded. Check which dates the BAS you lodged covered. If it covered the whole period, LedgerForce cannot change the recorded dates yet; do not record a BAS you did not lodge. These days may have been lodged with the ATO without being recorded here.',
      link: 'Open 1 Dec 2025 to 31 Dec 2025',
      search: { from: '2025-12-01', to: '2025-12-31' },
    });
    // Two recorded parts are both named.
    const two = {
      ...whole,
      from: '2025-11-01',
      to: '2025-11-30',
      recorded_in_period: [
        { from: '2025-10-01', to: '2025-10-31' },
        { from: '2025-12-01', to: '2025-12-31' },
      ],
    };
    expect(basOldestUnrecorded({ ...oldest, period: two }, shownQ3)?.text).toContain(
      ': 1 Oct 2025 to 31 Oct 2025 and 1 Dec 2025 to 31 Dec 2025 of it are already recorded.',
    );
  });

  it('SS-PLAT-551 review m1: a period cut at a settings change gets the default period’s note', () => {
    const cut = {
      ...whole,
      to: '2025-10-31',
      bas_period: { from: '2025-10-01', to: '2025-10-31' },
      part_of_period: true,
      settings_change_on: '2025-11-01',
    };
    expect(basOldestUnrecorded({ ...oldest, period: cut }, shownQ3)?.text).toBe(
      'The oldest BAS period not recorded as lodged in LedgerForce is 1 Oct 2025 to 31 Oct 2025. It may have been lodged with the ATO without being recorded here. This BAS period is part of a quarter, because the BAS settings change on 1 Nov 2025. Check that the ATO gave you a BAS for these dates.',
    );
    const start = {
      ...whole,
      from: '2025-08-01',
      to: '2025-09-30',
      bas_period: { from: '2025-08-01', to: '2025-09-30' },
      part_of_period: true,
      settings_start_on: '2025-08-01',
    };
    expect(basOldestUnrecorded({ ...oldest, period: start }, shownQ3)?.text).toContain(
      'This BAS period is part of a quarter, because the BAS settings start on 1 Aug 2025. Check that the ATO gave you a BAS for these dates.',
    );
  });

  it('SS-PLAT-551 review m3: with nothing recorded before it, the text says what to do with a BAS lodged before LedgerForce', () => {
    expect(
      basOldestUnrecorded({ ...oldest, period: { ...whole, recorded_before: false } }, shownQ3)
        ?.text,
    ).toBe(
      `The oldest BAS period not recorded as lodged in LedgerForce is 1 Oct 2025 to 31 Dec 2025. It may have been lodged with the ATO without being recorded here. ${LODGED_ELSEWHERE}`,
    );
    expect(basOldestUnrecorded(oldest, shownQ3)?.text).not.toContain('before you started');
  });

  it('SS-PLAT-551 accounting review 2 n1: with part of the period recorded, the text never offers to record a BAS lodged before LedgerForce for the uncovered days', () => {
    const middle = {
      ...whole,
      from: '2025-10-01',
      to: '2025-10-31',
      recorded_in_period: [{ from: '2025-11-01', to: '2025-11-30' }],
      recorded_before: false,
    };
    const text = basOldestUnrecorded({ ...oldest, period: middle }, shownQ3)?.text ?? '';
    expect(text).toContain('1 Nov 2025 to 30 Nov 2025 of it is already recorded.');
    expect(text).not.toContain('before you started');
    expect(text).not.toContain('Record what was lodged');
  });

  it('SS-PLAT-551 accounting review 2 n4: a part recorded and a settings cut together say which BAS period is part of a quarter', () => {
    const both = {
      ...whole,
      from: '2025-10-01',
      to: '2025-10-15',
      bas_period: { from: '2025-10-01', to: '2025-10-31' },
      recorded_in_period: [{ from: '2025-10-16', to: '2025-10-31' }],
      part_of_period: true,
      settings_change_on: '2025-11-01',
    };
    const text = basOldestUnrecorded({ ...oldest, period: both }, shownQ3)?.text ?? '';
    expect(text).toContain(
      'These days may have been lodged with the ATO without being recorded here. This BAS period is part of a quarter, because the BAS settings change on 1 Nov 2025.',
    );
    expect(text).not.toContain(' It is part of');
  });

  it('SS-PLAT-551 nothing when every ended period is recorded, when it is the period shown, or before the answer', () => {
    expect(
      basOldestUnrecorded({ ...oldest, period: null }, { from: '2026-07-01', to: '2026-09-30' }),
    ).toBeNull();
    expect(basOldestUnrecorded(oldest, { from: '2025-10-01', to: '2025-12-31' })).toBeNull();
    expect(basOldestUnrecorded(undefined, { from: '2026-07-01', to: '2026-09-30' })).toBeNull();
  });
});

describe('SS-PLAT-564 a BAS after a change of GST basis [T-0499]', () => {
  it('says why the BAS cannot be recorded, with the day of the change from the API', () => {
    const text = reportMessage(
      new AdminApiError(409, {
        error: 'BASIS_CHANGED',
        message:
          "This BAS cannot be recorded: the company's GST basis changed on 1 Oct 2026. LedgerForce cannot yet move documents between the cash and accruals methods, so a BAS that crosses a change of basis could be wrong. Ask a registered tax or BAS agent how to make the change.",
      }),
    );
    expect(text).toContain('1 Oct 2026');
    expect(text).toContain('registered tax or BAS agent');
  });
});

describe('SS-PLAT-584 the BAS says when the books start inside its period [T-0528, accounting review 1]', () => {
  const OB = {
    kind: 'opening_balance' as const,
    starts_on: '2026-12-01',
    missing_from: '2026-10-01',
    missing_to: '2026-11-30',
  };
  const FIRST = {
    kind: 'first_entry' as const,
    starts_on: '2026-10-20',
    missing_from: '2026-10-01',
    missing_to: '2026-10-19',
  };
  const Q4 = { periodTo: '2026-12-31', lodged: false };
  it('M1 + M2: with an opening balance inside the period, one BAS for the whole period, the old figures added; never "enter" them', () => {
    const t = booksStartText(OB, Q4);
    expect(t).toBe(
      'Your books in LedgerForce start on 1 Dec 2026, so sales and purchases from 1 Oct 2026 to 30 Nov 2026 are not in this BAS. Lodge one BAS for the whole period: add the figures for those days from your old system to the figures here.',
    );
    expect(t).not.toMatch(/enter/i);
  });
  it('M2: the whole period missing (opening balance on its last day or later): lodge it from the old system', () => {
    expect(booksStartText({ ...OB, starts_on: '2027-01-01', missing_to: '2026-12-31' }, Q4)).toBe(
      'Your books in LedgerForce start on 1 Jan 2027, so sales and purchases from 1 Oct 2026 to 31 Dec 2026 are not in this BAS. Lodge this BAS from your old system.',
    );
  });
  it('without an opening balance: enter them if there were any, or add the old figures', () => {
    expect(booksStartText(FIRST, Q4)).toBe(
      'The first entry in LedgerForce is dated 20 Oct 2026, so any sales and purchases from 1 Oct 2026 to 19 Oct 2026 are not in this BAS. If you had any, enter them with their tax codes before you lodge, or add their figures from your old system.',
    );
  });
  it('cash basis: payments received and made; entering them with their invoices and bills only without an opening balance', () => {
    expect(booksStartText(OB, { ...Q4, basis: 'cash' })).toBe(
      'Your books in LedgerForce start on 1 Dec 2026, so payments received and made from 1 Oct 2026 to 30 Nov 2026 are not in this BAS. Lodge one BAS for the whole period: add the figures for those days from your old system to the figures here.',
    );
    expect(booksStartText(FIRST, { ...Q4, basis: 'cash' })).toBe(
      'The first entry in LedgerForce is dated 20 Oct 2026, so any payments received and made from 1 Oct 2026 to 19 Oct 2026 are not in this BAS. If you had any, enter them with their invoices and bills before you lodge, or add their figures from your old system.',
    );
  });
  it('m4: a BAS recorded as lodged is not told to lodge again', () => {
    for (const b of [OB, FIRST]) {
      const t = booksStartText(b, { ...Q4, lodged: true });
      expect(t).not.toMatch(/Lodge|enter/);
      expect(t).toMatch(
        / are not in this BAS\. This BAS is recorded as lodged\. If the BAS you lodged left out those days, ask your registered tax or BAS agent whether to correct it on a later BAS\.$/,
      );
    }
  });
  it('m3: the heading names payments on the cash basis', () => {
    expect(booksStartHeading('accrual')).toBe('Sales and purchases missing from this BAS');
    expect(booksStartHeading('cash')).toBe('Payments missing from this BAS');
  });
});

describe('SS-PLAT-584 the warning kept with a recorded BAS [T-0528 AC-3, accounting review 1 M3]', () => {
  const W = {
    kind: 'opening_balance' as const,
    starts_on: '2026-09-01',
    missing_from: '2026-07-01',
    missing_to: '2026-08-31',
  };
  const ctx = { periodTo: '2026-09-30', lodged: true };
  const KEPT = 'This warning was kept with the BAS when it was recorded as lodged.';
  it('says it was kept only when kind and every date are equal', () => {
    expect(booksStartNotes(W, W, ctx)).toEqual([booksStartText(W, ctx), KEPT]);
  });
  it('M3: another warning now (opening balance replaced): both are shown, the kept one named', () => {
    const now = { ...W, starts_on: '2026-08-01', missing_to: '2026-07-31' };
    const notes = booksStartNotes(now, W, ctx);
    expect(notes).toEqual([
      booksStartText(now, ctx),
      `When this BAS was recorded: ${booksStartText(W, ctx)}`,
    ]);
    expect(notes).not.toContain(KEPT);
    for (const d of [
      { kind: 'first_entry' as const },
      { missing_from: '2026-07-02' },
      { starts_on: '2026-09-02' },
    ]) {
      expect(booksStartNotes({ ...W, ...d }, W, ctx)).not.toContain(KEPT);
    }
  });
  it('the kept one alone when none applies now; only the present one when none was kept; or nothing', () => {
    expect(booksStartNotes(null, W, ctx)).toEqual([
      `When this BAS was recorded: ${booksStartText(W, ctx)}`,
    ]);
    expect(booksStartNotes(W, null, ctx)).toEqual([booksStartText(W, ctx)]);
    expect(booksStartNotes(null, null, ctx)).toBeNull();
    expect(booksStartNotes(undefined, undefined, ctx)).toBeNull();
  });
});
