/**
 * RFC 6266 / RFC 8187 Content-Disposition for downloads (T-0391, ADR-0143, DL-1577; T-0392
 * security review L-3). Unit tests: the tenant-controlled file name can never add or change a
 * header parameter, the ASCII fallback is plain, and filename* round-trips the (sanitised) name.
 */
import { describe, expect, it } from 'vitest';
import { contentDispositionAttachment } from './content-disposition.ts';

/** Split a header value into its parameters, honouring quoted strings (RFC 6266 §4.1 grammar). */
function params(header: string): { type: string; params: [string, string][] } {
  const out: [string, string][] = [];
  const m = /^([a-z]+)/.exec(header);
  let i = m?.[0].length ?? 0;
  while (i < header.length) {
    const rest = header.slice(i);
    const p = /^;\s*([A-Za-z*]+)=("(?:[^"\\]|\\.)*"|[^;\s]*)\s*/.exec(rest);
    if (!p) throw new Error(`unparsable at ${String(i)}: ${rest}`);
    out.push([p[1] ?? '', p[2] ?? '']);
    i += p[0].length;
  }
  return { type: m?.[1] ?? '', params: out };
}

const decodeExt = (v: string) => {
  const m = /^UTF-8''([A-Za-z0-9!#$&+.^_`|~%-]*)$/.exec(v);
  if (!m) throw new Error(`not an RFC 8187 ext-value: ${v}`);
  return decodeURIComponent(m[1] ?? '');
};

describe('contentDispositionAttachment [T-0391]', () => {
  it('keeps a plain ASCII name as a single quoted filename (unchanged ABA and invoice headers)', () => {
    expect(contentDispositionAttachment('PB-000001-20261106.aba')).toBe(
      'attachment; filename="PB-000001-20261106.aba"',
    );
    expect(contentDispositionAttachment('INV-000001.pdf')).toBe(
      'attachment; filename="INV-000001.pdf"',
    );
  });

  it('SS-PLAT-416 a hostile invoice prefix cannot add or alter parameters (L-3)', () => {
    const name = `/"; filename=a.exe;000001.pdf`;
    const h = contentDispositionAttachment(name);
    const p = params(h);
    expect(p.type).toBe('attachment');
    expect(p.params.map(([k]) => k)).toEqual(['filename', 'filename*']);
    expect(p.params[0]?.[1]).toBe('"___ filename_a.exe_000001.pdf"');
    expect(decodeExt(p.params[1]?.[1] ?? '')).toBe(`_"; filename=a.exe;000001.pdf`);
  });

  it('keeps path parts as underscores instead of dropping them', () => {
    expect(contentDispositionAttachment('INV/2026/0001.pdf')).toBe(
      'attachment; filename="INV_2026_0001.pdf"',
    );
    expect(contentDispositionAttachment('a\\b.pdf')).toBe('attachment; filename="a_b.pdf"');
  });

  it('encodes non-ASCII in filename* (UTF-8, percent-encoded) with an ASCII fallback', () => {
    expect(contentDispositionAttachment('Rechnung ü€.pdf')).toBe(
      `attachment; filename="Rechnung __.pdf"; filename*=UTF-8''Rechnung%20%C3%BC%E2%82%AC.pdf`,
    );
  });

  it('never emits a control character, a raw non-ASCII byte or a stray quote, for any code point', () => {
    const samples: string[] = [];
    for (let c = 0; c <= 0x2ff; c++) samples.push(`A${String.fromCodePoint(c)}B.pdf`);
    samples.push(
      '😀.pdf',
      '\uD800x.pdf',
      'x%41y.pdf',
      "it's (1).pdf",
      'a;b=c.pdf',
      '\\"\\.pdf',
      ' lead.pdf',
    );
    for (const name of samples) {
      const h = contentDispositionAttachment(name);
      expect(h, name).toMatch(/^[\x20-\x7e]+$/);
      const p = params(h);
      expect(p.type).toBe('attachment');
      const keys = p.params.map(([k]) => k);
      expect(keys[0], name).toBe('filename');
      expect(keys.length === 1 || (keys.length === 2 && keys[1] === 'filename*'), name).toBe(true);
      const fallback = p.params[0]?.[1] ?? '';
      expect(fallback, name).toMatch(/^"[A-Za-z0-9 ._()-]+"$/);
      const shown = keys.length === 2 ? decodeExt(p.params[1]?.[1] ?? '') : fallback.slice(1, -1);
      // eslint-disable-next-line no-control-regex -- DL-1577: the decoded name has no control chars or separators
      expect(shown, name).not.toMatch(/[\x00-\x1f\x7f/\\]/);
    }
  });

  it('SS-PLAT-418 bidi controls, format characters and line/paragraph separators become _ (T-0442, L-1)', () => {
    // The spoofing characters the T-0391 review named, one by one.
    const named = [
      0x202e, // RIGHT-TO-LEFT OVERRIDE
      0x202a,
      0x202b,
      0x202c,
      0x202d,
      0x2066,
      0x2067,
      0x2068,
      0x2069, // isolates
      0x200b,
      0x200c,
      0x200d,
      0x200e,
      0x200f, // zero-width and marks
      0x061c, // ARABIC LETTER MARK
      0xfeff, // BOM / zero-width no-break space
      0x00ad, // soft hyphen (Cf)
      0x2028, // LINE SEPARATOR
      0x2029, // PARAGRAPH SEPARATOR
      0xe0001, // LANGUAGE TAG (Cf, astral)
    ];
    for (const cp of named) {
      expect(
        contentDispositionAttachment(`A${String.fromCodePoint(cp)}B.pdf`),
        cp.toString(16),
      ).toBe('attachment; filename="A_B.pdf"');
    }
    // Every code point of category Cf, Zl or Zp in all of Unicode: none survives into filename*.
    const spoof = /[\p{Cf}\p{Zl}\p{Zp}]/u;
    let seen = 0;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (!spoof.test(ch)) continue;
      seen++;
      const h = contentDispositionAttachment(`inv${ch}x.pdf`);
      expect(h, cp.toString(16)).toBe('attachment; filename="inv_x.pdf"');
    }
    expect(seen).toBeGreaterThan(150);
    // A real-world spoof: U+202E renders the rest right to left, faking the visible extension.
    const p = params(contentDispositionAttachment('INV-1\u202Efdp.exe.pdf'));
    expect(p.params).toEqual([['filename', '"INV-1_fdp.exe.pdf"']]);
  });

  it('keeps ordinary non-ASCII letters, marks and spaces in filename* (only Cc, Cf, Zl, Zp are replaced)', () => {
    expect(
      decodeExt(
        params(contentDispositionAttachment('Fäktura नमस्ते 請求書.pdf')).params[1]?.[1] ?? '',
      ),
    ).toBe('Fäktura नमस्ते 請求書.pdf');
  });

  it('refuses an empty name', () => {
    expect(() => contentDispositionAttachment('')).toThrow(/file name/);
  });
});
