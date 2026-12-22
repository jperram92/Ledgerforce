/**
 * Same-origin return paths for sign-in (T-0441, DL-1608, T-0391 security review I-4): the same rule
 * as the API's `RETURN_TO` (apps/api/src/auth/return-to.ts), which checks the value again at the
 * login route and at the callback. One leading `/`, no second `/` or `\`, no scheme, no whitespace
 * or control character, no `#`, at most 512 characters; since T-0462 (DL-1644) also no `//`
 * anywhere and no `.`/`..` path segment in any WHATWG spelling (`%2e` …).
 */
const RETURN_TO =
  /^(?!.*\/\/)(?![^?]*\/(?:\.|%2e){1,2}(?:[/?]|$))\/[A-Za-z0-9\-._~!$&'()*+,;=:@%/?]{0,511}$/i;

export function sameOriginReturnPath(value: unknown): string | null {
  return typeof value === 'string' && RETURN_TO.test(value) ? value : null;
}
