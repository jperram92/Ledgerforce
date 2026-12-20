/**
 * `Content-Disposition: attachment` for downloads (T-0391, ADR-0143, DL-1577, RQ-0250; T-0392
 * security review L-3). RFC 6266 with RFC 8187 (RFC 5987) extended values:
 *   - control characters (Cc), format characters (Cf: bidi overrides and isolates, zero-width
 *     characters, soft hyphen, BOM, tags), line and paragraph separators (Zl, Zp), `/` and `\`
 *     become `_` (no path parts, no display spoofing, nothing dropped; T-0442, T-0391 review L-1);
 *   - `filename="…"` is an ASCII fallback in which every character outside `[A-Za-z0-9 ._()-]` is
 *     `_`, so it can never hold `"`, `\`, `;`, `%` or a non-ASCII byte;
 *   - `filename*=UTF-8''…` carries the name percent-encoded (RFC 8187 attr-char kept) whenever the
 *     fallback differs from it.
 * A tenant-controlled name (an invoice number) therefore never adds or changes a parameter.
 * Express's `res.attachment` is not used: it drops everything before a `/` (RQ-0250 S8).
 */

const FALLBACK_SAFE = /[A-Za-z0-9 ._()-]/;
/** RFC 8187 attr-char: ALPHA / DIGIT / "!" / "#" / "$" / "&" / "+" / "-" / "." / "^" / "_" / "`" / "|" / "~" */
const ATTR_CHAR = /^[A-Za-z0-9!#$&+\-.^_`|~]$/;
/** Cc (C0, DEL, C1), Cf, Zl, Zp, `/` and `\` (DL-1577, DL-1586). */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}/\\]/gu;

function extValue(name: string): string {
  let out = '';
  for (const byte of new TextEncoder().encode(name)) {
    const ch = String.fromCharCode(byte);
    out +=
      byte < 0x80 && ATTR_CHAR.test(ch)
        ? ch
        : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return `UTF-8''${out}`;
}

export function contentDispositionAttachment(fileName: string): string {
  if (fileName.length === 0) throw new TypeError('a download needs a file name');
  // A lone surrogate becomes `_` in the fallback and U+FFFD in filename* (TextEncoder).
  const name = fileName.replace(UNSAFE, '_');
  let fallback = '';
  for (const ch of name) fallback += FALLBACK_SAFE.test(ch) ? ch : '_';
  return fallback === name
    ? `attachment; filename="${fallback}"`
    : `attachment; filename="${fallback}"; filename*=${extValue(name)}`;
}
