/**
 * SS-PLAT-262 (T-0300 m-4, security review r16, RQ-0214 Q1, DL-1213): a link built from a stored
 * Salesforce instance URL is shown only for https on a Salesforce-owned host (`*.salesforce.com`,
 * `*.force.com`, which cover `*.my.salesforce.com` and `*.lightning.force.com`), with no port and
 * no credentials. Anything else is not a link.
 */
import { describe, expect, it } from 'vitest';
import { salesforceHref } from './salesforce-link.ts';

describe('SS-PLAT-262 Salesforce links only to Salesforce hosts [T-0300]', () => {
  it('SS-PLAT-262 accepts https My Domain, sandbox, scratch, legacy and Lightning hosts [T-0300]', () => {
    for (const u of [
      'https://harbour.my.salesforce.com/001G000001SUbc4IAD',
      'https://harbour--uat.sandbox.my.salesforce.com/001G000001SUbc4IAD',
      'https://speed-ruby-1234.scratch.my.salesforce.com/001G000001SUbc4IAD',
      'https://na1.salesforce.com/001G000001SUbc4IAD',
      'https://harbour.lightning.force.com/001G000001SUbc4IAD',
    ]) {
      expect(salesforceHref(u), u).toBe(u);
    }
    // The parser lower-cases the host; the link is the normalised URL.
    expect(salesforceHref('https://HARBOUR.My.Salesforce.COM/001G000001SUbc4IAD')).toBe(
      'https://harbour.my.salesforce.com/001G000001SUbc4IAD',
    );
  });

  it('SS-PLAT-262 refuses other hosts, look-alikes, ports, credentials, http and non-URLs [T-0300]', () => {
    for (const u of [
      'https://evil.example/001G000001SUbc4IAD',
      'https://harbour.my.salesforce.com.evil.example/001G000001SUbc4IAD',
      'https://evilsalesforce.com/001G000001SUbc4IAD',
      'https://salesforce.com/001G000001SUbc4IAD',
      'https://force.com.evil.example/001G000001SUbc4IAD',
      'https://my-salesforce.com.evil.example/x',
      'https://harbour.my.salesforce.com:8443/001G000001SUbc4IAD',
      'https://user:pw@harbour.my.salesforce.com/001G000001SUbc4IAD',
      'https://user@harbour.my.salesforce.com/001G000001SUbc4IAD',
      'http://harbour.my.salesforce.com/001G000001SUbc4IAD',
      'javascript:alert(1)//.salesforce.com',
      'data:text/html,x.salesforce.com',
      '//harbour.my.salesforce.com/001G000001SUbc4IAD',
      'harbour.my.salesforce.com/001G000001SUbc4IAD',
      'https://harbour.my.salesforce.com./001G000001SUbc4IAD',
      '',
    ]) {
      expect(salesforceHref(u), u).toBeNull();
    }
    expect(salesforceHref(null)).toBeNull();
    expect(salesforceHref(undefined)).toBeNull();
  });
});
