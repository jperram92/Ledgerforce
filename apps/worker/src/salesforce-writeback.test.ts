/**
 * SS-PLAT-428 (T-0441, DL-1609, RQ-0250 addendum A2 finding 6, ADR-0143 decision item 4): the
 * worker registers the Salesforce write-back handler with the deployment's https public origin, so
 * LF_Invoice__c.LF_PDF_Link__c is written in a deployment. An http (or missing) LF_PUBLIC_URL is
 * refused as the link base: the handler is still registered, without links, and the reason is
 * logged. Without the KMS (sealed Salesforce tokens) nothing is registered. A value that is not an
 * http(s) origin stops the worker at start — only when the KMS is configured (T-0462, DL-1646,
 * T-0441 security review I-4): without it the value is never used, so it is logged as ignored and
 * the worker's other work (outbox, renders, email, Stripe) keeps running.
 */
import {
  fetchHttpPost,
  fetchHttpRequest,
  SALESFORCE_WRITEBACK_HANDLER,
  salesforceWriteBackHandler,
  type WriteBackHandlerDeps,
} from '@ledgerforce/connector-salesforce';
import { HandlerRegistry } from '@ledgerforce/outbox';
import type { Kms } from '@ledgerforce/shared/crypto';
import { describe, expect, it } from 'vitest';
import { salesforceWriteBackFromEnv } from './salesforce-writeback.ts';

const kms: Kms = {
  activeKeyId: 'test-key',
  wrap: () => Promise.reject(new Error('not used in this test')),
  unwrap: () => Promise.reject(new Error('not used in this test')),
};

/** Builds the real handler and remembers the deps it was given. */
function spy() {
  const seen: WriteBackHandlerDeps[] = [];
  return {
    seen,
    build: (deps: WriteBackHandlerDeps) => {
      seen.push(deps);
      return salesforceWriteBackHandler(deps);
    },
  };
}

describe('SS-PLAT-428 the worker registers the Salesforce write-back handler [T-0441]', () => {
  it('SS-PLAT-428 an https LF_PUBLIC_URL is the PDF link base of the registered handler', () => {
    const s = spy();
    const out = salesforceWriteBackFromEnv(
      { LF_PUBLIC_URL: 'https://ledger.example.com/' },
      { kms, build: s.build },
    );
    expect(out.publicUrl).toBe('https://ledger.example.com');
    expect(out.warnings).toEqual([]);
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]?.publicUrl).toBe('https://ledger.example.com');
    expect(s.seen[0]?.kms).toBe(kms);
    expect(s.seen[0]?.tokenHttp).toBe(fetchHttpPost);
    expect(s.seen[0]?.http).toBe(fetchHttpRequest);
    const handler = out.handler;
    if (!handler) throw new Error('no handler');
    expect(handler.name).toBe(SALESFORCE_WRITEBACK_HANDLER);
    const registry = new HandlerRegistry().register(handler);
    expect(registry.forTopic('invoice.posted').map((h) => h.name)).toEqual([
      SALESFORCE_WRITEBACK_HANDLER,
    ]);
  });

  it('SS-PLAT-428 an http LF_PUBLIC_URL is refused as the link base: handler without links, reason logged', () => {
    for (const url of ['http://ledgerforce.localhost:8080', 'http://ledger.example.com']) {
      const s = spy();
      const out = salesforceWriteBackFromEnv({ LF_PUBLIC_URL: url }, { kms, build: s.build });
      expect(out.handler, url).not.toBeNull();
      expect(out.publicUrl, url).toBeNull();
      expect(s.seen[0] && 'publicUrl' in s.seen[0], url).toBe(false);
      expect(out.warnings, url).toEqual([
        'LF_PUBLIC_URL is not https: Salesforce invoices get no PDF link (LF_PDF_Link__c)',
      ]);
    }
  });

  it('SS-PLAT-428 no LF_PUBLIC_URL (unset or empty): handler without links, reason logged', () => {
    for (const env of [{}, { LF_PUBLIC_URL: '' }]) {
      const s = spy();
      const out = salesforceWriteBackFromEnv(env, { kms, build: s.build });
      expect(out.handler).not.toBeNull();
      expect(out.publicUrl).toBeNull();
      expect(s.seen[0] && 'publicUrl' in s.seen[0]).toBe(false);
      expect(out.warnings).toEqual([
        'LF_PUBLIC_URL not set: Salesforce invoices get no PDF link (LF_PDF_Link__c)',
      ]);
    }
  });

  it('SS-PLAT-428 without the KMS no handler is registered and the gap is logged', () => {
    const s = spy();
    const out = salesforceWriteBackFromEnv(
      { LF_PUBLIC_URL: 'https://ledger.example.com' },
      { kms: null, build: s.build },
    );
    expect(out.handler).toBeNull();
    expect(s.seen).toEqual([]);
    expect(out.warnings).toEqual([
      'LF_KMS_PROVIDER not set: nothing is written back to Salesforce',
    ]);
  });

  it('SS-PLAT-428 a value that is not an http(s) origin stops the worker at start', () => {
    for (const bad of [
      'ledger.example.com',
      'ftp://ledger.example.com',
      'https://ledger.example.com/app',
      'https://user:pw@ledger.example.com',
      'https://ledger.example.com/?x=1',
      'javascript:alert(1)',
    ]) {
      expect(() => salesforceWriteBackFromEnv({ LF_PUBLIC_URL: bad }, { kms }), bad).toThrow(
        /^LF_PUBLIC_URL must be an http\(s\) origin without a path$/,
      );
    }
  });

  it('SS-PLAT-428 without the KMS a malformed LF_PUBLIC_URL is logged as ignored, not fatal [T-0462]', () => {
    for (const bad of [
      'ledger.example.com',
      'https://ledger.example.com/app',
      'https://user:pw@ledger.example.com',
      'javascript:alert(1)',
    ]) {
      const s = spy();
      const out = salesforceWriteBackFromEnv({ LF_PUBLIC_URL: bad }, { kms: null, build: s.build });
      expect(out.handler, bad).toBeNull();
      expect(out.publicUrl, bad).toBeNull();
      expect(s.seen, bad).toEqual([]);
      expect(out.warnings, bad).toEqual([
        'LF_KMS_PROVIDER not set: nothing is written back to Salesforce',
        'LF_PUBLIC_URL is not an http(s) origin without a path: ignored, because nothing is written back',
      ]);
      // The value itself is never echoed (secrets or credentials may be in it).
      expect(out.warnings.join(' '), bad).not.toContain(bad);
    }
  });
});
