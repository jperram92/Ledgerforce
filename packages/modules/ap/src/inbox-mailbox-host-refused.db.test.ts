/**
 * T-0251 — the bills mailbox poller stores a destination-guard refusal as `host_not_allowed`
 * (ADR-0111 rule 3 and addendum, ADR-0117, DL-0998, DL-1015) against a real PostgreSQL as lf_app.
 *
 * - SS-PLAT-218: migration 0091. The 0074 last_error CHECK cannot be widened (the runner refuses
 *   DROP CONSTRAINT and a second CHECK can only narrow), so the refusal has its own column
 *   host_refused_at: lf_app may set it, it never coexists with a last_error class, last_error
 *   itself still refuses the text 'host_not_allowed', and another tenant cannot touch it (RLS).
 * - SS-PLAT-219: a stored non-public IP literal, localhost or a port other than 993 is refused
 *   before any lookup or socket, recorded as host_not_allowed (cursor unchanged), and shown so in
 *   the view; the next good poll clears it.
 * - SS-PLAT-220: the internal-name oracle stays closed (r13 F4): a stored name that resolves to a
 *   non-public address is recorded and shown as connect_failed, exactly like a name that does
 *   not resolve; a name with public addresses polls as before.
 */
import { randomUUID } from 'node:crypto';
import { withTenant } from '@ledgerforce/db';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  listBillsMailboxes,
  pollBillsMailbox,
  saveBillsMailbox,
  type PollDeps,
} from './inbox-mailbox.ts';
import { guardedImapConnector, type MailboxLookup } from './mailbox-destination.ts';
import { FakeImapServer } from './testing/fake-imap-server.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: Buffer.alloc(32, 9).toString('base64') } }),
);
const PASSWORD = 'app-password-t0251';

let f: LedgerFixture;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000025101');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

interface Probe {
  lookups: string[];
  connects: { address: string; host: string; port: number }[];
}

/**
 * The production guard with a fixed DNS answer and an in-memory transport that counts every
 * connection attempt (the address the guard pinned) and talks to a fake IMAP server.
 */
function guarded(
  answers: Record<string, string[]>,
  o: { allowPrivate?: boolean; server?: FakeImapServer } = {},
): { deps: PollDeps; probe: Probe } {
  const probe: Probe = { lookups: [], connects: [] };
  const lookup: MailboxLookup = (host) => {
    probe.lookups.push(host);
    const list = answers[host];
    if (!list) return Promise.reject(new Error('ENOTFOUND'));
    return Promise.resolve(
      list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    );
  };
  const deps: PollDeps = {
    kms,
    connector: (m) =>
      guardedImapConnector(m.host, m.port, {
        allowPrivate: o.allowPrivate === true,
        lookup,
        transport: (t) => {
          probe.connects.push(t);
          if (!o.server) return Promise.reject(new Error('no server in this test'));
          return o.server.connect();
        },
      }),
  };
  return { deps, probe };
}

const server = () =>
  new FakeImapServer({
    user: 'bills@harbour.example',
    pass: PASSWORD,
    folders: { INBOX: { uidValidity: 7, messages: [] } },
  });

async function mailbox(host: string, port = 993): Promise<string> {
  const company = await f.addCompany(`T-0251 ${host}:${port} ${randomUUID().slice(0, 8)}`);
  return f.inTenant((trx) =>
    saveBillsMailbox(trx, kms, company, {
      host,
      port,
      username: 'bills@harbour.example',
      password: PASSWORD,
    }),
  );
}

async function view(id: string) {
  const row = await f.admin.query<{ company_id: string }>(
    'SELECT company_id FROM app.bill_inbox_mailbox WHERE id = $1',
    [id],
  );
  const company = row.rows[0]?.company_id ?? '';
  return (await f.inTenant((trx) => listBillsMailboxes(trx, company))).find((m) => m.id === id);
}

const stored = async (id: string) =>
  (
    await f.admin.query<{
      last_error: string | null;
      host_refused_at: Date | null;
      last_uid: string;
    }>(
      'SELECT last_error, host_refused_at, last_uid::text FROM app.bill_inbox_mailbox WHERE id = $1',
      [id],
    )
  ).rows[0];

const poll = (deps: PollDeps, mailboxId: string) =>
  pollBillsMailbox(f.db, deps, { tenantId: f.tenantId, mailboxId });

describe('SS-PLAT-218: migration 0091 records a refused host in its own column', () => {
  it('SS-PLAT-218 host_refused_at exists, lf_app may set it, it excludes a last_error class, last_error still refuses the text, and another tenant cannot touch it', async () => {
    const id = await mailbox('imap.harbour.example');
    const col = await f.admin.query<{ data_type: string; is_nullable: string }>(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'app' AND table_name = 'bill_inbox_mailbox'
          AND column_name = 'host_refused_at'`,
    );
    expect(col.rows).toEqual([{ data_type: 'timestamp with time zone', is_nullable: 'YES' }]);
    const grant = await f.admin.query<{ ok: boolean }>(
      `SELECT has_column_privilege('lf_app', 'app.bill_inbox_mailbox', 'host_refused_at', 'UPDATE') AS ok`,
    );
    expect(grant.rows[0]?.ok).toBe(true);

    // lf_app can set the flag on its own row.
    const set = await f.inTenant((trx) =>
      trx
        .updateTable('app.bill_inbox_mailbox')
        .set({ host_refused_at: new Date(), last_error: null })
        .where('id', '=', id)
        .executeTakeFirst(),
    );
    expect(set.numUpdatedRows).toBe(1n);
    // ...but never together with a last_error class (one outcome per poll).
    await expect(
      f.inTenant((trx) =>
        trx
          .updateTable('app.bill_inbox_mailbox')
          .set({ last_error: 'connect_failed' })
          .where('id', '=', id)
          .execute(),
      ),
    ).rejects.toThrow(/bill_inbox_mailbox_host_refused_ck/);
    // The 0074 CHECK is unchanged: the class is not stored as text.
    await expect(
      f.inTenant((trx) =>
        trx
          .updateTable('app.bill_inbox_mailbox')
          .set({ last_error: 'host_not_allowed', host_refused_at: null })
          .where('id', '=', id)
          .execute(),
      ),
    ).rejects.toThrow(/check constraint/);

    // Another tenant sees and changes nothing (FORCE RLS).
    const other = await withTenant(f.db, randomUUID(), (trx) =>
      trx
        .updateTable('app.bill_inbox_mailbox')
        .set({ host_refused_at: null })
        .where('id', '=', id)
        .executeTakeFirst(),
    );
    expect(other.numUpdatedRows).toBe(0n);
    const seen = await withTenant(f.db, randomUUID(), (trx) =>
      trx
        .selectFrom('app.bill_inbox_mailbox')
        .select(['id', 'host_refused_at'])
        .where('id', '=', id)
        .execute(),
    );
    expect(seen).toEqual([]);
    expect((await stored(id))?.host_refused_at).not.toBeNull();
  });
});

describe('SS-PLAT-219: the poller stores a refused host as host_not_allowed', () => {
  it.each([
    ['10.20.30.40', 993],
    ['127.0.0.1', 993],
    ['localhost', 993],
    ['93.184.215.14', 143],
  ])(
    'SS-PLAT-219 a stored %s:%d is refused before any lookup or connection and shown as host_not_allowed',
    async (host, port) => {
      const id = await mailbox(host, port);
      const { deps, probe } = guarded({});
      const r = await poll(deps, id);
      expect(r).toMatchObject({ status: 'failed', error: 'host_not_allowed', ingested: 0 });
      expect(probe).toEqual({ lookups: [], connects: [] });
      const row = await stored(id);
      expect(row).toMatchObject({ last_error: null, last_uid: '0' });
      expect(row?.host_refused_at).toBeInstanceOf(Date);
      expect(await view(id)).toMatchObject({ lastError: 'host_not_allowed', lastUid: 0 });
    },
  );

  it('SS-PLAT-219 the next poll that gets through (install switch on) clears host_not_allowed', async () => {
    const id = await mailbox('10.20.30.41');
    expect((await poll(guarded({}).deps, id))?.error).toBe('host_not_allowed');
    const s = server();
    const { deps, probe } = guarded({}, { allowPrivate: true, server: s });
    const r = await poll(deps, id);
    expect(r).toMatchObject({ status: 'ok' });
    expect(probe.connects).toEqual([{ address: '10.20.30.41', host: '10.20.30.41', port: 993 }]);
    expect(await stored(id)).toMatchObject({ last_error: null, host_refused_at: null });
    expect((await view(id))?.lastError).toBeNull();
  });

  it('SS-PLAT-219 a later different failure replaces host_not_allowed', async () => {
    const id = await mailbox('10.20.30.42');
    expect((await poll(guarded({}).deps, id))?.error).toBe('host_not_allowed');
    // Install switch on, but nothing answers: connect_failed, and the refusal is gone.
    const r = await poll(guarded({}, { allowPrivate: true }).deps, id);
    expect(r).toMatchObject({ status: 'failed', error: 'connect_failed' });
    expect(await stored(id)).toMatchObject({ last_error: 'connect_failed', host_refused_at: null });
    expect((await view(id))?.lastError).toBe('connect_failed');
  });
});

describe('SS-PLAT-220: a name resolving to a non-public address answers like a missing name', () => {
  it('SS-PLAT-220 internal and missing names are both recorded and shown as connect_failed; nothing connects', async () => {
    const internal = await mailbox('mail.corp.harbour.example');
    const missing = await mailbox('nowhere.harbour.example');
    const { deps, probe } = guarded({
      'mail.corp.harbour.example': ['93.184.215.14', '10.1.2.3'],
    });
    const a = await poll(deps, internal);
    const b = await poll(deps, missing);
    expect(a).toMatchObject({ status: 'failed', error: 'connect_failed' });
    expect(b).toMatchObject({ status: 'failed', error: 'connect_failed' });
    expect(probe.connects).toEqual([]);
    for (const id of [internal, missing]) {
      expect(await stored(id)).toMatchObject({
        last_error: 'connect_failed',
        host_refused_at: null,
      });
      expect((await view(id))?.lastError).toBe('connect_failed');
    }
  });

  it('SS-PLAT-220 a name with only public addresses polls as before, pinned to the checked address', async () => {
    const id = await mailbox('imap.paperco.example');
    const s = server();
    const { deps, probe } = guarded({ 'imap.paperco.example': ['93.184.215.14'] }, { server: s });
    const r = await poll(deps, id);
    expect(r).toMatchObject({ status: 'ok', ingested: 0 });
    expect(probe.connects).toEqual([
      { address: '93.184.215.14', host: 'imap.paperco.example', port: 993 },
    ]);
    expect(await stored(id)).toMatchObject({ last_error: null, host_refused_at: null });
  });
});
