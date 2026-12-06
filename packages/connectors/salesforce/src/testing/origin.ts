/**
 * Test-only: a checked origin for a fake's My Domain URL (T-0321). It goes through
 * `trustedInstanceOrigin`, like production, and throws for an untrusted URL, so tests cannot mint
 * an unchecked `TrustedInstanceOrigin` either.
 */
import { trustedInstanceOrigin, type TrustedInstanceOrigin } from '../instance-host.ts';

export function testInstanceOrigin(url: string): TrustedInstanceOrigin {
  const origin = trustedInstanceOrigin(url);
  if (origin === null) throw new Error(`not a Salesforce My Domain origin: ${url}`);
  return origin;
}
