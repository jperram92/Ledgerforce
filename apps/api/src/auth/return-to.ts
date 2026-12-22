import { createHash } from 'node:crypto';

/**
 * Same-origin return paths for the sign-in and step-up round trips (ADR-0025; T-0441, DL-1608,
 * T-0391 security review I-4, RQ-0250 addendum A2 finding 2). One leading `/`, then no second `/`
 * or `\` (a protocol-relative or backslash host), no scheme, no whitespace or control character,
 * no `#`, at most 512 characters — the database CHECK on app.auth_request.return_to (0019) and
 * Django's `url_has_allowed_host_and_scheme` cases.
 * T-0462 (DL-1644, RQ-0250 A3 finding 4, T-0441 review L-2): also no `//` anywhere and no path
 * segment (before `?`) that is `.` or `..` in any WHATWG spelling (`%2e`, `.%2e`, `%2e.`,
 * `%2e%2e`, any case), so no accepted value resolves to a `//host` pathname. The web copy
 * (apps/web/src/return-to.ts) is kept identical; return-to.test.ts fuzzes both.
 */
export const RETURN_TO =
  /^(?!.*\/\/)(?![^?]*\/(?:\.|%2e){1,2}(?:[/?]|$))\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]{0,511}$/i;

/** The value when it is a same-origin return path, else null (arrays and non-strings too). */
export function sameOriginReturnPath(value: unknown): string | null {
  return typeof value === 'string' && RETURN_TO.test(value) ? value : null;
}

/** The cookie that carries a login's return path through the IdP (DL-1608). */
export const RETURN_TO_COOKIE = 'lf_return_to';

/**
 * The return path bound to one login (T-0462, DL-1643, RQ-0250 A3 finding 1; T-0441 review L-1):
 * the cookie holds the base64url SHA-256 of that login's OIDC state (43 characters), then the
 * path. Like Django, OmniAuth and Keycloak, which keep the target inside the sign-in
 * transaction, only the login that set it can use it: a sibling subdomain cannot know a future
 * state, so a planted cookie never matches.
 */
function stateBinding(state: string): string {
  return createHash('sha256').update(state).digest('base64url');
}

export function bindReturnPath(state: string, path: string): string {
  return stateBinding(state) + path;
}

/**
 * The path of the `lf_return_to` values (already URI-decoded) bound to `state`: honoured only
 * when every bound value names the same valid same-origin path; unbound values (planted, or from
 * another login) are ignored; none or two different paths → null (the caller lands on `/`).
 */
export function boundReturnPath(values: readonly (string | null)[], state: string): string | null {
  const binding = stateBinding(state);
  const paths = new Set<string | null>();
  for (const v of values) {
    if (v !== null && v.startsWith(binding)) {
      paths.add(sameOriginReturnPath(v.slice(binding.length)));
    }
  }
  if (paths.size !== 1) return null;
  const [only = null] = paths;
  return only;
}
