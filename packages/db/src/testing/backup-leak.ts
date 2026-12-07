/**
 * plaintextWindowsIn — the deterministic "no plaintext in the backup" check (T-0305, DL-1370,
 * RQ-0224). It looks for the plaintext itself, not for a short marker: every `window`-byte slice
 * of `plain` that starts at a multiple of `stride` is searched for in `file`, and the plaintext
 * offsets that are found are returned. Any leaked run of at least `stride + window - 1` plaintext
 * bytes contains one such slice, wherever it sits in the file; offset 0 is the pg_dump archive
 * signature ("PGDMP" and its binary version/format bytes). A chance match of a 32-byte slice in
 * ciphertext or base64 is about 2^-256 or 64^-32 per position, so a hit is a leak. Slices of one
 * repeated byte are skipped: they carry no data and would only test the file's padding.
 */
export function plaintextWindowsIn(
  file: Buffer,
  plain: Buffer,
  opts: { window?: number; stride?: number } = {},
): number[] {
  const window = opts.window ?? 32;
  const stride = opts.stride ?? 4096;
  const found: number[] = [];
  for (let o = 0; o + window <= plain.length; o += stride) {
    const slice = plain.subarray(o, o + window);
    if (slice.every((b) => b === slice[0])) continue;
    if (file.includes(slice)) found.push(o);
  }
  return found;
}
