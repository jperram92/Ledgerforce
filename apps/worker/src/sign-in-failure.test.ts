/**
 * SS-PLAT-296 — what a Sync issue stores when the Salesforce sign-in fails (T-0320, RQ-0221
 * Finding 2, DL-1352). The outbox worker summarises every thrown error with `describeFailure`
 * (packages/outbox); for the connector's sign-in errors that summary must keep the code where the
 * Sync issues screen reads it (`salesforce auth failed (<code>)`) and must hold no access token,
 * no assertion, no Salesforce `error_description` and no refused host (AC-2). The errors are made
 * by the real token client against a local fake endpoint, not constructed by hand.
 */
import {
  buildJwtAssertion,
  exchangeJwtAssertion,
  SalesforceAuthError,
  SalesforceConfigError,
  type HttpPost,
  type SalesforceAuthErrorCode,
} from '@ledgerforce/connector-salesforce';
import { describeFailure } from '@ledgerforce/outbox';
import { describe, expect, it } from 'vitest';

const LOGIN = 'https://login.salesforce.com';
// Sentinels: none of them may appear in what is stored.
const ASSERTION = 'sentinel-assertion-header.sentinel-assertion-claims.sentinel-signature';
const TOKEN = 'sentinel-access-token-value';
const DESCRIPTION = 'sentinel-description-text';
const REFUSED_HOST = 'sentinel-refused-host.example';
const SECRETS = [ASSERTION, TOKEN, DESCRIPTION, REFUSED_HOST];

const answer =
  (status: number, body: unknown): HttpPost =>
  () =>
    Promise.resolve({
      status,
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
    });
const refused = (error: string, description: string) =>
  answer(400, { error, error_description: `${description} ${DESCRIPTION}` });

/** One real way the token client reaches each code (RQ-0024 Finding 4; RQ-0215). */
const CAUSES: Record<SalesforceAuthErrorCode, HttpPost> = {
  not_preauthorized: refused('invalid_grant', "user hasn't approved this consumer"),
  invalid_audience: refused('invalid_grant', 'audience is invalid'),
  invalid_assertion: refused('invalid_grant', 'invalid assertion'),
  invalid_user: refused('invalid_grant', 'inactive user'),
  ip_restricted: refused('invalid_grant', 'ip restricted or invalid login hours'),
  invalid_grant: refused('invalid_grant', 'authentication failure'),
  invalid_client: refused('invalid_client_id', 'client identifier invalid'),
  unsupported_grant_type: refused('unsupported_grant_type', 'grant type not supported'),
  token_endpoint_unavailable: () => Promise.reject(new Error(`connect refused ${REFUSED_HOST}`)),
  malformed_response: answer(200, {
    token_type: 'Bearer',
    instance_url: `https://${REFUSED_HOST}`,
  }),
  untrusted_instance_url: answer(200, {
    access_token: TOKEN,
    instance_url: `https://${REFUSED_HOST}`,
    token_type: 'Bearer',
  }),
};

async function signInFailure(http: HttpPost): Promise<unknown> {
  try {
    await exchangeJwtAssertion(http, LOGIN, ASSERTION);
  } catch (e) {
    return e;
  }
  throw new Error('the sign-in was expected to fail');
}

describe('SS-PLAT-296: a stored sign-in failure names its code and holds no secret', () => {
  for (const [code, http] of Object.entries(CAUSES) as [SalesforceAuthErrorCode, HttpPost][]) {
    it(`SS-PLAT-296 ${code}`, async () => {
      const error = await signInFailure(http);
      expect(error).toBeInstanceOf(SalesforceAuthError);
      expect((error as SalesforceAuthError).code).toBe(code);
      const stored = describeFailure(error);
      expect(stored.errorName).toBe('SalesforceAuthError');
      // The Sync issues screen reads the code from here (RQ-0221 Finding 2, DL-1350).
      expect(stored.message.startsWith(`salesforce auth failed (${code}): `)).toBe(true);
      expect(stored.retryable).toBe(code === 'token_endpoint_unavailable');
      const all = JSON.stringify(stored);
      for (const s of SECRETS) expect(all).not.toContain(s);
    });
  }

  it('SS-PLAT-296 a connection-settings failure stores its fixed message and no key material', () => {
    // Built from parts so the secret scanner does not read the placeholder as a key (DL-1409).
    const pem = [
      '-----BEGIN',
      ' PRIVATE KEY-----\nsentinel-not-a-key\n-----END',
      ' PRIVATE KEY-----',
    ].join('');
    let error: unknown;
    try {
      buildJwtAssertion({
        consumerKey: 'sentinel-consumer',
        username: 'integration@harbour.example',
        audience: LOGIN,
        privateKeyPem: pem,
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SalesforceConfigError);
    const stored = describeFailure(error);
    expect(stored).toMatchObject({
      errorName: 'SalesforceConfigError',
      errorKind: null,
      errorCode: null,
      message: 'private key is not a readable PEM key',
    });
    expect(JSON.stringify(stored)).not.toContain('sentinel');
  });
});
