/**
 * Same-origin return paths for the sign-in and step-up round trips (ADR-0025; T-0441, DL-1608,
 * T-0391 security review I-4, RQ-0250 addendum A2 finding 2). One leading `/`, then no second `/`
 * or `\` (a protocol-relative or backslash host), no scheme, no whitespace or control character,
 * no `#`, at most 512 characters — the database CHECK on app.auth_request.return_to (0019) and
 * Django's `url_has_allowed_host_and_scheme` cases.
 */
export const RETURN_TO = /^\/(?![/\\])[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]{0,511}$/;

/** The value when it is a same-origin return path, else null (arrays and non-strings too). */
export function sameOriginReturnPath(value: unknown): string | null {
  return typeof value === 'string' && RETURN_TO.test(value) ? value : null;
}

/** The cookie that carries a login's return path through the IdP (DL-1608). */
export const RETURN_TO_COOKIE = 'lf_return_to';
