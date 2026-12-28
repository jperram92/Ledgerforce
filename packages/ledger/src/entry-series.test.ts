/**
 * T-0516 (ADR-0150 decision 1.6, DL-1820): every source type the posting engine knows has an
 * entry number series whose prefix is derived from it. The prefixes must be valid series prefixes
 * and all different, since entry numbers are unique per company (migration 0007). A new source
 * type whose derived prefix collides or is too long makes this test fail.
 */
import { describe, expect, it } from 'vitest';
import { entrySeriesFor } from './posting-command.ts';
import { ENTRY_NUMBER_SERIES, entrySeriesPrefix } from './entry-series.ts';
import { SOURCE_TYPES } from './period-matrix.ts';

describe('entry number series per source type [T-0516]', () => {
  it('lists exactly one series per source type, in the engine’s naming', () => {
    expect(ENTRY_NUMBER_SERIES.map((s) => s.code).sort()).toEqual(
      Object.keys(SOURCE_TYPES).map(entrySeriesFor).sort(),
    );
  });

  it('derives a valid, distinct prefix for every source type', () => {
    const prefixes = ENTRY_NUMBER_SERIES.map((s) => s.prefix);
    for (const p of prefixes) expect(p).toMatch(/^[A-Z0-9-]{2,20}$/);
    expect(new Set(prefixes).size).toBe(prefixes.length);
  });

  it('reads like the source type', () => {
    expect(entrySeriesPrefix('ar_invoice')).toBe('AR-INVO-');
    expect(entrySeriesPrefix('manual_journal')).toBe('MANU-JOUR-');
    expect(entrySeriesPrefix('payments_stripe_payout_failure')).toBe('PAYM-STRI-PAYO-FAIL-');
  });
});
