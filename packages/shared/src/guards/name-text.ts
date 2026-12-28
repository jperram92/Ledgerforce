/**
 * The characters a company name may not hold (T-0516 security review I-1): control characters
 * (C0, DEL, C1), line and paragraph separators, and the text-direction controls (ALM, LRM, RLM,
 * the embeddings and overrides U+202A-U+202E, the isolates U+2066-U+2069) and the byte-order
 * mark. A name reaches invoices, PDFs, Salesforce and BAS text, where a direction override can
 * make it read as another name. Letters of every script, accents, punctuation and the joiners
 * some scripts need stay allowed. One check for every place a company name is entered.
 */
const REFUSED: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f], // C0 controls, tab, line feed, carriage return
  [0x007f, 0x009f], // DEL and the C1 controls (NEL included)
  [0x061c, 0x061c], // ARABIC LETTER MARK
  [0x200e, 0x200f], // LRM, RLM
  [0x2028, 0x202e], // line and paragraph separators; embeddings and overrides
  [0x2066, 0x2069], // isolates
  [0xfeff, 0xfeff], // byte-order mark / zero-width no-break space
];

/** Null when `value` may be a name; else the reason, to follow "the legal name …". */
export function nameTextProblem(value: string): string | null {
  for (const c of value) {
    const cp = c.codePointAt(0) ?? 0;
    if (REFUSED.some(([lo, hi]) => cp >= lo && cp <= hi))
      return 'may not contain control characters, line breaks or text-direction characters';
  }
  return null;
}
