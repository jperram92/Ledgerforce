/**
 * The worker's Salesforce write-back handler from its environment (T-0441, DL-1609, RQ-0250
 * addendum A2 finding 6). T-0067 built the handler and left its registration for when the worker
 * has its runtime config; T-0391 added the `publicUrl` option for LF_PDF_Link__c (ADR-0143 item 4).
 *
 * - Without the KMS there is no handler: the Salesforce tokens are sealed (ADR-0007).
 * - LF_PUBLIC_URL (trailing slashes removed, as the API reads it) that is an https origin becomes
 *   the PDF link base. Unset, empty or `http:` (local installs) registers the handler without
 *   links and says why. Anything that is not an http(s) origin stops the worker at start — when
 *   the KMS is configured; without it the value is never used, so it is logged as ignored and
 *   the worker keeps running (T-0462, DL-1646, T-0441 security review I-4).
 */
import {
  fetchHttpPost,
  fetchHttpRequest,
  salesforceWriteBackHandler,
  type WriteBackHandler,
  type WriteBackHandlerDeps,
} from '@ledgerforce/connector-salesforce';
import type { Kms } from '@ledgerforce/shared/crypto';

export interface SalesforceWriteBackConfig {
  handler: WriteBackHandler | null;
  /** The https origin used for LF_PDF_Link__c, or null when no link is written. */
  publicUrl: string | null;
  /** Gaps to log at start. */
  warnings: string[];
}

const NOT_AN_ORIGIN = 'LF_PUBLIC_URL must be an http(s) origin without a path';

function originOf(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(NOT_AN_ORIGIN);
  }
  if (
    (u.protocol !== 'https:' && u.protocol !== 'http:') ||
    u.username !== '' ||
    u.password !== '' ||
    u.pathname !== '/' ||
    u.search !== '' ||
    u.hash !== '' ||
    raw.includes('?') ||
    raw.includes('#')
  ) {
    throw new Error(NOT_AN_ORIGIN);
  }
  return u;
}

function isOrigin(raw: string): boolean {
  try {
    originOf(raw);
    return true;
  } catch {
    return false;
  }
}

export function salesforceWriteBackFromEnv(
  env: Record<string, string | undefined>,
  deps: {
    kms: Kms | null;
    build?: (deps: WriteBackHandlerDeps) => WriteBackHandler;
  },
): SalesforceWriteBackConfig {
  const raw = (env['LF_PUBLIC_URL'] ?? '').trim().replace(/\/+$/, '');
  if (!deps.kms) {
    const warnings = ['LF_KMS_PROVIDER not set: nothing is written back to Salesforce'];
    if (raw !== '' && !isOrigin(raw)) {
      warnings.push(
        'LF_PUBLIC_URL is not an http(s) origin without a path: ignored, because nothing is written back',
      );
    }
    return { handler: null, publicUrl: null, warnings };
  }
  const url = raw === '' ? null : originOf(raw);
  const publicUrl = url?.protocol === 'https:' ? url.origin : null;
  const warnings =
    url === null
      ? ['LF_PUBLIC_URL not set: Salesforce invoices get no PDF link (LF_PDF_Link__c)']
      : publicUrl === null
        ? ['LF_PUBLIC_URL is not https: Salesforce invoices get no PDF link (LF_PDF_Link__c)']
        : [];
  const build = deps.build ?? salesforceWriteBackHandler;
  const handler = build({
    kms: deps.kms,
    tokenHttp: fetchHttpPost,
    http: fetchHttpRequest,
    ...(publicUrl === null ? {} : { publicUrl }),
  });
  return { handler, publicUrl, warnings };
}
