/** Test-only helpers for other packages' tests (never imported by production code). */
export {
  loadCassette,
  startRecordedStripe,
  type ReceivedRequest,
  type RecordedCassette,
  type RecordedInteraction,
  type RecordedStripe,
} from './recorded-stripe.ts';

/** The documented Payment Links fixture (RQ-0115); see its `source` field. */
export const PAYMENT_LINKS_FIXTURE = new URL(
  '../../fixtures/documented/stripe-payment-links-20261102.json',
  import.meta.url,
);

/** The documented Refunds fixture (RQ-0104); see its `source` field. */
export const REFUNDS_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-20261102.json',
  import.meta.url,
);

/** The documented fixture of refunds sent by an approved refund document (T-0172, RQ-0163). */
export const APPROVED_REFUNDS_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-approved-20261115.json',
  import.meta.url,
);

/** The documented fixture of the refund follow-ups: cancel, reconcile, resend (T-0190, T-0189, RQ-0173). */
export const REFUND_FOLLOWUPS_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-followups-20261116.json',
  import.meta.url,
);

export { seedStripePaidCredit, type StripePaidCredit } from './stripe-paid-credit.ts';

/** The documented fixture of the nightly sweep for unrecorded Stripe refunds (T-0208, RQ-0185). */
export const REFUND_SWEEP_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-sweep-20261123.json',
  import.meta.url,
);

/** The documented fixture of the delayed re-check after a Stripe withdrawal (T-0255, ADR-0113). */
export const REFUND_RECHECK_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-recheck-20261129.json',
  import.meta.url,
);

/** The documented fixture of the nightly sweep for failures whose webhook never came (T-0253, RQ-0195). */
export const REFUND_FAILURE_SWEEP_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-failure-sweep-20261129.json',
  import.meta.url,
);

/** The documented fixture of recorded refunds that Stripe later fails or cancels (T-0229, RQ-0194). */
export const REFUND_FAILED_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-failed-20261123.json',
  import.meta.url,
);

/** The documented fixture of approval sends on a worker without a Stripe key (T-0257). */
export const REFUND_KEYLESS_SEND_FIXTURE = new URL(
  '../../fixtures/documented/stripe-refunds-keyless-send-20261130.json',
  import.meta.url,
);

/** The documented fixture of payout balance transactions, one page and two pages (T-0130, RQ-0241). */
export const PAYOUTS_FIXTURE = new URL(
  '../../fixtures/documented/stripe-payouts-20261213.json',
  import.meta.url,
);

/** The documented fixture of payout failures and the payout catch-up sweep (T-0402, RQ-0248). */
export const PAYOUT_FAILURE_SWEEP_FIXTURE = new URL(
  '../../fixtures/documented/stripe-payouts-failure-sweep-20261215.json',
  import.meta.url,
);

/** The documented fixture of the payout failure hardening (T-0448, RQ-0248 addendum). */
export const PAYOUT_HARDENING_FIXTURE = new URL(
  '../../fixtures/documented/stripe-payouts-hardening-20261221.json',
  import.meta.url,
);

/** In-process fake of the payment-link and Checkout Session endpoints (T-0501, RQ-0265). */
export {
  fakeStripePaymentLinks,
  type FakeLink,
  type FakeRequest,
  type FakeSession,
  type FakeStripeLinks,
} from './fake-payment-links.ts';
