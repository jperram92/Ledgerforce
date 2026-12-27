/**
 * The late-match Sync issue's message (T-0500 security re-review 2 N3, bank re-review 2 R1 and R2;
 * DL-1816). Pure.
 * - The advice comes in the order a person decides: is the line this payout? keep it; under a
 *   completed reconciliation post only a missing deposit entry; in a locked period reopen; then
 *   unmatch. GP-061 already cancelled the payout, so nothing else is posted.
 * - The message fits the 1,000 characters the issue keeps, and the advice is never cut: in the
 *   longest case (a zone note with the longest names, a same-day line) the facts are shortened.
 */
import { describe, expect, it } from 'vitest';
import {
  PAYOUT_LATE_MATCH_ADVICE,
  payoutLateMatchMessage,
  StripePayoutLateMatchError,
} from './payout-late-match.ts';

const ADVICE =
  'Check the bank statement: is this line this payout? If so, keep the match and ignore this issue with a note. If not, and a completed bank reconciliation covers the line, it cannot be unmatched: the failure entry already cancelled the payout, so only record the deposit’s own entry, in an open period, if it is missing, and ignore this issue with a note. Otherwise unmatch it on the bank reconciliation screen (have a locked period reopened first; this cannot be undone), match the right entry and retry.';

describe('SS-PLAT-559 the late-match message: the advice in the order a person decides, never cut [T-0500]', () => {
  it('SS-PLAT-559 a line after the failure: the facts, then the advice', () => {
    expect(PAYOUT_LATE_MATCH_ADVICE).toBe(ADVICE);
    expect(
      payoutLateMatchMessage({
        stripePayoutId: 'po_1T0500MsgA001',
        failedOn: '2026-11-06',
        bankZone: 'Australia/Perth',
        entryNo: 'JE-000123',
        line: { bankAccount: 'Bankwest Operating', postedOn: '2026-11-07' },
      }),
    ).toBe(
      `Stripe payout po_1T0500MsgA001 failed on 2026-11-06 (the bank's date, Australia/Perth), but its payout entry JE-000123 is matched to the statement line dated 2026-11-07 on bank account Bankwest Operating. A deposit after the failure is unlikely to come from this payout. ${ADVICE}`,
    );
  });

  it('SS-PLAT-559 a line on the failure date, matched after the failure was recorded, with the zone note', () => {
    expect(
      payoutLateMatchMessage({
        note: 'The statement time zone of bank account Bankwest Operating was changed from Australia/Sydney to Australia/Perth.',
        stripePayoutId: 'po_1T0500MsgB001',
        failedOn: '2026-11-06',
        bankZone: 'Australia/Perth',
        entryNo: 'JE-000124',
        line: { bankAccount: 'Bankwest Operating', postedOn: '2026-11-06' },
      }),
    ).toBe(
      `The statement time zone of bank account Bankwest Operating was changed from Australia/Sydney to Australia/Perth. Stripe payout po_1T0500MsgB001 failed on 2026-11-06 (the bank's date, Australia/Perth), but its payout entry JE-000124 is matched to the statement line dated 2026-11-06 on bank account Bankwest Operating, the failure date, after the failure was recorded: LedgerForce now refuses that, so another statement time zone allowed it. ${ADVICE}`,
    );
  });

  it('SS-PLAT-559 the longest case fits 1,000 characters and keeps the whole advice; the error keeps it whole', () => {
    const name = 'N'.repeat(100); // bank account names are cut to 100 characters
    const zone = 'Z'.repeat(64); // zone texts in the event are cut to 64 characters
    const message = payoutLateMatchMessage({
      note: `The statement time zone of bank account ${name} was changed from ${zone} to ${zone}.`,
      stripePayoutId: `po_${'X'.repeat(60)}`,
      failedOn: '2026-11-06',
      bankZone: zone,
      entryNo: `JE-${'9'.repeat(20)}`,
      line: { bankAccount: name, postedOn: '2026-11-06' },
    });
    expect(message.length).toBeLessThanOrEqual(1000);
    expect(message.endsWith(` ${ADVICE}`)).toBe(true);
    expect(message.startsWith('The statement time zone of bank account NNNN')).toBe(true);
    expect(new StripePayoutLateMatchError(message, 'po_x').message).toBe(message);
  });
});
