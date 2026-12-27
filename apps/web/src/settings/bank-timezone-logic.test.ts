/**
 * SS-PLAT-558 / SS-PLAT-559 — the words of the bank account statement time zone (T-0500,
 * ADR-0148): the zone names, the suggestion while a BSB is typed (the same rule as the API's), the
 * notice on an account whose zone nobody confirmed, and what a change would do, before and after.
 */
import { describe, expect, it } from 'vitest';
import {
  STATEMENT_ZONES,
  suggestZone,
  zoneChangeDone,
  zoneChangePreviewText,
  zoneLabel,
  zoneNotice,
  zoneNoticeElsewhere,
  zoneStatus,
} from './bank-timezone-logic.ts';

const match = (id: string) => ({
  stripe_payout_id: id,
  entry_no: 'JE-000123',
  posted_on: '2026-11-07',
  bank_date_before: '2026-11-07',
  bank_date_after: '2026-11-06',
});

const account = (over: Record<string, unknown> = {}) => ({
  name: 'Bankwest Operating',
  statement_timezone: 'Australia/Sydney',
  statement_timezone_confirmed: false,
  statement_timezone_suggestion: { zone: 'Australia/Perth', reason: 'Bankwest states …' },
  ...over,
});

describe('SS-PLAT-558 the statement time zone in words [T-0500]', () => {
  it('SS-PLAT-558 offers the seven Australian zones, named by city and state', () => {
    expect(STATEMENT_ZONES).toEqual([
      'Australia/Sydney',
      'Australia/Melbourne',
      'Australia/Brisbane',
      'Australia/Adelaide',
      'Australia/Darwin',
      'Australia/Hobart',
      'Australia/Perth',
    ]);
    expect(zoneLabel('Australia/Perth')).toBe('Perth time (Western Australia)');
    expect(zoneLabel('Australia/Sydney')).toBe('Sydney time (New South Wales)');
    expect(zoneLabel('America/New_York')).toBe('America/New_York');
  });

  it('SS-PLAT-558 suggests Perth for a Bankwest BSB, Sydney for any other, nothing until the BSB has its bank code', () => {
    expect(suggestZone('302-100')?.zone).toBe('Australia/Perth');
    // Bank review F1 and F8 (DL-1805): no late-evening check; "most" banks, our assumption.
    expect(suggestZone('306 001')?.reason).toBe(
      'Bankwest states its statement cut-off in Perth time, so Perth is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
    );
    expect(suggestZone('062-000')?.zone).toBe('Australia/Sydney');
    expect(suggestZone('062-000')?.reason).toBe(
      'Most Australian banks date their statements in Sydney or Melbourne time (our assumption from the banks we checked), so Sydney is suggested. Keep it unless your bank tells you otherwise; if you are unsure, ask the bank which time zone its statement dates use.',
    );
    for (const bsb of ['306 001', '062-000'])
      expect(suggestZone(bsb)?.reason).not.toMatch(/evening/);
    expect(suggestZone('3')).toBeNull();
    expect(suggestZone('')).toBeNull();
  });

  it('SS-PLAT-558 says whether the zone is confirmed, and gives a notice only when nobody confirmed it', () => {
    expect(zoneStatus(account())).toBe('Sydney time (New South Wales), not confirmed');
    expect(zoneStatus(account({ statement_timezone_confirmed: true }))).toBe(
      'Sydney time (New South Wales)',
    );
    expect(zoneNotice(account())).toBe(
      'Bankwest Operating uses Sydney time (New South Wales), which nobody has confirmed, but Perth time (Western Australia) is suggested for its bank. Confirm the time zone under Statement time zone below: until then a failed Stripe payout matched to a deposit on this account may be compared on the wrong date.',
    );
    // The reason is said once, in the zone form, not again in the notice (bank review F7).
    expect(zoneNotice(account())).not.toContain('Bankwest states');
    expect(zoneNotice(account({ statement_timezone_confirmed: true }))).toBeNull();
    expect(
      zoneNotice(
        account({
          statement_timezone: 'Australia/Perth',
          statement_timezone_suggestion: { zone: 'Australia/Perth', reason: 'x' },
        }),
      ),
    ).toBeNull();
    expect(zoneNotice(account({ status: 'archived' }))).toBeNull();
  });

  it('SS-PLAT-558 where people match and reconcile: one notice, only when the stored zone is unconfirmed and differs from the suggestion', () => {
    expect(zoneNoticeElsewhere(account())).toBe(
      'The statement time zone of Bankwest Operating is not confirmed: it uses Sydney time (New South Wales), but Perth time (Western Australia) is suggested for its bank. Until someone confirms it on Settings > Bank accounts, a failed Stripe payout matched on this account may be compared on the wrong date.',
    );
    expect(zoneNoticeElsewhere(account({ statement_timezone_confirmed: true }))).toBeNull();
    expect(
      zoneNoticeElsewhere(
        account({
          statement_timezone: 'Australia/Perth',
          statement_timezone_suggestion: { zone: 'Australia/Perth', reason: 'x' },
        }),
      ),
    ).toBeNull();
    expect(zoneNoticeElsewhere(undefined)).toBeNull();
  });
});

describe('SS-PLAT-559 what a change does, in words [T-0500]', () => {
  it('SS-PLAT-559 the preview counts both kinds and says that nothing is closed', () => {
    expect(
      zoneChangePreviewText({
        become_late: [match('po_1'), match('po_2')],
        no_longer_late: [match('po_3')],
      }),
    ).toEqual([
      '2 matched Stripe payouts would become late matches: each gets a Sync issue to check.',
      '1 flagged match would no longer be late: its Sync issue stays open, with a note that the time zone changed.',
    ]);
    expect(zoneChangePreviewText({ become_late: [match('po_1')], no_longer_late: [] })).toEqual([
      '1 matched Stripe payout would become a late match: it gets a Sync issue to check.',
      'No flagged match would stop being late.',
    ]);
    expect(zoneChangePreviewText({ become_late: [], no_longer_late: [] })).toEqual([
      'No match would become late, and no flagged match would stop being late.',
    ]);
  });

  it('SS-PLAT-559 after saving it says what was raised', () => {
    expect(
      zoneChangeDone({
        account: account({
          statement_timezone: 'Australia/Perth',
          statement_timezone_confirmed: true,
        }),
        changed: true,
        became_late: [match('po_1')],
        no_longer_late: [],
      }),
    ).toBe(
      'Bankwest Operating now uses Perth time (Western Australia), confirmed by you. 1 late match will appear in Sync issues.',
    );
    expect(
      zoneChangeDone({
        account: account({
          statement_timezone: 'Australia/Sydney',
          statement_timezone_confirmed: true,
        }),
        changed: true,
        became_late: [],
        no_longer_late: [match('po_1'), match('po_2')],
      }),
    ).toBe(
      'Bankwest Operating now uses Sydney time (New South Wales), confirmed by you. 2 notes about flagged matches that are no longer late will appear in Sync issues; the earlier issues stay open.',
    );
    expect(
      zoneChangeDone({
        account: account({
          statement_timezone: 'Australia/Sydney',
          statement_timezone_confirmed: true,
        }),
        changed: false,
        became_late: [],
        no_longer_late: [],
      }),
    ).toBe(
      'Bankwest Operating already used Sydney time (New South Wales), confirmed. Nothing changed.',
    );
  });
});
