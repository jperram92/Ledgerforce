/**
 * SS-PLAT-294 — Salesforce sign-in and connection-setting failures in plain words (T-0320,
 * RQ-0221, DL-1350, DL-1351). A Sync issue stores the error's class name and message; the code of
 * a `SalesforceAuthError` is in the message (`salesforce auth failed (<code>): …`), pinned by
 * apps/worker/src/sign-in-failure.test.ts (SS-PLAT-296). Each code gets its own heading and a
 * next step that says who acts: your Salesforce admin, or whoever runs your LedgerForce server.
 */
import { describe, expect, it } from 'vitest';
import { explainError, SIGN_IN_CODES } from './logic.ts';

const auth = (code: string, over: Partial<Parameters<typeof explainError>[0]> = {}) =>
  explainError({
    name: 'SalesforceAuthError',
    kind: null,
    code: null,
    http_status: 400,
    retryable: code === 'token_endpoint_unavailable',
    message: `salesforce auth failed (${code}): fixed hint`,
    ...over,
  });
const config = (message: string) =>
  explainError({
    name: 'SalesforceConfigError',
    kind: null,
    code: null,
    retryable: true,
    message,
  });

const GENERIC = 'Something went wrong while sending';
const ADMIN = /[Yy]our Salesforce admin/;
const OPERATOR = /[Ww]hoever runs your LedgerForce server/;

describe('SS-PLAT-294: every sign-in failure code has its own heading and next step', () => {
  it('covers the 11 codes the Salesforce token client produces (RQ-0221 S1)', () => {
    expect([...SIGN_IN_CODES].sort()).toEqual([
      'invalid_assertion',
      'invalid_audience',
      'invalid_client',
      'invalid_grant',
      'invalid_user',
      'ip_restricted',
      'malformed_response',
      'not_preauthorized',
      'token_endpoint_unavailable',
      'unsupported_grant_type',
      'untrusted_instance_url',
    ]);
  });

  it.each([...SIGN_IN_CODES])(
    'SS-PLAT-294 %s: plain heading, next step, code kept as secondary',
    (code) => {
      const x = auth(code);
      expect(x.heading).not.toBe(GENERIC);
      expect(x.heading).not.toMatch(/_/); // the code is never the heading (P12)
      expect(x.heading.length).toBeGreaterThanOrEqual(20);
      expect(x.next).toMatch(/[Rr]etry/);
      expect(x.code).toBe(code);
    },
  );

  it('SS-PLAT-294 no two codes share a heading', () => {
    const headings = SIGN_IN_CODES.map((c) => auth(c).heading);
    expect(new Set(headings).size).toBe(SIGN_IN_CODES.length);
  });

  it('SS-PLAT-294 a code someone must fix names who: the Salesforce admin or the server operator', () => {
    for (const code of SIGN_IN_CODES) {
      if (code === 'token_endpoint_unavailable' || code === 'malformed_response') continue;
      const { next } = auth(code);
      expect(ADMIN.test(next) || OPERATOR.test(next), `${code}: ${next}`).toBe(true);
    }
  });

  it('SS-PLAT-294 untrusted_instance_url: says nothing was sent, who checks what, no Settings screen', () => {
    expect(auth('untrusted_instance_url')).toEqual({
      heading: "Salesforce named an address that is not your org's My Domain",
      next: "LedgerForce sent nothing to that address. Whoever runs your LedgerForce server checks that the Salesforce connection is for your org and saves it again; your Salesforce admin checks the org's My Domain in Setup (it ends in .my.salesforce.com). Then retry.",
      code: 'untrusted_instance_url',
    });
  });

  it('SS-PLAT-294 not_preauthorized: the Salesforce admin approves the app for the integration user', () => {
    expect(auth('not_preauthorized')).toEqual({
      heading: 'Salesforce has not approved LedgerForce for the integration user',
      next: "Your Salesforce admin: in Setup, set the LedgerForce External Client App to admin-approved users and give the integration user the app's permission set. Then retry.",
      code: 'not_preauthorized',
    });
  });

  it('SS-PLAT-294 a stored code field wins over the message; the message prefix is anchored', () => {
    expect(auth('ip_restricted', { code: 'invalid_user' }).code).toBe('invalid_user');
    const odd = auth('x', { message: 'retry of salesforce auth failed (ip_restricted): hint' });
    expect(odd.code).toBeNull();
    expect(odd.heading).toBe("Salesforce refused LedgerForce's sign-in");
    expect(odd.next).toMatch(ADMIN);
  });

  it('SS-PLAT-294 an unknown code is a generic sign-in failure, not "Something went wrong"', () => {
    const x = auth('brand_new_code');
    expect(x).toEqual({
      heading: "Salesforce refused LedgerForce's sign-in",
      next: 'Read the message below. Your Salesforce admin checks the LedgerForce External Client App and the integration user in Setup. Then retry.',
      code: null,
    });
  });

  it('SS-PLAT-294 only SalesforceAuthError is read as a sign-in failure', () => {
    const x = explainError({
      name: 'TypeError',
      kind: null,
      code: null,
      retryable: true,
      message: 'salesforce auth failed (ip_restricted): hint',
    });
    expect(x.heading).toBe(GENERIC);
  });
});

describe('SS-PLAT-294: connection-setting failures say what to correct', () => {
  it.each([
    ['connection has no JWT bearer key', 'The Salesforce connection has no signing key'],
    [
      'audience must be https://login.salesforce.com or https://test.salesforce.com, got "https://x"',
      'The Salesforce login address is not one LedgerForce accepts',
    ],
    [
      'private key is not a readable PEM key',
      "LedgerForce's Salesforce signing key cannot be used",
    ],
    ['private key must be RSA (got ec)', "LedgerForce's Salesforce signing key cannot be used"],
    [
      'RSA key must be at least 2048 bits (got 1024)',
      "LedgerForce's Salesforce signing key cannot be used",
    ],
    ['consumer key is required', 'The Salesforce connection is missing its details'],
    ['integration username is required', 'The Salesforce connection is missing its details'],
    ['consumer key is invalid', 'The Salesforce connection is missing its details'],
    [
      'integration username must look like user@domain',
      'The Salesforce connection is missing its details',
    ],
    ['private key does not match the certificate', 'The Salesforce certificate cannot be used'],
    [
      'certificate expired on 2026-01-01T00:00:00.000Z',
      'The Salesforce certificate cannot be used',
    ],
    [
      'certificate is not a readable X.509 PEM certificate',
      'The Salesforce certificate cannot be used',
    ],
    ['assertion lifetime must be 1–180 seconds', "LedgerForce's Salesforce settings are not valid"],
    ['pubsub: the endpoint must be one of …', "LedgerForce's Salesforce settings are not valid"],
  ])('SS-PLAT-294 "%s"', (message, heading) => {
    const x = config(message);
    expect(x.heading).toBe(heading);
    expect(x.next).toMatch(OPERATOR);
    expect(x.next).toMatch(/[Rr]etry/);
    expect(x.code).toBeNull();
  });

  it('SS-PLAT-294 a key or certificate change also asks the Salesforce admin for the certificate', () => {
    expect(config('private key is not a readable PEM key').next).toMatch(ADMIN);
    expect(config('certificate expired on 2026-01-01T00:00:00.000Z').next).toMatch(ADMIN);
  });

  it('SS-PLAT-294 a connection switched off mid-send', () => {
    expect(
      explainError({
        name: 'SalesforceConnectionNotFound',
        kind: null,
        code: null,
        retryable: true,
        message: 'no active Salesforce connection with that id',
      }),
    ).toEqual({
      heading: 'The Salesforce connection was switched off',
      next: 'It was turned off while this record was being sent. If Salesforce should still be connected, ask whoever runs your LedgerForce server to turn it back on, then retry; otherwise ignore this issue.',
      code: null,
    });
  });
});
