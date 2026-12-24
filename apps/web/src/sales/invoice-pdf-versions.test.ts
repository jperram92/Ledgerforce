/** T-0487 (SS-PLAT-509): the plain words for a stored PDF version on the invoice page. */
import { describe, expect, it } from 'vitest';
import { printedText, stateText, versionReasonText } from './InvoicePdfVersions.tsx';

describe('SS-PLAT-509 PDF version labels [T-0487]', () => {
  it('says why each version exists', () => {
    expect(versionReasonText({ version: 1, reason: null })).toBe('First issued');
    expect(versionReasonText({ version: 2, reason: 'remittance_changed' })).toMatch(
      /bank account changed/,
    );
    expect(versionReasonText({ version: 2, reason: 'remittance_unknown' })).toMatch(/checked/);
  });

  it('marks every version that is not in use as not to be sent', () => {
    expect(stateText('current')).toMatch(/In use/);
    for (const s of ['replaced', 'needs_review', 'outdated'] as const) {
      expect(stateText(s)).toMatch(/not sen[dt]/);
    }
  });

  it('describes printed bank details as a status, never an account', () => {
    expect(printedText('none')).toBe('No bank details');
    expect(printedText('in_force')).toMatch(/in use now/);
    expect(printedText('replaced')).toMatch(/no longer in use/);
    expect(printedText('not_recorded')).toMatch(/Not recorded/);
  });
});
