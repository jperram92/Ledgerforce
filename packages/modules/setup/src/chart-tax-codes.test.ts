/**
 * T-0516 accounting review 1 m5: every default tax code the chart template gives an account is a
 * code the company actually gets (the standard AU codes seeded with it). Only new companies are
 * affected: the template is read when a company is created.
 */
import { auServicesSmb } from '@ledgerforce/gl';
import { AU_TAX_CODES } from '@ledgerforce/tax';
import { describe, expect, it } from 'vitest';

describe('the AU services chart names only tax codes that exist [T-0516 m5]', () => {
  it('each defaultTaxCode is a standard code', () => {
    const known = new Set(AU_TAX_CODES.map((c) => c.code));
    const unknown = auServicesSmb.accounts
      .filter((a) => a.defaultTaxCode !== undefined && !known.has(a.defaultTaxCode))
      .map((a) => `${a.code} ${a.defaultTaxCode ?? ''}`);
    expect(unknown).toEqual([]);
  });
});
