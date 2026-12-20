/**
 * SS-PLAT-417 — the write-back carries the invoice PDF link (T-0391, ADR-0143, DL-1579, RQ-0250).
 * LF_Invoice__c.LF_PDF_Link__c is a non-secret deep link to the authenticated API route
 * (`https://<public origin>/ar/invoices/<id>/pdf?company_id=<company>`), derived by the handler
 * from its `publicUrl` option and the event's company; outbox payloads stay origin-free. Sent to
 * the local fake sObject Collections server, which checks fields against the SFDX package.
 *
 * SS-PLAT-420 (T-0442, T-0391 security review I-3, DL-1588) — an explicit `pdfUrl` in a payload is
 * accepted only on the configured LedgerForce public origin: another origin, a look-alike host, a
 * non-default port, or any explicit link when no public origin is configured is refused, so a
 * producer that ever copies user input into it cannot plant a phishing link in Salesforce.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  startFakeSalesforceRest,
  type FakeSalesforceRest,
} from '../testing/fake-salesforce-rest.ts';
import { testInstanceOrigin } from '../testing/origin.ts';
import type { RestSession } from './collections.ts';
import {
  invoicePdfLink,
  mapToRecords,
  parseWriteBackPayload,
  writeBackRecords,
} from './mapping.ts';
import { salesforceWriteBackHandler, writeBack, type WriteBackHandlerDeps } from './writeback.ts';

const INSTANCE = testInstanceOrigin('https://harbour-dev-ed.develop.my.salesforce.com');
const TOKEN = '00DTEST000000000!pdflink';
const PUBLIC = 'https://ledgerforce.harbour.example';
const COMPANY = '01900000-0000-7000-8000-000000039111';
const POSTED = '01900000-0000-7000-8000-000000039112';
const DRAFT = '01900000-0000-7000-8000-000000039113';
const ACCOUNT = '001TEST00000391AAA';
let fake: FakeSalesforceRest;
const session = (): RestSession => ({ http: fake.http, instanceUrl: INSTANCE, accessToken: TOKEN });

const invoice = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  number: `INV-${id.slice(-4)}`,
  status,
  issueDate: '2026-12-01',
  dueDate: '2026-12-31',
  total: '1375.0000',
  accountSfId: ACCOUNT,
  ...extra,
});
const event = (invoices: Record<string, unknown>[], companyId: string | null = COMPANY) => ({
  id: '01900000-0000-7000-8000-000000039119',
  companyId,
  topic: 'invoice.posted',
  payload: { writeBack: { version: 1, invoices } },
});

beforeAll(async () => {
  fake = await startFakeSalesforceRest({ instanceUrl: INSTANCE, acceptToken: (t) => t === TOKEN });
});
afterEach(() => {
  fake.requests.length = 0;
  fake.store.clear();
});
afterAll(async () => {
  await fake.close();
});

describe('SS-PLAT-417 write-back PDF link [T-0391]', () => {
  it('builds the deep link from the public origin, company and invoice', () => {
    expect(invoicePdfLink(PUBLIC, COMPANY, POSTED)).toBe(
      `${PUBLIC}/ar/invoices/${POSTED}/pdf?company_id=${COMPANY}`,
    );
    // A trailing slash on the configured origin does not double the slash.
    expect(invoicePdfLink(`${PUBLIC}/`, COMPANY, POSTED)).toBe(
      `${PUBLIC}/ar/invoices/${POSTED}/pdf?company_id=${COMPANY}`,
    );
  });

  it('SS-PLAT-417 a posted invoice is written with LF_PDF_Link__c; a draft gets none', async () => {
    const records = writeBackRecords(event([invoice(POSTED, 'posted'), invoice(DRAFT, 'draft')]), {
      publicUrl: PUBLIC,
    });
    await writeBack(session(), records);
    const sent = (
      JSON.parse(fake.requests[0]?.rawBody ?? '{}') as {
        records: Record<string, unknown>[];
      }
    ).records;
    expect(sent.map((r) => [r['LF_Id__c'], r['LF_Status__c'], r['LF_PDF_Link__c']])).toEqual([
      [POSTED, 'Posted', `${PUBLIC}/ar/invoices/${POSTED}/pdf?company_id=${COMPANY}`],
      [DRAFT, 'Draft', undefined],
    ]);
    // The link holds no secret: only the origin, the route and two LedgerForce ids.
    const link = String(sent[0]?.['LF_PDF_Link__c']);
    expect(new URL(link).searchParams.size).toBe(1);
    expect(fake.store.get('LF_Invoice__c')?.size).toBe(2);
  });

  it('adds nothing without a public URL or without the event company, and keeps an explicit link', () => {
    const fields = (rs: ReturnType<typeof writeBackRecords>) => rs.map((r) => r.fields);
    expect(fields(writeBackRecords(event([invoice(POSTED, 'paid')]), {}))[0]).not.toHaveProperty(
      'LF_PDF_Link__c',
    );
    expect(
      fields(writeBackRecords(event([invoice(POSTED, 'paid')], null), { publicUrl: PUBLIC }))[0],
    ).not.toHaveProperty('LF_PDF_Link__c');
    const explicit = `${PUBLIC}/elsewhere`;
    expect(
      fields(
        writeBackRecords(event([invoice(POSTED, 'paid', { pdfUrl: explicit })]), {
          publicUrl: PUBLIC,
        }),
      )[0]?.['LF_PDF_Link__c'],
    ).toBe(explicit);
    // A row without a status (a partial snapshot) is not given a link either.
    const { status: _s, ...noStatus } = invoice(POSTED, 'paid');
    expect(
      fields(writeBackRecords(event([noStatus]), { publicUrl: PUBLIC }))[0],
    ).not.toHaveProperty('LF_PDF_Link__c');
  });

  it('the handler refuses a public URL that is not an https origin', () => {
    const deps = { kms: {}, tokenHttp: {}, http: {} } as unknown as WriteBackHandlerDeps;
    for (const bad of ['http://ledgerforce.example', 'https://x.example/app', 'ledgerforce', '']) {
      expect(() => salesforceWriteBackHandler({ ...deps, publicUrl: bad }), bad).toThrow(
        /publicUrl/,
      );
    }
    expect(() => salesforceWriteBackHandler({ ...deps, publicUrl: PUBLIC })).not.toThrow();
    expect(() => salesforceWriteBackHandler(deps)).not.toThrow();
  });
});

describe('SS-PLAT-420 an explicit pdfUrl only on the LedgerForce origin [T-0442]', () => {
  const withLink = (pdfUrl: string | null) => event([invoice(POSTED, 'paid', { pdfUrl })]);
  const linkOf = (rs: ReturnType<typeof writeBackRecords>) => rs[0]?.fields['LF_PDF_Link__c'];

  it('keeps an explicit link on the configured origin (with or without a trailing slash)', () => {
    const own = `${PUBLIC}/ar/invoices/${POSTED}/pdf?company_id=${COMPANY}`;
    expect(linkOf(writeBackRecords(withLink(own), { publicUrl: PUBLIC }))).toBe(own);
    expect(linkOf(writeBackRecords(withLink(own), { publicUrl: `${PUBLIC}/` }))).toBe(own);
    // null clears the field in Salesforce and points nowhere: allowed.
    expect(linkOf(writeBackRecords(withLink(null), { publicUrl: PUBLIC }))).toBeNull();
  });

  it('SS-PLAT-420 refuses an explicit link on any other origin', () => {
    for (const foreign of [
      'https://evil.example/ar/invoices/x/pdf',
      'https://ledgerforce.harbour.example.evil.example/pdf',
      'https://ledgerforce.harbour.example:8443/pdf',
      'https://evil.example/@ledgerforce.harbour.example',
      'https://xn--ledgerforce-harbour-example.example/pdf',
    ]) {
      expect(() => writeBackRecords(withLink(foreign), { publicUrl: PUBLIC }), foreign).toThrow(
        /pdfUrl must be on the LedgerForce public origin/,
      );
    }
  });

  it('SS-PLAT-420 refuses any explicit link when no public origin is configured', () => {
    expect(() => writeBackRecords(withLink(`${PUBLIC}/x`), {})).toThrow(/pdfUrl/);
    // The bare mapper (also used by the nightly re-push, which has no public origin) refuses it
    // too, so a stale event cannot carry a foreign link past the handler's check.
    expect(() => mapToRecords(parseWriteBackPayload(withLink(`${PUBLIC}/x`).payload))).toThrow(
      /pdfUrl/,
    );
  });
});
