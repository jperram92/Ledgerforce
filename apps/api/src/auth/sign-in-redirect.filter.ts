/**
 * Signed-out top-level navigations to the invoice PDF go to sign-in (T-0441, DL-1607, RQ-0250
 * addendum A2 findings 1 and 4, ADR-0143 amendment 2).
 *
 * Salesforce's LF_PDF_Link__c is a plain link; clicked without a LedgerForce session it used to
 * show the 401 JSON. Now a 401 of "no session" or "session expired" on a top-level document
 * navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) is answered with
 * `303 See Other` to `/sign-in?return_to=<the web invoice page>`. The return path is built here
 * from the two ids once they are UUIDs — never copied from the request — so it is always
 * same-origin (review I-4). It is the web invoice page, not the PDF route: after an IdP on another
 * site the chain is cross-site and a script-submitted return has no `Sec-Fetch-User`, which the
 * Fetch Metadata policy (DL-1587) would refuse; on the page the user clicks "Download PDF", a
 * same-origin navigation (review F-4). The answer is the same for every id and comes before any
 * lookup, so it reveals nothing. Every other 401 (fetch, any Authorization header, no Fetch
 * Metadata, step-up) keeps its JSON body.
 */
import { type ArgumentsHost, Catch, UnauthorizedException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Request, Response } from 'express';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SIGNED_OUT = new Set(['unauthenticated', 'session_expired']);

function single(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

/** The web invoice page for a signed-out navigation to the PDF, or null (keep the 401). */
export function invoicePdfSignInTarget(req: Request, error: UnauthorizedException): string | null {
  const body = error.getResponse();
  const reason =
    typeof body === 'object' && body !== null ? (body as Record<string, unknown>)['error'] : null;
  if (typeof reason !== 'string' || !SIGNED_OUT.has(reason)) return null;
  // A browser's link click carries no Authorization header; an API client keeps its 401.
  if (req.method !== 'GET' || req.headers.authorization !== undefined) return null;
  if (req.headers['sec-fetch-mode'] !== 'navigate' || req.headers['sec-fetch-dest'] !== 'document')
    return null;
  const id = single(req.params['id']);
  const company = single(req.query['company_id']);
  if (!id || !company || !UUID.test(id) || !UUID.test(company)) return null;
  const page = `/sales/invoices/${id.toLowerCase()}?company_id=${company.toLowerCase()}`;
  return `/sign-in?return_to=${encodeURIComponent(page)}`;
}

@Catch(UnauthorizedException)
export class InvoicePdfSignInFilter extends BaseExceptionFilter {
  override catch(error: UnauthorizedException, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const target = invoicePdfSignInTarget(req, error);
    if (target === null) {
      super.catch(error, host);
      return;
    }
    const res = http.getResponse<Response>();
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(303, target);
  }
}
