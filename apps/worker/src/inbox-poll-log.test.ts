/**
 * T-0486 AC-2 (DL-1720): the bills inbox poll's operator warnings hold only safe facts: the
 * mailbox id and the error kind. `PollResult.error` is typed as a fixed set of kinds, but the line
 * must not depend on that: a value that is not a kind or not a UUID is reduced, never printed.
 *
 * SS-PLAT-517.
 */
import { describe, expect, it } from 'vitest';
import { inboxPollWarning } from './inbox-poll-jobs.ts';

const MAILBOX = '0190aaaa-0000-7000-8000-000000048603';
// Built from parts: raw provider text with an address, a UUID fragment and an amount.
const RAW = ['NO [AUTHENTICATIONFAILED]', 'user', '@', 'example.test', '0190beef', '123.45'].join(
  ' ',
);

describe('SS-PLAT-517 inbox poll warnings hold the mailbox id and error kind only [T-0486]', () => {
  it("SS-PLAT-517 known kinds keep today's text", () => {
    expect(inboxPollWarning({ mailboxId: MAILBOX, status: 'failed', error: 'auth_failed' })).toBe(
      `bills mailbox ${MAILBOX}: poll failed (auth_failed)`,
    );
    expect(inboxPollWarning({ mailboxId: MAILBOX, status: 'failed' })).toBe(
      `bills mailbox ${MAILBOX}: poll failed (unknown)`,
    );
    expect(
      inboxPollWarning({ mailboxId: MAILBOX, status: 'skipped', error: 'token_rotation_failed' }),
    ).toBe(`bills mailbox ${MAILBOX}: poll backed off (token_rotation_failed)`);
    expect(inboxPollWarning({ mailboxId: MAILBOX, status: 'ok' })).toBeNull();
  });

  it('SS-PLAT-517 raw text in the error or the mailbox id is never printed', () => {
    const hostile = [
      { mailboxId: MAILBOX, status: 'failed', error: RAW },
      { mailboxId: MAILBOX, status: 'skipped', error: RAW },
      { mailboxId: RAW, status: 'failed', error: 'auth_failed' },
    ] as unknown as Parameters<typeof inboxPollWarning>[0][];
    const lines = hostile.map((r) => inboxPollWarning(r) ?? '');
    expect(lines).toEqual([
      `bills mailbox ${MAILBOX}: poll failed (unknown)`,
      `bills mailbox ${MAILBOX}: poll backed off (unknown)`,
      'bills mailbox (invalid id): poll failed (auth_failed)',
    ]);
    for (const l of lines) {
      for (const leak of ['AUTHENTICATIONFAILED', 'example.test', '0190beef', '123.45']) {
        expect(l).not.toContain(leak);
      }
    }
  });
});
