/**
 * POST /webhooks/sendgrid/inbound (T-0223, ADR-0126, RQ-0208): SendGrid Inbound Parse with
 * "Post the raw, full MIME message" and a signed security policy delivers a supplier email to the
 * company's inbound address `bills-<token>@<inbound domain>`. A signed delivery becomes one inbox
 * item; a redelivery adds nothing (SS-PLAT-238). Unsigned, wrongly signed, tampered, stale,
 * misshaped, non-multipart or oversize requests are refused before the message is parsed or
 * anything stored; a replay parses and stores nothing (SS-PLAT-239). Every envelope recipient at
 * the inbound domain routes; none resolvable answers 406 without tenant detail (SS-PLAT-240). The
 * Mailgun route's upload bounds and rate class apply; the receipt table is tenant-isolated and
 * write-once (SS-PLAT-241); a receipt links its inbox item once, enforced by the database
 * (SS-PLAT-261, T-0300 m-1, migration 0097); a receipt is inserted unlinked and stamped by the
 * database clock (SS-PLAT-269, T-0315 INFO-C, migration 0100). Real PostgreSQL as lf_app; recorded fixtures only, a P-256 key pair
 * generated per run.
 */
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import {
  ensureInboxAddress,
  inboundAddress,
  ingestBillEmail,
  INBOUND_BODY_LIMIT,
  newInboundToken,
  rotateInboxAddress,
} from '@ledgerforce/ap';
import { MAILGUN_BILL_EML } from '@ledgerforce/ap/testing/mailgun';
import {
  sendgridKeyPair,
  sendgridParse,
  sendgridSign,
  SENDGRID_SIGNATURE_HEADER,
  SENDGRID_TIMESTAMP_HEADER,
} from '@ledgerforce/ap/testing/sendgrid';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApi, type Api } from '../app.ts';

const PAIR = sendgridKeyPair();
const OTHER_PAIR = sendgridKeyPair();
const DOMAIN = 'inbound.ledgerforce.test';
const TENANT_B = randomUUID();
const PATH = '/webhooks/sendgrid/inbound';

let f: LedgerFixture;
let api: Api;
let limited: Api;
let unconfigured: Api;
let tight: Api;
let busy: Api;
let companyB = '';
let addrA = '';
let addrOther = '';
let addrB = '';
let supersededOther = '';

type Req = { body: Buffer; contentType: string; headers?: Record<string, string> };

async function post(
  target: Api,
  req: Req,
): Promise<{ status: number; text: string; json: Record<string, unknown> }> {
  const res = await fetch(`${target.url}${PATH}`, {
    method: 'POST',
    headers: { 'content-type': req.contentType, ...(req.headers ?? {}) },
    body: new Uint8Array(req.body),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // non-JSON answers keep json empty
  }
  return { status: res.status, text, json };
}

/**
 * A POST over node:http that can hold its body open after `partial` bytes until `release()`;
 * `sent` resolves once the bytes sent so far have been written to the socket.
 */
function rawPost(
  target: Api,
  req: Req & { contentLength?: number },
  hold?: { partial: number },
): {
  done: Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>;
  release: () => void;
  sent: Promise<void>;
} {
  const url = new URL(`${target.url}${PATH}`);
  let release = () => {};
  let markSent = () => {};
  const sent = new Promise<void>((resolve) => {
    markSent = resolve;
  });
  const done = new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>(
    (resolve, reject) => {
      const r = httpRequest(
        {
          host: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            'content-type': req.contentType,
            'content-length': String(req.contentLength ?? req.body.length),
            ...(req.headers ?? {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              text: Buffer.concat(chunks).toString('utf8'),
            }),
          );
          res.on('error', reject);
        },
      );
      r.on('error', () => {});
      if (hold) {
        r.write(req.body.subarray(0, hold.partial), () => markSent());
        release = () => r.end(req.body.subarray(hold.partial));
      } else {
        r.end(req.body, () => markSent());
      }
    },
  );
  return { done, release: () => release(), sent };
}

/** Stored rows per tenant, read as superuser (verification only). */
async function stored(tenant: string) {
  const r = await f.admin.query<{ items: string; atts: string; receipts: string }>(
    `SELECT (SELECT count(*) FROM app.bill_inbox_item WHERE tenant_id = $1)::text AS items,
            (SELECT count(*) FROM app.document_attachment WHERE tenant_id = $1)::text AS atts,
            (SELECT count(*) FROM app.inbound_delivery_receipt WHERE tenant_id = $1)::text AS receipts`,
    [tenant],
  );
  return r.rows[0];
}

/** The recorded bill with another Message-ID, so a test gets a fresh item. */
const variant = (tag: string): Buffer =>
  Buffer.from(MAILGUN_BILL_EML.toString('latin1').replace('<inv-2215@', `<inv-${tag}@`), 'latin1');

const parse = (to: readonly string[], o: Partial<Parameters<typeof sendgridParse>[0]> = {}) =>
  sendgridParse({ privateKey: PAIR.privateKey, to, ...o });

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000022301');
  addrA = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.companyId })),
    DOMAIN,
  );
  supersededOther = inboundAddress(
    await f.inTenant((trx) => ensureInboxAddress(trx, { companyId: f.otherCompanyId })),
    DOMAIN,
  );
  addrOther = inboundAddress(
    await f.inTenant((trx) => rotateInboxAddress(trx, { companyId: f.otherCompanyId })),
    DOMAIN,
  );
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
  // A key roll: the old and the current policy key are both configured.
  const sendgridInbound = {
    publicKeys: [OTHER_PAIR.publicKey, PAIR.publicKey],
    inboundDomain: DOMAIN,
  };
  api = await createApi({ databaseUrl: f.tdb.url('lf_app'), sendgridInbound });
  limited = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sendgridInbound,
    security: {
      rateLimits: { windowMs: 60_000, auth: 100, mutating: 100, webhook: 100, inboundEmail: 2 },
    },
  });
  unconfigured = await createApi({ databaseUrl: f.tdb.url('lf_app') });
  tight = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sendgridInbound: {
      ...sendgridInbound,
      limits: { maxInFlight: 1, maxBufferedBytes: 4 * 1024 * 1024, timeoutMs: 1500 },
    },
  });
  // One upload at a time with the default 60 s to send a body: the in-flight test holds an upload
  // open while a second one is refused, which under load must not run into tight's 1.5 s (T-0423).
  busy = await createApi({
    databaseUrl: f.tdb.url('lf_app'),
    sendgridInbound: { ...sendgridInbound, limits: { maxInFlight: 1 } },
  });
}, 180_000);

afterAll(async () => {
  await (api as Api | undefined)?.close();
  await (limited as Api | undefined)?.close();
  await (unconfigured as Api | undefined)?.close();
  await (tight as Api | undefined)?.close();
  await (busy as Api | undefined)?.close();
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-238 a signed SendGrid Inbound Parse POST delivers one inbox item; a redelivery adds nothing', () => {
  let first: ReturnType<typeof parse>;

  it('SS-PLAT-238 the recorded supplier email lands in the addressed company with its PDF; the receipt is recorded', async () => {
    first = parse([addrA]);
    const res = await post(api, first);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ received: true, outcome: 'created' });
    const rows = await f.inTenant((trx) =>
      trx
        .selectFrom('app.bill_inbox_item')
        .select(['id', 'company_id', 'message_id', 'from_address', 'status'])
        .execute(),
    );
    expect(rows).toEqual([
      {
        id: expect.any(String) as string,
        company_id: f.companyId,
        message_id: '<inv-2215@paperco.example>',
        from_address: 'accounts@paperco.example',
        status: 'new',
      },
    ]);
    const receipts = await f.inTenant((trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select(['company_id', 'provider', 'replay_sha256', 'inbox_item_id'])
        .execute(),
    );
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.company_id).toBe(f.companyId);
    expect(receipts[0]?.provider).toBe('sendgrid');
    expect(receipts[0]?.inbox_item_id).toBe(rows[0]?.id);
    expect(Buffer.from(receipts[0]?.replay_sha256 ?? []).toString('hex')).toMatch(/^[0-9a-f]{64}$/);
    expect(await stored(f.tenantId)).toEqual({ items: '1', atts: '1', receipts: '1' });
  });

  it('SS-PLAT-238 the identical request again (a retry after a lost answer) answers duplicate and stores nothing', async () => {
    const res = await post(api, first);
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ received: true, outcome: 'duplicate' });
    expect(await stored(f.tenantId)).toEqual({ items: '1', atts: '1', receipts: '1' });
  });

  it('SS-PLAT-238 the same message re-signed later answers duplicate and adds no item', async () => {
    const res = await post(api, parse([addrA], { timestamp: Math.floor(Date.now() / 1000) + 2 }));
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ received: true, outcome: 'duplicate' });
    expect(await stored(f.tenantId)).toEqual({ items: '1', atts: '1', receipts: '2' });
  });
});

describe('SS-PLAT-239 unsigned, tampered, stale, replayed, misshaped or oversize SendGrid POSTs are refused before parsing or storage', () => {
  let before: Awaited<ReturnType<typeof stored>>[] = [];
  const unchanged = async () =>
    expect([await stored(f.tenantId), await stored(TENANT_B)]).toEqual(before);

  it('SS-PLAT-239 no signature headers answer 401 missing_signature', async () => {
    before = [await stored(f.tenantId), await stored(TENANT_B)];
    for (const o of [{ signature: null }, { timestampHeader: null }] as const) {
      const res = await post(api, parse([addrA], { ...o, email: variant('239a') }));
      expect({ status: res.status, json: res.json }).toEqual({
        status: 401,
        json: { error: 'missing_signature' },
      });
    }
    await unchanged();
  });

  it('SS-PLAT-239 a forged signature, a key that is not configured or a tampered body answers 401 bad_signature', async () => {
    const forged = parse([addrA], { email: variant('239b') });
    const other = sendgridKeyPair();
    const cases: Req[] = [
      { ...forged, headers: { ...forged.headers, [SENDGRID_SIGNATURE_HEADER]: 'AAAA' } },
      sendgridParse({ privateKey: other.privateKey, to: [addrA], email: variant('239b') }),
      // The message is swapped after signing: the signature covers the whole body.
      {
        ...forged,
        body: Buffer.from(
          forged.body.toString('latin1').replace('<inv-239b@', '<inv-239X@'),
          'latin1',
        ),
      },
      // A recipient is added after signing: the envelope is signed too.
      {
        ...forged,
        body: Buffer.from(
          forged.body
            .toString('latin1')
            .replace(`"to":["${addrA}"]`, `"to":["${addrA}","${addrB}"]`),
          'latin1',
        ),
      },
    ];
    for (const c of cases) {
      const res = await post(api, c);
      expect({ status: res.status, json: res.json }).toEqual({
        status: 401,
        json: { error: 'bad_signature' },
      });
    }
    await unchanged();
  });

  it('SS-PLAT-239 a correctly signed but stale or future timestamp (outside ±300 s) answers 401 stale_timestamp', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const t of [now - 400, now + 400]) {
      const res = await post(api, parse([addrA], { timestamp: t, email: variant('239c') }));
      expect({ status: res.status, json: res.json }).toEqual({
        status: 401,
        json: { error: 'stale_timestamp' },
      });
    }
    await unchanged();
  });

  it('SS-PLAT-239 the signature is checked before the form: signed garbage is 400, unsigned garbage 401', async () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const garbage = Buffer.from('--xYzZY\r\nnot a part\r\n');
    const contentType = 'multipart/form-data; boundary=xYzZY';
    const signed = await post(api, {
      body: garbage,
      contentType,
      headers: {
        [SENDGRID_TIMESTAMP_HEADER]: ts,
        [SENDGRID_SIGNATURE_HEADER]: sendgridSign(PAIR.privateKey, ts, garbage),
      },
    });
    expect({ status: signed.status, json: signed.json }).toEqual({
      status: 400,
      json: { error: 'malformed_form' },
    });
    const unsigned = await post(api, { body: garbage, contentType });
    expect(unsigned.status).toBe(401);
    await unchanged();
  });

  it('SS-PLAT-239 the unsigned Content-Type cannot pick another boundary than the signed body has', async () => {
    const p = parse([addrA], { email: variant('239d') });
    for (const contentType of [
      'multipart/form-data; boundary=xYz',
      'multipart/form-data; boundary=other',
    ]) {
      const res = await post(api, { ...p, contentType });
      expect({ status: res.status, json: res.json }).toEqual({
        status: 400,
        json: { error: 'malformed_form' },
      });
    }
    await unchanged();
  });

  it('SS-PLAT-239 a Parse setting without send_raw (no email field), or no envelope, answers 406 misconfigured_route', async () => {
    for (const o of [
      { omit: ['email'], extra: [['text', 'Please find attached'] as const] },
      { omit: ['envelope'] },
      { extra: [['email', 'a second message'] as const] },
    ]) {
      const res = await post(api, parse([addrA], o));
      expect({ status: res.status, json: res.json }).toEqual({
        status: 406,
        json: { error: 'misconfigured_route' },
      });
    }
    await unchanged();
  });

  it('SS-PLAT-239 a malformed envelope answers 400; a JSON or urlencoded body 415; over 26 MiB 413', async () => {
    const env = await post(api, parse([addrA], { envelope: '{"to":"not a list"}' }));
    expect({ status: env.status, json: env.json }).toEqual({
      status: 400,
      json: { error: 'malformed_form' },
    });
    for (const contentType of ['application/json', 'application/x-www-form-urlencoded']) {
      const res = await post(api, { body: Buffer.from('{}'), contentType });
      expect({ status: res.status, json: res.json }).toEqual({
        status: 415,
        json: { error: 'unsupported_media_type' },
      });
    }
    const big = await rawPost(api, {
      body: Buffer.from('x'),
      contentType: 'multipart/form-data; boundary=xYzZY',
      contentLength: INBOUND_BODY_LIMIT + 1,
    }).done;
    expect(big.status).toBe(413);
    expect(big.headers.connection).toBe('close');
    await unchanged();
  });

  it('SS-PLAT-239 without a public key the route answers 503 and stores nothing', async () => {
    const res = await post(unconfigured, parse([addrA], { email: variant('239e') }));
    expect({ status: res.status, json: res.json }).toEqual({
      status: 503,
      json: { error: 'inbound_webhook_not_configured' },
    });
    await unchanged();
  });

  it('SS-PLAT-239 a captured request replayed later parses and stores nothing (duplicate), and is stale once the window is over', async () => {
    const captured = parse([addrA], { email: variant('239f') });
    expect((await post(api, captured)).json).toEqual({ received: true, outcome: 'created' });
    const after = await stored(f.tenantId);
    const again = await post(api, captured);
    expect(again.json).toEqual({ received: true, outcome: 'duplicate' });
    expect(await stored(f.tenantId)).toEqual(after);
    const old = parse([addrA], {
      email: variant('239f'),
      timestamp: Math.floor(Date.now() / 1000) - 301,
    });
    expect((await post(api, old)).status).toBe(401);
    expect(await stored(f.tenantId)).toEqual(after);
  });
});

describe('SS-PLAT-240 every envelope recipient at the inbound domain routes; none resolvable answers 406 naming no tenant', () => {
  it('SS-PLAT-240 one message to two companies in two tenants and an outside address: one item in each, the outside ignored', async () => {
    const beforeA = await stored(f.tenantId);
    const beforeB = await stored(TENANT_B);
    const res = await post(
      api,
      parse(['accounts@harbour.example', addrOther, addrB, addrOther.toUpperCase()], {
        email: variant('240a'),
      }),
    );
    expect(res.json).toEqual({ received: true, outcome: 'created' });
    const items = await f.inTenant((trx) =>
      trx
        .selectFrom('app.bill_inbox_item')
        .select('company_id')
        .where('message_id', '=', '<inv-240a@paperco.example>')
        .execute(),
    );
    expect(items.map((r) => r.company_id)).toEqual([f.otherCompanyId]);
    expect(await stored(f.tenantId)).toEqual({
      items: String(Number(beforeA?.items) + 1),
      atts: String(Number(beforeA?.atts) + 1),
      receipts: String(Number(beforeA?.receipts) + 1),
    });
    expect(await stored(TENANT_B)).toEqual({
      items: String(Number(beforeB?.items) + 1),
      atts: String(Number(beforeB?.atts) + 1),
      receipts: String(Number(beforeB?.receipts) + 1),
    });
  });

  it('SS-PLAT-240 unknown, superseded, foreign-domain or malformed recipients all answer the same 406', async () => {
    const before = [await stored(f.tenantId), await stored(TENANT_B)];
    const answers = new Set<string>();
    for (const to of [
      [inboundAddress(newInboundToken(), DOMAIN)],
      [supersededOther],
      [addrA.replace(DOMAIN, 'elsewhere.test')],
      ['accounts@harbour.example', `x${addrA}`, `${addrA}.evil.test`],
      [''],
    ]) {
      const res = await post(api, parse(to, { email: variant('240b') }));
      expect(res.status).toBe(406);
      answers.add(res.text);
    }
    expect([...answers]).toEqual([JSON.stringify({ error: 'unknown_recipient' })]);
    expect([await stored(f.tenantId), await stored(TENANT_B)]).toEqual(before);
  });

  it('SS-PLAT-240 answers never contain keys, tokens, tenant or company ids', async () => {
    const texts = [
      (await post(api, parse([addrA], { signature: 'AAAA' }))).text,
      (await post(api, parse([inboundAddress(newInboundToken(), DOMAIN)]))).text,
      (await post(api, parse([addrB], { email: variant('240c') }))).text,
    ];
    for (const t of texts) {
      for (const secret of [
        PAIR.publicKey,
        f.tenantId,
        TENANT_B,
        f.companyId,
        companyB,
        addrA,
        addrB,
      ]) {
        expect(t).not.toContain(secret);
      }
    }
  });
});

describe('SS-PLAT-241 the Mailgun upload bounds and rate class apply to SendGrid; receipts are tenant-isolated and write-once', () => {
  it('SS-PLAT-241 the route counts against the inbound_email rate class (429 once spent)', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await post(limited, parse([addrA], { signature: 'AAAA' }))).status);
    }
    expect(statuses).toEqual([401, 401, 429]);
  });

  it('SS-PLAT-241 a second upload while one is in flight answers 503 + Retry-After unread; the first still lands', async () => {
    const first = parse([addrA], { email: variant('241a') });
    const held = rawPost(busy, first, { partial: 100 });
    // The held upload's headers and first bytes are on the wire before the second one starts.
    await held.sent;
    await new Promise((r) => setTimeout(r, 200));
    const second = await rawPost(busy, parse([addrA], { email: variant('241b') })).done;
    expect(second.status).toBe(503);
    expect(JSON.parse(second.text)).toEqual({ error: 'inbound_busy' });
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
    expect(second.headers.connection).toBe('close');
    held.release();
    const ok = await held.done;
    expect({ status: ok.status, json: JSON.parse(ok.text) as unknown }).toEqual({
      status: 200,
      json: { received: true, outcome: 'created' },
    });
  });

  it('SS-PLAT-241 a body not sent within the timeout answers 408; refusals close the connection', async () => {
    const before = await stored(f.tenantId);
    const slow = rawPost(tight, parse([addrA], { email: variant('241c') }), { partial: 50 });
    const res = await slow.done;
    expect(res.status).toBe(408);
    expect(res.headers.connection).toBe('close');
    const bad = await rawPost(tight, parse([addrA], { signature: 'AAAA' })).done;
    expect(bad.status).toBe(401);
    expect(bad.headers.connection).toBe('close');
    expect(await stored(f.tenantId)).toEqual(before);
  });

  it('SS-PLAT-241 lf_app may insert receipts and link an item only; the receipt key is unique across tenants', async () => {
    const privs = await f.admin.query<{ col: string; upd: boolean }>(
      `SELECT a.attname AS col, has_column_privilege('lf_app', 'app.inbound_delivery_receipt', a.attname, 'UPDATE') AS upd
         FROM pg_attribute a
        WHERE a.attrelid = 'app.inbound_delivery_receipt'::regclass AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attname`,
    );
    expect(privs.rows.filter((r) => r.upd).map((r) => r.col)).toEqual(['inbox_item_id']);
    const del = await f.admin.query<{ d: boolean; t: boolean }>(
      `SELECT has_table_privilege('lf_app', 'app.inbound_delivery_receipt', 'DELETE') AS d,
              has_table_privilege('lf_app', 'app.inbound_delivery_receipt', 'TRUNCATE') AS t`,
    );
    expect(del.rows).toEqual([{ d: false, t: false }]);
    const key = Buffer.alloc(32, 7);
    const insert = (tenant: string, company: string) =>
      withTenant(f.db, tenant, (trx) =>
        trx
          .insertInto('app.inbound_delivery_receipt')
          .values({ company_id: company, provider: 'sendgrid', replay_sha256: key })
          .execute(),
      );
    await insert(f.tenantId, f.companyId);
    await expect(insert(f.tenantId, f.companyId)).rejects.toThrow(
      /inbound_delivery_receipt_key_uq/,
    );
    // Another company may record the same delivery (one message to two companies).
    await insert(TENANT_B, companyB);
    const seen = await withTenant(f.db, TENANT_B, (trx) =>
      trx.selectFrom('app.inbound_delivery_receipt').select('company_id').execute(),
    );
    expect(new Set(seen.map((r) => r.company_id))).toEqual(new Set([companyB]));
  });
});

describe('SS-PLAT-261 a delivery receipt links its inbox item once (T-0300 m-1, DL-1212)', () => {
  it('SS-PLAT-261 lf_app links an unlinked receipt once; re-pointing, unlinking or a second link is refused [T-0300]', async () => {
    const [first, second] = await f.inTenant(async (trx) => [
      await ingestBillEmail(trx, { companyId: f.companyId, raw: variant('261a') }),
      await ingestBillEmail(trx, { companyId: f.companyId, raw: variant('261b') }),
    ]);
    const receipt = await f.inTenant((trx) =>
      trx
        .insertInto('app.inbound_delivery_receipt')
        .values({
          company_id: f.companyId,
          provider: 'sendgrid',
          replay_sha256: Buffer.alloc(32, 0x61),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    );
    const link = (item: string | null) =>
      f.inTenant((trx) =>
        trx
          .updateTable('app.inbound_delivery_receipt')
          .set({ inbox_item_id: item })
          .where('id', '=', receipt.id)
          .execute(),
      );
    // Unlinking an unlinked receipt is no link either.
    await expect(link(null)).rejects.toMatchObject({
      code: '23514',
      constraint: 'inbound_delivery_receipt_link_once',
    });
    await link(first.id);
    for (const item of [second.id, null, first.id]) {
      await expect(link(item), String(item)).rejects.toMatchObject({
        code: '23514',
        constraint: 'inbound_delivery_receipt_link_once',
      });
    }
    // Not even a superuser session can re-point a linked receipt or rewrite its key.
    await expect(
      f.admin.query(`UPDATE app.inbound_delivery_receipt SET inbox_item_id = $2 WHERE id = $1`, [
        receipt.id,
        second.id,
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      f.admin.query(`UPDATE app.inbound_delivery_receipt SET replay_sha256 = $2 WHERE id = $1`, [
        receipt.id,
        Buffer.alloc(32, 0x62),
      ]),
    ).rejects.toMatchObject({ code: '23514' });
    const kept = await f.inTenant((trx) =>
      trx
        .selectFrom('app.inbound_delivery_receipt')
        .select(['inbox_item_id', 'replay_sha256'])
        .where('id', '=', receipt.id)
        .executeTakeFirstOrThrow(),
    );
    expect(kept.inbox_item_id).toBe(first.id);
    expect(Buffer.from(kept.replay_sha256).equals(Buffer.alloc(32, 0x61))).toBe(true);
  });
});

describe('SS-PLAT-269 a delivery receipt is inserted unlinked, at the database time (T-0315 INFO-C)', () => {
  it('SS-PLAT-269 an insert that carries a link is refused for lf_app and a superuser; the received time is the database clock [T-0315]', async () => {
    const item = await f.inTenant((trx) =>
      ingestBillEmail(trx, { companyId: f.companyId, raw: variant('269a') }),
    );
    const linked = f.inTenant((trx) =>
      trx
        .insertInto('app.inbound_delivery_receipt')
        .values({
          company_id: f.companyId,
          provider: 'sendgrid',
          replay_sha256: Buffer.alloc(32, 0x69),
          inbox_item_id: item.id,
        })
        .execute(),
    );
    await expect(linked).rejects.toMatchObject({
      code: '23514',
      constraint: 'inbound_delivery_receipt_unlinked_insert',
    });
    await expect(
      f.admin.query(
        `INSERT INTO app.inbound_delivery_receipt (tenant_id, company_id, provider, replay_sha256, inbox_item_id)
         VALUES ($1, $2, 'sendgrid', $3, $4)`,
        [f.tenantId, f.companyId, Buffer.alloc(32, 0x6a), item.id],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // A forged received_at from lf_app is replaced by the database clock.
    const clockMs = async (): Promise<number> =>
      (
        await f.admin.query<{ t: number }>(
          'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::float8 AS t',
        )
      ).rows.map((r) => r.t)[0] ?? Number.NaN;
    const before = await clockMs();
    const forged = await f.inTenant((trx) =>
      trx
        .insertInto('app.inbound_delivery_receipt')
        .values({
          company_id: f.companyId,
          provider: 'sendgrid',
          replay_sha256: Buffer.alloc(32, 0x6b),
          received_at: new Date('2001-02-03T04:05:06Z'),
        })
        .returning(['received_at', 'inbox_item_id'])
        .executeTakeFirstOrThrow(),
    );
    const after = await clockMs();
    expect(forged.inbox_item_id).toBeNull();
    expect(new Date(forged.received_at).getTime()).toBeGreaterThanOrEqual(before);
    expect(new Date(forged.received_at).getTime()).toBeLessThanOrEqual(after + 1);
    // The ingest path (insert unlinked, then link once) still works: covered by SS-PLAT-238.
  });
});
