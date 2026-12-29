/**
 * T-0508 security review 1 (DL-1835): the recipients digest and the one builder of the events on
 * the way to the invoice email.
 * - L-6: the digest covers the Cc list, and the order of either list does not matter.
 * - M-1: every event after a person's review carries the recipients they approved; a reviewed email
 *   event without them cannot be built.
 */
import { describe, expect, it } from 'vitest';
import { invoiceRecipientsDigest } from './invoice-amounts.ts';
import {
  invoiceEmailPayload,
  invoiceEmailRouteOf,
  NO_RECIPIENTS_DIGEST,
} from './invoice-email-route.ts';

const A = ['ap', 'acme.example'].join('@');
const B = ['boss', 'acme.example'].join('@');
const C = ['copy', 'acme.example'].join('@');

describe('SS-PLAT-571 the recipients digest [T-0508 security review 1 L-6]', () => {
  it('SS-PLAT-571 a Cc added, removed or swapped with the To changes the digest', () => {
    const base = invoiceRecipientsDigest({ to: [A], cc: [] });
    expect(invoiceRecipientsDigest({ to: [A], cc: [C] })).not.toBe(base);
    expect(invoiceRecipientsDigest({ to: [C], cc: [A] })).not.toBe(
      invoiceRecipientsDigest({ to: [A], cc: [C] }),
    );
  });

  it('SS-PLAT-571 order and letter case of either list do not change the digest', () => {
    expect(invoiceRecipientsDigest({ to: [B, A], cc: [] })).toBe(
      invoiceRecipientsDigest({ to: [A, B], cc: [] }),
    );
    expect(invoiceRecipientsDigest({ to: [A], cc: [C, B] })).toBe(
      invoiceRecipientsDigest({ to: [A.toUpperCase()], cc: [B, C] }),
    );
  });

  it('SS-PLAT-571 no recipients has its own digest, unlike any list with an address', () => {
    expect(NO_RECIPIENTS_DIGEST).toBe(invoiceRecipientsDigest({ to: [], cc: [] }));
    expect(NO_RECIPIENTS_DIGEST).not.toBe(invoiceRecipientsDigest({ to: [A], cc: [] }));
  });
});

describe('SS-PLAT-571 one builder for the events on the way to the invoice email [T-0508 security review 1 M-1]', () => {
  const reviewed = {
    partyId: 'p1',
    purpose: 'invoice_email' as const,
    reviewId: 'r1',
    recipientsSha256: 'a'.repeat(64),
  };

  it('SS-PLAT-571 reading an event and building the next one keeps party, purpose, review and recipients', () => {
    const route = invoiceEmailRouteOf({ ...reviewed, renditionId: 'x', paymentLink: 'ready' });
    expect(route).toEqual(reviewed);
    if (!route) throw new Error('no route read');
    expect(invoiceEmailPayload(route, { paymentLink: 'unavailable' })).toEqual({
      ...reviewed,
      paymentLink: 'unavailable',
    });
  });

  it('SS-PLAT-571 an event of the original send (no review) carries no recipients and builds none', () => {
    const route = invoiceEmailRouteOf({ partyId: 'p1' });
    expect(route).toEqual({ partyId: 'p1', purpose: null, reviewId: null, recipientsSha256: null });
    if (!route) throw new Error('no route read');
    expect(invoiceEmailPayload(route)).toEqual({ partyId: 'p1' });
  });

  it('SS-PLAT-571 a reviewed email event without recipients cannot be built; a malformed digest is not read', () => {
    expect(() => invoiceEmailPayload({ ...reviewed, recipientsSha256: null })).toThrow(
      /approved recipients/,
    );
    expect(invoiceEmailRouteOf({ ...reviewed, recipientsSha256: 'nope' })?.recipientsSha256).toBe(
      null,
    );
    expect(invoiceEmailRouteOf({ purpose: 'invoice_email' })).toBeNull();
  });
});
