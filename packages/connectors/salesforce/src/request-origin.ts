/**
 * The run-time guard every bearer-token sender calls before it sends (T-0321, T-0314 security
 * review LOW-1, RQ-0218, DL-1315). The `TrustedInstanceOrigin` type already refuses a raw string
 * at compile time; this catches a cast, plain JavaScript or a deserialized session.
 */
import {
  recheckedOrigin,
  refusedHostOf,
  urlOnOrigin,
  type TrustedInstanceOrigin,
} from './instance-host.ts';
import { SalesforceAuthError } from './token-client.ts';

const refuse = (value: unknown) =>
  new SalesforceAuthError('untrusted_instance_url', null, refusedHostOf(value));

/** The checked origin, or the permanent `untrusted_instance_url` (hostname only, no secret). */
export function requireTrustedOrigin(value: unknown): TrustedInstanceOrigin {
  const origin = recheckedOrigin(value);
  if (origin === null) throw refuse(value);
  return origin;
}

/** The request URL on the checked origin, or `untrusted_instance_url` if the path moves it. */
export function requireUrlOnOrigin(value: unknown, path: string): string {
  const origin = requireTrustedOrigin(value);
  const url = urlOnOrigin(origin, path);
  if (url === null) throw refuse(`${origin}${path}`);
  return url;
}
