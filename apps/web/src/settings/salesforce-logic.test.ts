import { describe, expect, it } from 'vitest';
import { AdminApiError } from '../admin/client.ts';
import {
  certificateText,
  checkText,
  dayText,
  environmentText,
  fingerprintText,
  invoicingText,
  salesforceRefusal,
  stagesOf,
} from './salesforce-logic.ts';

describe('Salesforce connection words [T-0518]', () => {
  it('shows the API message when it sent one', () => {
    const e = new AdminApiError(409, {
      error: 'ORG_CHANGE_REFUSED',
      message: 'This company stays connected to the org it started with.',
    });
    expect(salesforceRefusal(e)).toBe('This company stays connected to the org it started with.');
  });

  it('says each check result in plain words, and an unknown code by name', () => {
    expect(checkText(null)).toBe('Not checked yet.');
    expect(checkText('ok')).toMatch(/accepted/);
    expect(checkText('invalid_assertion')).toMatch(/certificate/);
    expect(checkText('weird_code')).toContain('weird_code');
  });

  it('warns about the certificate from the API status', () => {
    const base = { sha256_fingerprint: null, not_after: '2027-02-01T00:00:00.000Z', days_left: 40 };
    expect(certificateText({ ...base, status: 'expiring_soon' })).toBe(
      'The certificate expires on 2027-02-01, in 40 days. Prepare a new one and connect it before then.',
    );
    expect(certificateText({ ...base, status: 'expired' })).toMatch(/expired on 2027-02-01/);
    expect(certificateText({ ...base, status: 'ok' })).toMatch(/valid until/);
    expect(certificateText(null)).toMatch(/No certificate/);
  });

  it('names the environment, splits stages and formats fingerprints', () => {
    expect(environmentText(true)).toBe('Sandbox');
    expect(environmentText(false)).toBe('Production');
    expect(stagesOf('Closed Won\n\n  Won - Signed  \n')).toEqual(['Closed Won', 'Won - Signed']);
    expect(fingerprintText('ab01cd')).toBe('AB:01:CD');
  });

  it('security review 1: another org and no org are said with what to do [DL-1855]', () => {
    expect(checkText('org_changed')).toContain('refreshed sandbox');
    expect(checkText('org_unknown')).toContain('did not say which org');
  });

  it('screen point 1: says what is invoiced from which day, or plainly that nothing is yet', () => {
    expect(dayText('2026-07-01')).toBe('1 July 2026');
    expect(invoicingText('2026-07-01', '2026-12-28')).toBe(
      'Deals won from 1 July 2026 are invoiced.',
    );
    expect(invoicingText(null, '2026-12-28')).toContain('Nothing is imported or drafted yet');
    expect(invoicingText(null, '2026-12-28')).toContain('28 December 2026');
    expect(invoicingText(null, null)).toMatch(/Nothing is imported or drafted yet.*save it\.$/);
  });
});
