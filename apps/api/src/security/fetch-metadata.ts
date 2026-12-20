/**
 * Fetch Metadata policy for cookie-authenticated downloads (T-0442, T-0391 security review L-2,
 * ADR-0143 amendment 1, DL-1587, RQ-0250 addendum A1).
 *
 * The session cookie is `SameSite=Lax`, so a top-level cross-site navigation carries it. A page on
 * another site could otherwise open the download URL in a popup (or re-navigate a popup it already
 * holds) and tell a download (the popup stays on its own origin) from a 404 (it navigates away):
 * an existence oracle (xsleaks.dev "Download Navigation"). The policy sits between the Resource
 * Isolation Policy (allows every cross-site navigation) and the Navigation Isolation Policy (refuses
 * every cross-site navigation, which would break the Salesforce link):
 *   - no `Sec-Fetch-Site` (browsers before 2023, API clients) → allowed, as in the Resource
 *     Isolation Policy and Go's CrossOriginProtection; RBAC, RLS and SameSite still apply;
 *   - `same-origin` or `none` (address bar, bookmark, the web app itself) → allowed;
 *   - anything else (`same-site`, `cross-site`, unknown) → allowed only for a top-level document
 *     navigation that the user activated: `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`
 *     and `Sec-Fetch-User: ?1` (set by the browser only on user activation; `Sec-` headers cannot
 *     be set by page script).
 * A refusal must look exactly like not-found to the caller (the route decides that).
 */
import type { IncomingHttpHeaders } from 'node:http';

export function isSameOriginOrUserNavigation(h: IncomingHttpHeaders): boolean {
  const site = h['sec-fetch-site'];
  if (site === undefined) return true;
  if (site === 'same-origin' || site === 'none') return true;
  return (
    h['sec-fetch-mode'] === 'navigate' &&
    h['sec-fetch-dest'] === 'document' &&
    h['sec-fetch-user'] === '?1'
  );
}
