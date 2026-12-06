/**
 * "Test connection" and "same mailbox" for a password bills mailbox at module level (T-0128;
 * behaviour of T-0237, ADR-0111, DL-0991/DL-0993) against a real PostgreSQL as lf_app and the
 * in-process fake IMAP server. Test answers `ok` or a fixed class, examines read-only and leaves
 * the cursor alone; sameBillsMailbox recognises the active mailbox only by every setting and the
 * password.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ImapConnectRefusal } from './imap-client.ts';
import {
  listBillsMailboxes,
  saveBillsMailbox,
  sameBillsMailbox,
  testBillsMailbox,
  type MailboxTestDeps,
} from './inbox-mailbox.ts';
import { FakeImapServer } from './testing/fake-imap-server.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: Buffer.alloc(32, 9).toString('base64') } }),
);
const otherKms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k2', keys: { k2: Buffer.alloc(32, 3).toString('base64') } }),
);
const USER = 'bills@harbour.example';
const PASSWORD = 'app-password-12c8';
const MUTATING =
  /^(STORE|UID STORE|EXPUNGE|UID EXPUNGE|COPY|UID COPY|MOVE|UID MOVE|APPEND|SELECT)\b/i;

let f: LedgerFixture;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012804');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const server = () =>
  new FakeImapServer({
    user: USER,
    pass: PASSWORD,
    folders: { INBOX: { uidValidity: 7, messages: [] } },
  });

const deps = (s: FakeImapServer, extra: Partial<MailboxTestDeps> = {}): MailboxTestDeps => ({
  kms,
  connector: () => () => s.connect(),
  ...extra,
});

const save = (company: string, o: { password?: string; folder?: string; host?: string } = {}) =>
  f.inTenant((trx) =>
    saveBillsMailbox(trx, kms, company, {
      host: o.host ?? 'imap.harbour.example',
      username: USER,
      password: o.password ?? PASSWORD,
      ...(o.folder ? { folder: o.folder } : {}),
    }),
  );

const runTest = (id: string, d: MailboxTestDeps) =>
  f.inTenant((trx) => testBillsMailbox(trx, d, id));

describe('testBillsMailbox [T-0128]', () => {
  it('signs in and examines the folder read-only: ok, with the cursor and status untouched', async () => {
    const company = await f.addCompany('Test Mailbox Co 1');
    const s = server();
    const id = await save(company);
    expect(await runTest(id, deps(s))).toBe('ok');
    expect(s.commands.some((c) => /^EXAMINE /i.test(c))).toBe(true);
    expect(s.commands.some((c) => /^LOGOUT/i.test(c))).toBe(true);
    expect(s.commands.some((c) => MUTATING.test(c))).toBe(false);
    const [view] = await f.inTenant((trx) => listBillsMailboxes(trx, company));
    expect(view).toMatchObject({
      id,
      status: 'active',
      lastPolledAt: null,
      lastError: null,
      lastUid: 0,
    });
  });

  it('answers the fixed class for a wrong password, a missing folder or a refused host', async () => {
    const company = await f.addCompany('Test Mailbox Co 2');
    const s = server();
    expect(await runTest(await save(company, { password: 'not-the-password' }), deps(s))).toBe(
      'auth_failed',
    );
    expect(await runTest(await save(company, { folder: 'Bills' }), deps(s))).toBe('folder_missing');
    const refused = deps(s, {
      connector: () => () => Promise.reject(new ImapConnectRefusal('private address')),
    });
    expect(await runTest(await save(company), refused)).toBe('host_not_allowed');
  });

  it('a password sealed under another key is credentials_unreadable, without connecting', async () => {
    const company = await f.addCompany('Test Mailbox Co 3');
    const s = server();
    const id = await save(company);
    expect(await runTest(id, deps(s, { kms: otherKms }))).toBe('credentials_unreadable');
    expect(s.commands).toEqual([]);
  });

  it('is null for an unknown or superseded mailbox', async () => {
    const company = await f.addCompany('Test Mailbox Co 4');
    const s = server();
    const old = await save(company);
    await save(company);
    expect(await runTest(old, deps(s))).toBeNull();
    expect(await runTest(randomUUID(), deps(s))).toBeNull();
    expect(s.commands).toEqual([]);
  });
});

describe('sameBillsMailbox [T-0128]', () => {
  it('finds the active mailbox only with the same host, user, folder and password', async () => {
    const company = await f.addCompany('Same Mailbox Co');
    const same = (input: { host?: string; password?: string; folder?: string }, k = kms) =>
      f.inTenant((trx) =>
        sameBillsMailbox(trx, k, company.toUpperCase(), {
          host: input.host ?? 'imap.harbour.example',
          username: ` ${USER} `,
          password: input.password ?? PASSWORD,
          ...(input.folder ? { folder: input.folder } : {}),
        }),
      );
    expect(await same({})).toBeNull(); // no mailbox yet
    const id = await save(company);
    expect(await same({})).toBe(id);
    expect(await same({ host: ' imap.harbour.example ', folder: 'INBOX' })).toBe(id);
    expect(await same({ password: `${PASSWORD}x` })).toBeNull();
    expect(await same({ host: 'imap.other.example' })).toBeNull();
    expect(await same({ folder: 'Bills' })).toBeNull();
    // A password that cannot be opened is never "the same".
    expect(await same({}, otherKms)).toBeNull();
  });
});
