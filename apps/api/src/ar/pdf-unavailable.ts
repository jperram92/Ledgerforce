/**
 * What GET /ar/invoices/:id/pdf answers when the stored PDF may not be handed out (T-0470 security
 * review L-4, ADR-0143 amendment 3, DL-1696): a 409 body for the web app's fetch, or a small HTML
 * page for a browser navigation such as Salesforce's LF_PDF_Link__c, instead of raw JSON.
 *
 * - `preparing`: the PDF prints bank details no longer in use; a corrected PDF has been requested.
 * - `stalled`: the request has waited 10 minutes or more or has failed (no renderer configured, or
 *   rendering keeps failing): an administrator must look at Sync issues.
 * - `needs_review`: a PDF stored before LedgerForce recorded what it prints, which the records
 *   cannot prove printed no account: never reissued automatically; a person must check it.
 * The page has no script and a restrictive CSP (its one style block is allowed by hash).
 */
import { createHash } from 'node:crypto';

export type PdfUnavailableKind = 'preparing' | 'stalled' | 'needs_review';

/** A request waiting this long is reported as stalled. */
export const PDF_REISSUE_STALLED_AFTER_SECONDS = 600;

export interface PdfUnavailableBody {
  readonly error: 'pdf_outdated' | 'pdf_needs_review';
  readonly state: PdfUnavailableKind;
  readonly message: string;
}

const MESSAGES: Record<PdfUnavailableKind, { title: string; message: string }> = {
  preparing: {
    title: 'A corrected PDF is being prepared',
    message:
      'This PDF shows bank details that are no longer in use. A corrected PDF is being ' +
      'prepared; try again in a minute.',
  },
  stalled: {
    title: 'The corrected PDF could not be prepared',
    message:
      'This PDF shows bank details that are no longer in use, and a corrected PDF could not be ' +
      'prepared. Ask your administrator to check Sync issues and the PDF renderer.',
  },
  needs_review: {
    title: 'This PDF needs to be checked',
    message:
      'This PDF was stored before LedgerForce recorded the bank details it shows, so it is not ' +
      'handed out. An Owner, Finance Admin or Approver must compare it with the invoice details ' +
      'on the invoice page and issue it again; until then it is listed in Sync issues.',
  },
};

export function pdfUnavailableBody(kind: PdfUnavailableKind): PdfUnavailableBody {
  return {
    error: kind === 'needs_review' ? 'pdf_needs_review' : 'pdf_outdated',
    state: kind,
    message: MESSAGES[kind].message,
  };
}

const STYLE =
  'body{margin:0;font-family:system-ui,sans-serif;color:#1a1a1a;background:#fff;line-height:1.5}' +
  'main{max-width:36rem;margin:0 auto;padding:2rem 1rem}' +
  'h1{font-size:1.375rem;margin:0 0 .75rem}' +
  'a{color:#0b57a4}' +
  'a.retry{display:inline-block;margin-top:1rem;padding:.5rem 1rem;border:1px solid #0b57a4;' +
  'border-radius:4px;text-decoration:none}';
const STYLE_HASH = createHash('sha256').update(STYLE).digest('base64');

/** The CSP of the page: nothing but its own style block; no framing, no forms, no base. */
export const PDF_UNAVAILABLE_PAGE_CSP =
  `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; ` +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const escapeHtml = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );

/**
 * The page for a browser navigation. `retryHref` is a URL reference built from validated ids
 * (never from the request), offered except for `needs_review`, which no retry can fix.
 */
export function pdfUnavailablePage(kind: PdfUnavailableKind, retryHref: string): string {
  const { title, message } = MESSAGES[kind];
  const retry =
    kind === 'needs_review'
      ? ''
      : `<p><a class="retry" href="${escapeHtml(retryHref)}">Try again</a></p>`;
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${escapeHtml(title)} — LedgerForce</title><style>${STYLE}</style></head>` +
    `<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${retry}</main></body></html>`
  );
}
