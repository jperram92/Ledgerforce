/**
 * T-0500 (DL-1781, RQ-0263 addendum): the suggested statement time zone of a new bank account, and
 * the list a person chooses from.
 */
import { describe, expect, it } from 'vitest';
import { STATEMENT_TIMEZONES, suggestedStatementTimezone } from './statement-timezone.ts';

describe('SS-PLAT-558 the suggested statement time zone [T-0500]', () => {
  it('SS-PLAT-558 a Bankwest BSB (bank code 30) suggests Perth, with the reason to check it', () => {
    for (const bsb of ['302-100', '306001', '303 432']) {
      const s = suggestedStatementTimezone(bsb);
      expect(s.zone, bsb).toBe('Australia/Perth');
      expect(s.reason).toContain('Bankwest');
    }
  });

  it('SS-PLAT-558 any other BSB suggests Sydney, whatever state the branch is in', () => {
    for (const bsb of ['062-000', '066-000', '016-000', '633-000', '313-140']) {
      expect(suggestedStatementTimezone(bsb).zone, bsb).toBe('Australia/Sydney');
    }
  });

  it('SS-PLAT-558 the list is the seven Australian region zones, Sydney first', () => {
    expect(STATEMENT_TIMEZONES).toEqual([
      'Australia/Sydney',
      'Australia/Melbourne',
      'Australia/Brisbane',
      'Australia/Adelaide',
      'Australia/Darwin',
      'Australia/Hobart',
      'Australia/Perth',
    ]);
  });
});
