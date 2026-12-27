/**
 * Company bank accounts against a real PostgreSQL as lf_app (T-0128 coverage of T-0058/T-0193
 * behaviour, ADR-0018, ADR-0094): the number is sealed and only ever read masked, the validation
 * messages never contain the number, ABA details change only on an active account, archiving is
 * idempotent, and a CSV layout is saved only on an existing account.
 */
import { randomUUID } from 'node:crypto';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  archiveCompanyBankAccount,
  BankAccountArchivedError,
  BankAccountValidationError,
  createCompanyBankAccount,
  listCompanyBankAccounts,
  revealCompanyBankAccountNumber,
  setCompanyBankAccountAba,
  setCsvMapping,
  validateCompanyBankAccountInput,
  type CompanyBankAccountInput,
} from './bank-accounts.ts';

const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: Buffer.alloc(32, 5).toString('base64') } }),
);
const NUMBER = '987654321';

let f: LedgerFixture;

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000012805');
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

const input = (o: Partial<CompanyBankAccountInput> = {}): CompanyBankAccountInput => ({
  glAccountId: f.acct['1010'] ?? '',
  name: ' Operating ',
  bsb: '062 000',
  accountNumber: '9876 54321',
  accountName: ' Harbour & Co Pty Ltd ',
  currency: 'AUD',
  ...o,
});

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof BankAccountValidationError) return e.message;
    throw e;
  }
  return 'accepted';
};

describe('validateCompanyBankAccountInput [T-0128]', () => {
  it('refuses each malformed field with a message that never contains the account number', () => {
    const cases: [Partial<CompanyBankAccountInput>, RegExp][] = [
      [{ bsb: '06200' }, /^BSB must be 6 digits/],
      [{ accountNumber: '1234567890' }, /^account number must be 1–9/],
      [{ accountNumber: '12_34' }, /^account number must be 1–9/],
      [{ name: '   ' }, /^name must be 1–100 characters$/],
      [{ name: 'x'.repeat(101) }, /^name must be 1–100 characters$/],
      [{ accountName: ' ' }, /^account name is required$/],
      [{ currency: 'aud' }, /^currency must be an ISO 4217 code/],
      [{ apcaUserId: '12345' }, /^APCA user id must be 6 digits$/],
      [{ abaUserName: 'x'.repeat(27) }, /^ABA user name/],
      [{ abaFiMnemonic: 'cba' }, /^FI mnemonic must be 3 capital letters/],
      [{ csvMapping: { header: 'yes' } as never }, /header must be true or false/],
    ];
    for (const [o, re] of cases) {
      const m = refusal(() => validateCompanyBankAccountInput(input(o)));
      expect(m, JSON.stringify(o)).toMatch(re);
      expect(m).not.toContain('987654321');
      expect(m).not.toContain('1234567890');
    }
    expect(
      refusal(() =>
        validateCompanyBankAccountInput(
          input({ apcaUserId: '123456', abaUserName: 'HARBOUR CO', abaFiMnemonic: 'CBA' }),
        ),
      ),
    ).toBe('accepted');
  });
});

describe('create, list, ABA details and archive [T-0128]', () => {
  it('stores the account sealed and normalised; reads are masked; reveal opens the number', async () => {
    const company = await f.addCompany('Bank Accounts Co 1');
    const gl = (
      await f.inTenant((trx) =>
        trx
          .selectFrom('app.account')
          .select('id')
          .where('company_id', '=', company)
          .where('code', '=', '1010')
          .executeTakeFirstOrThrow(),
      )
    ).id;
    const id = await f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, company, input({ glAccountId: gl })),
    );
    const list = await f.inTenant((trx) => listCompanyBankAccounts(trx, company));
    expect(list).toEqual([
      {
        id,
        name: 'Operating',
        glAccountId: gl,
        currency: 'AUD',
        bsb: '062-000',
        accountName: 'Harbour & Co Pty Ltd',
        accountNumber: '***321',
        apcaUserId: null,
        abaUserName: null,
        abaFiMnemonic: null,
        status: 'active',
        // T-0500: no zone given, so the suggestion for a 062 BSB, not confirmed.
        statementTimezone: 'Australia/Sydney',
        statementTimezoneConfirmed: false,
      },
    ]);
    const stored = await f.admin.query<{ ct: Buffer }>(
      'SELECT account_number_ct AS ct FROM app.bank_account WHERE id = $1',
      [id],
    );
    expect(Buffer.from(stored.rows[0]?.ct ?? []).toString('latin1')).not.toContain(NUMBER);
    expect(await f.inTenant((trx) => revealCompanyBankAccountNumber(trx, kms, id))).toBe(NUMBER);
  });

  it('outside a tenant transaction create refuses before writing', async () => {
    const e = await f.db
      .transaction()
      .execute((trx) => createCompanyBankAccount(trx, kms, f.companyId, input()))
      .then(
        () => 'accepted',
        (x: unknown) => (x as Error).message,
      );
    expect(e).toBe('createCompanyBankAccount must run inside a tenant transaction');
  });

  it('ABA details: set once (changed), again unchanged, refused when malformed or archived; unknown is undefined', async () => {
    const company = await f.addCompany('Bank Accounts Co 2');
    const gl = (
      await f.inTenant((trx) =>
        trx
          .selectFrom('app.account')
          .select('id')
          .where('company_id', '=', company)
          .where('code', '=', '1010')
          .executeTakeFirstOrThrow(),
      )
    ).id;
    const id = await f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, company, input({ glAccountId: gl })),
    );
    const aba = { apcaUserId: '301500', abaUserName: 'HARBOUR CO', abaFiMnemonic: 'WBC' };
    const set = (a = aba, acct = id) =>
      f.inTenant((trx) => setCompanyBankAccountAba(trx, company, acct, a));

    const first = await set();
    expect(first?.changed).toBe(true);
    expect(first?.before).toMatchObject({ apcaUserId: null, abaFiMnemonic: null });
    expect(first?.after).toMatchObject({ ...aba, accountNumber: '***321', status: 'active' });
    expect(await set()).toMatchObject({ changed: false, after: { ...aba } });
    expect(await set(aba, randomUUID())).toBeUndefined();
    await expect(set({ ...aba, apcaUserId: 'ABC' })).rejects.toBeInstanceOf(
      BankAccountValidationError,
    );

    const archived = await f.inTenant((trx) => archiveCompanyBankAccount(trx, company, id));
    expect(archived).toMatchObject({
      changed: true,
      before: { status: 'active' },
      after: { status: 'archived', ...aba },
    });
    expect(await f.inTenant((trx) => archiveCompanyBankAccount(trx, company, id))).toMatchObject({
      changed: false,
      after: { status: 'archived' },
    });
    expect(
      await f.inTenant((trx) => archiveCompanyBankAccount(trx, company, randomUUID())),
    ).toBeUndefined();
    // Archived: the same values are still "unchanged", other values are refused.
    expect(await set()).toMatchObject({ changed: false });
    await expect(set({ ...aba, abaFiMnemonic: 'NAB' })).rejects.toBeInstanceOf(
      BankAccountArchivedError,
    );
    // Archiving freed the GL account: a new bank account can take it.
    const next = await f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, company, input({ glAccountId: gl, name: 'Operating 2' })),
    );
    expect(
      (await f.inTenant((trx) => listCompanyBankAccounts(trx, company))).map((a) => [
        a.id,
        a.status,
      ]),
    ).toEqual([
      [id, 'archived'],
      [next, 'active'],
    ]);
  });

  it('a CSV layout is validated and saved only on an existing account', async () => {
    const company = await f.addCompany('Bank Accounts Co 3');
    const gl = (
      await f.inTenant((trx) =>
        trx
          .selectFrom('app.account')
          .select('id')
          .where('company_id', '=', company)
          .where('code', '=', '1010')
          .executeTakeFirstOrThrow(),
      )
    ).id;
    const id = await f.inTenant((trx) =>
      createCompanyBankAccount(trx, kms, company, input({ glAccountId: gl })),
    );
    const mapping = {
      header: true,
      dateFormat: 'DD/MM/YYYY',
      columns: { date: 'Date', amount: 'Amount', description: ['Narrative'] },
    };
    await f.inTenant((trx) => setCsvMapping(trx, id, mapping));
    const row = await f.inTenant((trx) =>
      trx
        .selectFrom('app.bank_account')
        .select('csv_mapping')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    expect(row.csv_mapping).toMatchObject({ header: true, dateFormat: 'DD/MM/YYYY' });
    await expect(f.inTenant((trx) => setCsvMapping(trx, randomUUID(), mapping))).rejects.toThrow(
      'bank account not found',
    );
  });
});
