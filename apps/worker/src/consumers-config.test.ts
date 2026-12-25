/**
 * T-0486 security review I1 (DL-1732): the bills inbox settings are read at worker start whether
 * or not the KMS is configured, so an invalid LF_MAILBOX_ALLOW_PRIVATE_HOSTS or
 * LF_MAILBOX_OAUTH_* setting stops every worker before any consumer starts, as before T-0486;
 * only a worker with the KMS polls (SS-PLAT-519, unit part).
 */
import { randomBytes } from 'node:crypto';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { describe, expect, it } from 'vitest';
import { inboxDepsFromEnv } from './consumers.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);

describe('SS-PLAT-519 the bills inbox settings are checked at start on every worker [T-0486 review I1]', () => {
  it('an invalid private-host or OAuth setting throws without the KMS too', () => {
    expect(() => inboxDepsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'yes' }, null)).toThrow(
      'LF_MAILBOX_ALLOW_PRIVATE_HOSTS must be true or false',
    );
    expect(() => inboxDepsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'yes' }, kms)).toThrow(
      'LF_MAILBOX_ALLOW_PRIVATE_HOSTS must be true or false',
    );
    // An OAuth client named without its secret.
    expect(() =>
      inboxDepsFromEnv({ LF_MAILBOX_OAUTH_GOOGLE_CLIENT_ID: 'lf-test-client' }, null),
    ).toThrow('LF_MAILBOX_OAUTH_GOOGLE_CLIENT_SECRET');
  });

  it('valid settings: no polling without the KMS; with it, the KMS and the settings', () => {
    expect(inboxDepsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'true' }, null)).toBeNull();
    expect(inboxDepsFromEnv({ LF_MAILBOX_ALLOW_PRIVATE_HOSTS: 'true' }, kms)).toMatchObject({
      kms,
      allowPrivateHosts: true,
    });
    expect(inboxDepsFromEnv({}, kms)).toMatchObject({ kms, allowPrivateHosts: false });
  });
});
