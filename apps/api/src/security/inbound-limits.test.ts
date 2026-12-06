/**
 * SS-PLAT-261 (T-0300 m-2, security review r16): the Mailgun and SendGrid inbound routes share one
 * body reader (ADR-0099 addendum, ADR-0126 rule 2), so they share one set of limits. When both
 * routes are configured with limits that differ, the API refuses to start instead of silently
 * applying the Mailgun ones to SendGrid too.
 */
import 'reflect-metadata';
import { describe, expect, it } from 'vitest';
import { createApi } from '../app.ts';
import { DEFAULT_INBOUND_BODY_LIMITS, sharedInboundLimits } from './inbound-body.ts';

const mailgun = { signingKeys: ['k'], inboundDomain: 'inbound.ledgerforce.test' };
const sendgrid = { publicKeys: ['p'], inboundDomain: 'inbound.ledgerforce.test' };

describe('SS-PLAT-261 one limits source for the shared inbound body reader [T-0300]', () => {
  it('SS-PLAT-261 one configured route gives its own limits (or the defaults) [T-0300]', () => {
    expect(sharedInboundLimits(undefined, undefined)).toBeUndefined();
    expect(sharedInboundLimits({ ...mailgun, limits: { maxInFlight: 2 } }, undefined)).toEqual({
      maxInFlight: 2,
    });
    expect(sharedInboundLimits(undefined, { ...sendgrid, limits: { timeoutMs: 5_000 } })).toEqual({
      timeoutMs: 5_000,
    });
    expect(sharedInboundLimits(mailgun, undefined)).toBeUndefined();
  });

  it('SS-PLAT-261 both routes with the same effective limits start, however they are written [T-0300]', () => {
    expect(sharedInboundLimits(mailgun, sendgrid)).toBeUndefined();
    expect(
      sharedInboundLimits(
        { ...mailgun, limits: { maxInFlight: 2 } },
        { ...sendgrid, limits: { maxInFlight: 2 } },
      ),
    ).toEqual({ maxInFlight: 2 });
    // A default written out equals the default left out.
    expect(
      sharedInboundLimits(
        { ...mailgun, limits: { maxInFlight: DEFAULT_INBOUND_BODY_LIMITS.maxInFlight } },
        sendgrid,
      ),
    ).toEqual({ maxInFlight: DEFAULT_INBOUND_BODY_LIMITS.maxInFlight });
  });

  it('SS-PLAT-261 both routes with differing limits are refused, naming the setting [T-0300]', () => {
    const refusal = /Mailgun and SendGrid inbound routes share one body reader.*timeoutMs/;
    expect(() =>
      sharedInboundLimits(
        { ...mailgun, limits: { timeoutMs: 10_000 } },
        { ...sendgrid, limits: { timeoutMs: 5_000 } },
      ),
    ).toThrow(refusal);
    // SendGrid tightened, Mailgun left at the defaults: still two different sets.
    expect(() =>
      sharedInboundLimits(mailgun, { ...sendgrid, limits: { timeoutMs: 5_000 } }),
    ).toThrow(refusal);
    expect(() =>
      sharedInboundLimits({ ...mailgun, limits: { timeoutMs: 5_000 } }, sendgrid),
    ).toThrow(refusal);
  });

  it('SS-PLAT-261 createApi refuses to start with differing limits, before it connects or listens [T-0300]', async () => {
    await expect(
      createApi({
        // Never connected: the check runs first.
        databaseUrl: 'postgres://nobody@127.0.0.1:1/none',
        mailgunInbound: { ...mailgun, limits: { maxInFlight: 4 } },
        sendgridInbound: { ...sendgrid, limits: { maxInFlight: 1 } },
      }),
    ).rejects.toThrow(/share one body reader.*maxInFlight/);
  });
});
