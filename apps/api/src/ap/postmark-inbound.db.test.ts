/**
 * POST /webhooks/postmark/inbound (T-0224, ADR-0139 rules 1, 3, 7; RQ-0242 F1–F3). Postmark with
 * "Include raw email content in JSON payload" posts a supplier email for the company's inbound
 * address `bills-<token>@<inbound domain>` with HTTP Basic credentials from the webhook URL. With
 * the right credentials it becomes one inbox item; the same MessageID again adds nothing
 * (SS-PLAT-368). Missing or wrong credentials, a source outside the allow-list, a non-JSON body
 * or a missing RawEmail are refused before the message is parsed or anything stored; terminal
 * refusals answer 403 (Postmark stops retrying); routing is by OriginalRecipient only and an
 * unknown, superseded or foreign recipient answers the same 403 without tenant detail; the shared
 * rate class applies; unconfigured answers 503. Real PostgreSQL as lf_app; recorded fixtures only,
 * credentials made per run.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import {
  ensureInboxAddress,
  inboundAddress,
  newInboundToken,
  rotateInboxAddress,
} from '@ledgerforce/ap';
import { MAILGUN_BILL_EML } from '@ledgerforce/ap/testing/mailgun';
import {
  postmarkAuthorization,
  postmarkCredential,
  postmarkInbound,
} from '@ledgerforce/ap/testing/postmark';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const CREDENTIAL = postmarkCredential();
const OLD_CREDENTIAL = postmarkCredential('roll');
const DOMAIN = 'inbound.ledgerforce.test';
const TENANT_B = randomUUID();
const PATH = '/webhooks/postmark/inbound';

let f: LedgerFixture;
let api: Api;
let limited: Api;
let unconfigured: Api;
let allowListed: Api;
let companyB = '';
let addrA = '';
let addrB = '';
let supersededOther = '';

async function post(
  target: Api,
  body: Buffer,
  o: { authorization?: string | null; contentType?: string } = {},
): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const headers: Record<string, string> = { 'content-type': o.contentType ?? 'application/json' };
  const auth = o.authorization === undefined ? postmarkAuthorization(CREDENTIAL) : o.authorization;
  if (auth !== null) headers['authorization'] = auth;
  const res = await fetch(`${target.url}${PATH}`, {
    method: 'POST',
    headers,
    body: new Uint8Array(body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON answers keep json empty
  }
  return { status: res.status, json, text };
}

async function stored(tenant: string) {
  const r = await f.admin.query<{ items: string; atts: string; receipts: string }>(
    `SELECT (SELECT count(*) FROM app.bill_inbox_item WHERE tenant_id = $1)::text AS items,
            (SELECT count(*) FROM app.document_attachment WHERE tenant_id = $1)::text AS atts,
            (SELECT count(*) FROM app.inbound_delivery_receipt WHERE tenant_id = $1)::text AS receipts`,
    [tenant],
  );
  return r.rows[0];
}

const variant = (tag: string): Buffer =>
  Buffer.from(MAILGUN_BILL_EML.toString('latin1').replace('<inv-2215@', `<inv-${tag}@`), 'latin1');

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000022401');
  addrA = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.companyId })),
    DOMAIN,
  );
  supersededOther = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.otherCompanyId })),
    DOMAIN,
  );
  await f.inTenant((trx) => rotateInboxAddress(trx, { companyId: f.otherCompanyId }));
  companyB = await withTenant(f.db, TENANT_B, async (trx) => {
    await trx
      .insertInto('app.tenant')
      .values({ id: TENANT_B, name: 'Other Tenant Pty Ltd' })
      .execute();
    const c = await trx
      .insertInto('app.company')
      .values({ name: 'Other Tenant Pty Ltd', base_currency: 'AUD' })
      .returning('id')
      .executeTakeFirstOrThrow();
    return c.id;
  });
  addrB = inboundAddress(
    await withTenant(f.db, TENANT_B, (trx) => ensureInboxAddress(trx, { companyId: companyB })),
    DOMAIN,
  );
  // A credential roll: the old and the new pair are both configured.
  const postmarkInbound = { credentials: [OLD_CREDENTIAL, CREDENTIAL], inboundDomain: DOMAIN };
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), postmarkInbound });
  limited = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    postmarkInbound,
    security: {
      rateLimits: { windowMs: 60_000, auth: 100, mutating: 100, webhook: 100, inboundEmail: 2 },
    },
  });
  unconfigured = await createApi({ databaseUrl: f.tdb.url('lf_app') });
  // The test client posts from 127.0.0.1, outside this list.
  allowListed = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    postmarkInbound: { ...postmarkInbound, allowedSources: '50.31.156.0/24' },
  });
}, 180_000);

afterAll(async () => {
  for (const a of [api, limited, unconfigured, allowListed] as (Api | undefined)[]) {
    await a?.close();
  }
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-368 a Postmark inbound POST with the right Basic credentials delivers one inbox item; the same MessageID adds nothing', () => {
  const messageId = randomUUID();

  it('SS-PLAT-368 the recorded supplier email lands in the company of OriginalRecipient with its PDF; the receipt is recorded', async () => {
    const res = await post(api, postmarkInbound({ originalRecipient: addrA, messageId }));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ received: true, outcome: 'created' });
    const rows = await f.inTenant((trx) =>
      trx.selectFrom('app.bill_inbox_item').select(['id', 'company_id', 'message_id']).execute(),
    );
    expect(rows).toEqual([
      {
        id: expect.any(String) as string,
        company_id: f.companyId,
        message_id: '<inv-2215@paperco.example>',
      },
    ]);
    const receipts = await f.inTenant((trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select(['provider', 'inbox_item_id', 'replay_sha256'])
        .execute(),
    );
    expect(receipts.map((r) => [r.provider, r.inbox_item_id])).toEqual([['postmark', rows[0]?.id]]);
    expect(await stored(f.tenantId)).toEqual({ items: '1', atts: '1', receipts: '1' });
  });

  it('SS-PLAT-368 a Postmark retry (same MessageID) answers duplicate and stores nothing', async () => {
    const res = await post(api, postmarkInbound({ originalRecipient: addrA, messageId }));
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'duplicate' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '1', atts: '1', receipts: '1' });
  });

  it('SS-PLAT-368 the old credential of a roll still delivers; header To is ignored for routing', async () => {
    const res = await post(
      api,
      postmarkInbound({ originalRecipient: addrA, raw: variant('pm-roll'), to: addrB }),
      { authorization: postmarkAuthorization(OLD_CREDENTIAL) },
    );
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'created' }]);
    expect(await stored(f.tenantId)).toEqual({ items: '2', atts: '2', receipts: '2' });
    expect(await stored(TENANT_B)).toEqual({ items: '0', atts: '0', receipts: '0' });
  });

  it('SS-PLAT-368 another tenant routes by its own address only', async () => {
    const res = await post(
      api,
      postmarkInbound({ originalRecipient: addrB, raw: variant('pm-b') }),
    );
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'created' }]);
    expect(await stored(TENANT_B)).toEqual({ items: '1', atts: '1', receipts: '1' });
  });
});

describe('SS-PLAT-368 refusals come before parsing or storage; terminal ones answer 403 without tenant detail', () => {
  let before: Awaited<ReturnType<typeof stored>>[] = [];
  const unchanged = async () =>
    expect([await stored(f.tenantId), await stored(TENANT_B)]).toEqual(before);

  beforeAll(async () => {
    before = [await stored(f.tenantId), await stored(TENANT_B)];
  });

  it('SS-PLAT-368 missing or wrong credentials: 401 before the JSON is read (a non-JSON body is not even parsed)', async () => {
    const body = postmarkInbound({ originalRecipient: addrA, raw: variant('pm-auth') });
    const [user = '', pass = ''] = CREDENTIAL.split(':');
    const cases: [string | null, string][] = [
      [null, 'missing_credentials'],
      ['Bearer x', 'missing_credentials'],
      [postmarkAuthorization(`${user}:${pass.slice(1)}`), 'bad_credentials'],
      [postmarkAuthorization(`other:${pass}`), 'bad_credentials'],
    ];
    for (const [authorization, error] of cases) {
      const res = await post(api, body, { authorization });
      expect([res.status, res.json], String(authorization)).toEqual([401, { error }]);
      expect(res.text).not.toContain(pass);
    }
    const junk = await post(api, Buffer.from('{not json'), { authorization: null });
    expect([junk.status, junk.json]).toEqual([401, { error: 'missing_credentials' }]);
    await unchanged();
  });

  it('SS-PLAT-368 a source outside the allow-list: 403 forbidden_source, even with the right credentials', async () => {
    const res = await post(
      allowListed,
      postmarkInbound({ originalRecipient: addrA, raw: variant('pm-ip') }),
    );
    expect([res.status, res.json]).toEqual([403, { error: 'forbidden_source' }]);
    await unchanged();
  });

  it('SS-PLAT-368 a non-JSON media type is 415; malformed JSON 400; no RawEmail 403 misconfigured_route', async () => {
    const body = postmarkInbound({ originalRecipient: addrA, raw: variant('pm-shape') });
    expect((await post(api, body, { contentType: 'multipart/form-data; boundary=x' })).status).toBe(
      415,
    );
    const bad = await post(api, Buffer.from('{not json'));
    expect([bad.status, bad.json]).toEqual([400, { error: 'malformed_payload' }]);
    const noRaw = await post(api, postmarkInbound({ originalRecipient: addrA, raw: null }));
    expect([noRaw.status, noRaw.json]).toEqual([403, { error: 'misconfigured_route' }]);
    await unchanged();
  });

  it('SS-PLAT-368 unknown, superseded, foreign-domain or malformed recipients answer the same 403 unknown_recipient', async () => {
    const answers = new Set<string>();
    for (const recipient of [
      inboundAddress(newInboundToken(), DOMAIN),
      supersededOther,
      addrA.replace(DOMAIN, 'elsewhere.example'),
      'accounts@ledgerforce.test',
      '',
    ]) {
      const res = await post(
        api,
        postmarkInbound({ originalRecipient: recipient, raw: variant('pm-unknown') }),
      );
      expect(res.status, recipient).toBe(403);
      answers.add(res.text);
    }
    expect([...answers]).toEqual([JSON.stringify({ error: 'unknown_recipient' })]);
    await unchanged();
  });
});

describe('SS-PLAT-368 configuration and shared bounds', () => {
  it('SS-PLAT-368 unconfigured: 503 and nothing read', async () => {
    const res = await post(unconfigured, postmarkInbound({ originalRecipient: addrA }));
    expect([res.status, res.json]).toEqual([503, { error: 'inbound_webhook_not_configured' }]);
  });

  it('SS-PLAT-368 the inbound_email rate class applies (429 after the class limit)', async () => {
    const body = postmarkInbound({ originalRecipient: addrA, raw: variant('pm-rate') });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++)
      statuses.push((await post(limited, body, { authorization: null })).status);
    expect(statuses).toEqual([401, 401, 429]);
  });
});

// T-0416 M-2 (security review 1 of T-0224): Postmark's credential is a header, so the reader
// refuses a stranger from the headers and the source address before it reserves a slot or reads
// a body byte (ADR-0139 rule 3 as amended).
describe('SS-PLAT-382 an unauthenticated Postmark upload is refused from its headers, before any body byte [T-0416]', () => {
  /** Sends only the request headers (declaring `length` body bytes) and never a body byte. */
  function headersOnly(
    target: Api,
    o: { authorization?: string; length: number },
  ): Promise<{ res: IncomingMessage; ms: number; close: () => void }> {
    const url = new URL(`${target.url}${PATH}`);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'content-length': String(o.length),
    };
    if (o.authorization) headers['authorization'] = o.authorization;
    const started = Date.now();
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: url.hostname, port: url.port, path: url.pathname, method: 'POST', headers },
        (res) => {
          resolve({ res, ms: Date.now() - started, close: () => req.destroy() });
        },
      );
      req.on('error', reject);
      req.flushHeaders();
    });
  }
  const bodyOf = (res: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let t = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => (t += c));
      res.on('end', () => resolve(t));
      res.on('close', () => resolve(t));
    });

  it('SS-PLAT-382 no or wrong credentials with a 20 MiB Content-Length and no body: 401 at once with Connection: close (no first-byte wait) [T-0416]', async () => {
    const [user = '', pass = ''] = CREDENTIAL.split(':');
    for (const authorization of [undefined, postmarkAuthorization(`${user}:${pass.slice(1)}`)]) {
      const r = await headersOnly(api, {
        length: 20 * 1024 * 1024,
        ...(authorization ? { authorization } : {}),
      });
      const text = await bodyOf(r.res);
      r.close();
      expect(r.res.statusCode, String(authorization)).toBe(401);
      expect(r.res.headers.connection).toBe('close');
      expect(JSON.parse(text)).toEqual({
        error: authorization ? 'bad_credentials' : 'missing_credentials',
      });
      // The reader would otherwise wait for the body (first-byte timeout 3 s).
      expect(r.ms).toBeLessThan(2_000);
    }
  });

  it('SS-PLAT-382 a source outside the allow-list is refused 403 from its headers too [T-0416]', async () => {
    const r = await headersOnly(allowListed, {
      length: 20 * 1024 * 1024,
      authorization: postmarkAuthorization(CREDENTIAL),
    });
    const text = await bodyOf(r.res);
    r.close();
    expect(r.res.statusCode).toBe(403);
    expect(JSON.parse(text)).toEqual({ error: 'forbidden_source' });
    expect(r.ms).toBeLessThan(2_000);
  });

  it('SS-PLAT-382 a stalled unauthenticated upload holds no per-client slot: an authenticated delivery from the same address lands meanwhile [T-0416]', async () => {
    const stalled = await headersOnly(api, { length: 20 * 1024 * 1024 });
    expect(stalled.res.statusCode).toBe(401);
    const res = await post(
      api,
      postmarkInbound({ originalRecipient: addrA, raw: variant('pm-preauth') }),
    );
    stalled.close();
    expect([res.status, res.json]).toEqual([200, { received: true, outcome: 'created' }]);
  });
});
