/** "PGDMP" (5 bytes) plus the archive's binary version, int/offset sizes and format (6 bytes). */
export const ARCHIVE_SIGNATURE_BYTES = 11;

/**
 * plaintextWindowsIn — the deterministic "no plaintext in the backup" check (T-0305, DL-1370,
 * RQ-0224). It looks for the plaintext itself, not for a short marker: every `window`-byte slice
 * of `plain` that starts at a multiple of `stride` is searched for in `file`, and the plaintext
 * offsets that are found are returned. Any leaked run of at least `stride + window - 1` plaintext
 * bytes contains one such slice, wherever it sits in the file; offset 0 is the pg_dump archive
 * signature ("PGDMP" and its binary version/format bytes). A chance match of a 32-byte slice in
 * ciphertext or base64 is about 2^-256 or 64^-32 per position, so a hit is a leak. Slices of one
 * repeated byte are skipped: they carry no data and would only test the file's padding.
 *
 * The first `prefix` bytes of `plain` (default 11: the pg_dump "PGDMP" signature plus its binary
 * version and format bytes) are also searched for in the whole file and reported as offset 0, so a
 * 11-31 byte prefix leak that no 32-byte window covers is still found (T-0354, DL-1383). Bytes
 * 5-10 of a real archive are not base64 characters, so the needle cannot match the base64 header
 * by chance, and in ciphertext the chance is 256^-11 per position (RQ-0224 finding 6). `prefix: 0`
 * turns it off.
 */
export function plaintextWindowsIn(
  file: Buffer,
  plain: Buffer,
  opts: { window?: number; stride?: number; prefix?: number } = {},
): number[] {
  const window = opts.window ?? 32;
  const stride = opts.stride ?? 4096;
  const prefix = opts.prefix ?? ARCHIVE_SIGNATURE_BYTES;
  const found: number[] = [];
  const uniform = (b: Buffer) => b.every((x) => x === b[0]);
  const head = plain.subarray(0, prefix);
  if (prefix > 0 && head.length === prefix && !uniform(head) && file.includes(head)) found.push(0);
  for (let o = 0; o + window <= plain.length; o += stride) {
    const slice = plain.subarray(o, o + window);
    if (uniform(slice)) continue;
    if (file.includes(slice) && !found.includes(o)) found.push(o);
  }
  return found;
}
