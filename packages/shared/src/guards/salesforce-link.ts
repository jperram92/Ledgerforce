/**
 * Links built from a stored Salesforce instance URL (T-0300, security review r16 m-4, RQ-0214 Q1,
 * DL-1213). The 0017 CHECK only proves `https://host[:port]`; a poisoned instance URL (a
 * compromised or misconfigured OAuth token response) must not become an "Open in Salesforce" link
 * to another host. Salesforce's own CLI decides "Salesforce domain" by suffix (sfdx-core
 * `isSalesforceDomain`); production, sandbox and scratch orgs live under `.my.salesforce.com`,
 * legacy instances under `.salesforce.com`, Lightning under `.lightning.force.com`. Government
 * (`.mil`) and China (`.sfcrmproducts.cn`) realms are out of scope until a tenant needs them.
 */

/** Host suffixes (dot-prefixed, so `evilsalesforce.com` does not match). */
export const SALESFORCE_HOST_SUFFIXES: readonly string[] = Object.freeze([
  '.salesforce.com',
  '.force.com',
]);

/**
 * The URL, normalised by the WHATWG parser, when it is https on a Salesforce host with no port
 * and no credentials; otherwise null.
 */
export function salesforceHref(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || url === '') return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.port !== '' || u.username !== '' || u.password !== '')
    return null;
  const host = u.hostname;
  if (!SALESFORCE_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length))
    return null;
  return u.href;
}
