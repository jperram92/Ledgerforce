/**
 * Postmark inbound primitives (T-0224, ADR-0139 rules 1 and 3, RQ-0242 F1–F3): credential parsing
 * and strength, constant-time Basic check over several pairs, the source allow-list, payload checks
 * and the 403 mapping of terminal refusals. Pure; no database.
 */
import { describe, expect, it } from 'vitest';
import { InboundWebhookError } from './inbound-webhook.ts';
import {
  checkPostmarkAuthorization,
  postmarkAllowList,
  postmarkCredentials,
  postmarkPayload,
  postmarkReplayKey,
  postmarkStatus,
} from './postmark-inbound.ts';
import {
  postmarkAuthorization,
  postmarkCredential,
  postmarkInbound,
} from './testing/postmark-inbound.ts';

const reason = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof InboundWebhookError) return e.reason;
    throw e;
  }
  return 'accepted';
};

const PAIR = postmarkCredential();
const OTHER = postmarkCredential('roll');

describe('credentials (ADR-0139 rule 1)', () => {
  it('accepts one or more user:password pairs of the required strength', () => {
    expect(postmarkCredentials(PAIR)).toEqual([PAIR]);
    expect(postmarkCredentials(` ${PAIR} , ${OTHER} `)).toEqual([PAIR, OTHER]);
  });

  it('refuses a weak, malformed or empty pair, naming no value', () => {
    const user = PAIR.split(':')[0] ?? '';
    for (const bad of [
      '',
      'nocolon',
      `${user}:short`,
      `:${'a'.repeat(40)}`,
      `bad user:${'a'.repeat(40)}`,
      `${user}:${'a'.repeat(39)}:x`,
      `${user}:${'a'.repeat(39)}@`,
      `${PAIR},`,
    ]) {
      let msg = '';
      try {
        postmarkCredentials(bad);
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg, bad).toMatch(/^Postmark inbound credentials:/);
      if (bad.length > 8) expect(msg).not.toContain(bad.split(':')[1] ?? '');
    }
  });
});

describe('Basic check (ADR-0139 rule 3)', () => {
  const creds = postmarkCredentials(`${PAIR},${OTHER}`);
  const check = (h: string | undefined) => reason(() => checkPostmarkAuthorization(h, creds));

  it('accepts either configured pair', () => {
    expect(check(postmarkAuthorization(PAIR))).toBe('accepted');
    expect(check(postmarkAuthorization(OTHER))).toBe('accepted');
    expect(check(`basic ${Buffer.from(PAIR).toString('base64')}`)).toBe('accepted');
  });

  it('missing or non-Basic Authorization is missing_credentials', () => {
    expect(check(undefined)).toBe('missing_credentials');
    expect(check('')).toBe('missing_credentials');
    expect(check('Bearer abc')).toBe('missing_credentials');
  });

  it('a wrong pair, a prefix, a longer value or junk base64 is bad_credentials', () => {
    const [user = '', pass = ''] = PAIR.split(':');
    expect(check(postmarkAuthorization(`${user}:${pass.slice(0, -1)}`))).toBe('bad_credentials');
    expect(check(postmarkAuthorization(`${PAIR}x`))).toBe('bad_credentials');
    expect(check(postmarkAuthorization(`other:${pass}`))).toBe('bad_credentials');
    expect(check('Basic !!!not-base64!!!')).toBe('bad_credentials');
    expect(check(`Basic ${'A'.repeat(5000)}`)).toBe('bad_credentials');
  });

  it('without configured credentials the route is not configured', () => {
    expect(reason(() => checkPostmarkAuthorization(postmarkAuthorization(PAIR), []))).toBe(
      'not_configured',
    );
  });
});

describe('source allow-list (ADR-0139 rule 1)', () => {
  it('matches addresses and CIDRs, IPv4 and IPv6, including IPv4-mapped IPv6', () => {
    const list = postmarkAllowList('3.134.147.250, 50.31.156.0/24 ,2001:db8::/32');
    expect(list('3.134.147.250')).toBe(true);
    expect(list('50.31.156.77')).toBe(true);
    expect(list('::ffff:50.31.156.77')).toBe(true);
    expect(list('2001:db8::1')).toBe(true);
    expect(list('50.31.157.1')).toBe(false);
    expect(list('127.0.0.1')).toBe(false);
    expect(list('not an address')).toBe(false);
  });

  it('refuses a malformed entry', () => {
    for (const bad of ['', 'x', '10.0.0.0/33', '10.0.0.1,', '2001:db8::/129', '10.0.0/8']) {
      expect(() => postmarkAllowList(bad), bad).toThrow(/^Postmark inbound allowed sources:/);
    }
  });
});

describe('payload (ADR-0139 rule 3)', () => {
  it('reads MessageID, OriginalRecipient and the RawEmail bytes', () => {
    const p = postmarkPayload(
      postmarkInbound({ originalRecipient: 'bills-x@in.example', messageId: 'abc-123' }),
    );
    expect(p.messageId).toBe('abc-123');
    expect(p.originalRecipient).toBe('bills-x@in.example');
    expect(p.raw.subarray(0, 5).toString()).toMatch(/\S/);
  });

  it('not JSON, not an object, or bad MessageID/OriginalRecipient is malformed_payload', () => {
    const bad = (b: string) => reason(() => postmarkPayload(Buffer.from(b)));
    expect(bad('not json')).toBe('malformed_payload');
    expect(bad('[]')).toBe('malformed_payload');
    expect(bad('null')).toBe('malformed_payload');
    expect(bad(JSON.stringify({ RawEmail: 'x', OriginalRecipient: 'a@b.c' }))).toBe(
      'malformed_payload',
    );
    expect(
      bad(JSON.stringify({ RawEmail: 'x', OriginalRecipient: 'a@b.c', MessageID: 'a b' })),
    ).toBe('malformed_payload');
    expect(bad(JSON.stringify({ RawEmail: 'x', OriginalRecipient: 7, MessageID: 'a' }))).toBe(
      'malformed_payload',
    );
  });

  it('without RawEmail ("Include raw email content" off) the route is misconfigured', () => {
    expect(
      reason(() => postmarkPayload(postmarkInbound({ originalRecipient: 'a@b.c', raw: null }))),
    ).toBe('misconfigured_route');
    expect(
      reason(() =>
        postmarkPayload(
          Buffer.from(JSON.stringify({ RawEmail: '', OriginalRecipient: 'a@b.c', MessageID: 'a' })),
        ),
      ),
    ).toBe('misconfigured_route');
  });

  it('the replay key is SHA-256 of the MessageID', () => {
    expect(postmarkReplayKey('abc').toString('hex')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('statuses (RQ-0242 F3)', () => {
  it('terminal refusals answer 403 so Postmark stops retrying; others keep their status', () => {
    const s = (r: ConstructorParameters<typeof InboundWebhookError>[0]) =>
      postmarkStatus(new InboundWebhookError(r));
    expect(s('unknown_recipient')).toBe(403);
    expect(s('message_refused')).toBe(403);
    expect(s('misconfigured_route')).toBe(403);
    expect(s('forbidden_source')).toBe(403);
    expect(s('bad_credentials')).toBe(401);
    expect(s('missing_credentials')).toBe(401);
    expect(s('malformed_payload')).toBe(400);
    expect(s('not_configured')).toBe(503);
  });
});
