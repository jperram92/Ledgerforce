/**
 * Where the connector may send its bearer token (T-0314, security review INFO-B of T-0300,
 * RQ-0215, DL-1280). The token response's `instance_url`, and the copy stored on the connection,
 * decide the host every REST and query request goes to. The connector signs in only at
 * login.salesforce.com / test.salesforce.com (jwt.ts), whose orgs answer with their My Domain:
 * `<name>.my.salesforce.com`, `<name>--<sbx>.sandbox.my.salesforce.com`,
 * `<name>.develop.my.salesforce.com`, `<name>.scratch.my.salesforce.com`.
 *
 * The check builds on the link guard `salesforceHref` (https, Salesforce suffix, no port, no
 * credentials, no IP) and narrows it to `.my.salesforce.com`: `.force.com` hosts serve the
 * Lightning UI, customer Sites, Experience Cloud and content, and legacy pod hosts predate enhanced
 * domains. Government (`.mil`) and China (`.sfcrmproducts.cn`) realms sign in elsewhere.
 */
import { salesforceHref } from '@ledgerforce/shared/guards';

/** API host suffix (dot-prefixed, so `my.salesforce.com` itself does not match). */
export const SALESFORCE_API_HOST_SUFFIX = '.my.salesforce.com';

/**
 * The origin (`https://<host>`, host lower-cased) when `url` is a bare https My Domain URL with
 * no path beyond `/`, no query and no fragment; otherwise null.
 */
export function trustedInstanceOrigin(url: string | null | undefined): string | null {
  const href = salesforceHref(url);
  if (href === null) return null;
  const u = new URL(href);
  if (u.pathname !== '/' || u.search !== '' || u.hash !== '') return null;
  if (url?.includes('?') || url?.includes('#')) return null; // an empty `?` or `#` is still extra
  const host = u.hostname;
  if (
    !host.endsWith(SALESFORCE_API_HOST_SUFFIX) ||
    host.length <= SALESFORCE_API_HOST_SUFFIX.length
  )
    return null;
  return u.origin;
}

/** The refused host, for the administrator: a hostname only (never a path, query or token). */
export function refusedHostOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const host = new URL(url).hostname;
    return /^[a-z0-9.-]{1,253}$/.test(host) ? host : null;
  } catch {
    return null;
  }
}
