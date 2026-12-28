/**
 * SS-PLAT-590 (bank part, T-0537 AC-2, DL-1856, RQ-0274): a statement line matched to a customer
 * receipt the matcher did not suggest — the receipt just recorded from the line, or one recorded
 * earlier ("Is this the same payment?"). The same match row as an accepted suggestion
 * (recordMatch), method `created` for a receipt recorded from the line, `manual` for one chosen.
 */
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { recordReceipt } from '@ledgerforce/ar';
import { seedBillableCustomers, seedBillingCompany } from '@ledgerforce/ar/testing';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { LocalKeyringKms } from '@ledgerforce/shared/crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCompanyBankAccount } from './bank-accounts.ts';
import { BankMatchError, matchLineToReceipt } from './matching.ts';
import { validateCsvMapping } from './parse.ts';
import { importStatement } from './statements.ts';

let f: LedgerFixture;
let bankAccountId: string;
let accountant: string;
let acme: string;
const kms = LocalKeyringKms.fromJson(
  JSON.stringify({ active: 'k1', keys: { k1: randomBytes(32).toString('base64') } }),
);
const fixture = (name: string): Buffer =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url));
const acct = (code: string): string => {
  const id = f.acct[code];
  if (!id) throw new Error(`no account ${code}`);
  return id;
};
const lineBy = async (description: string): Promise<string> => {
  const r = await f.inTenant(
    async (trx) =>
      (
        await sql<{ id: string }>`
          SELECT id::text FROM app.bank_statement_line
           WHERE bank_account_id = ${bankAccountId} AND description = ${description}
           ORDER BY line_no LIMIT 1`.execute(trx)
      ).rows,
  );
  if (!r[0]) throw new Error(`no line ${description}`);
  return r[0].id;
};
const receipt = (key: string, amount: string, date: string, undeposited = false) =>
  f.inTenant((trx) =>
    recordReceipt(trx, {
      companyId: f.companyId,
      partyId: acme,
      receiptDate: date,
      amount,
      method: 'eft',
      depositTo: undeposited ? { undeposited: true } : { accountId: acct('1010') },
      idempotencyKey: key,
      allocations: [],
    }),
  );
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof BankMatchError) return `${e.code}: ${e.message}`;
    throw e;
  }
  return 'accepted';
};

beforeAll(async () => {
  f = await createLedgerFixture('01900000-0000-7000-8000-000000006537');
  const profiles = await seedBillingCompany(f);
  [acme = ''] = await seedBillableCustomers(f, profiles, {
    count: 1,
    prefix: 'Acme',
    billDate: '2026-11-01',
  });
  accountant = await f.addUser('accountant');
  bankAccountId = await f.inTenant((trx) =>
    createCompanyBankAccount(trx, kms, f.companyId, {
      name: 'Operating',
      bsb: '062000',
      accountNumber: '12345678',
      accountName: 'Harbour & Co Pty Ltd',
      currency: 'AUD',
      glAccountId: acct('1010'),
      csvMapping: validateCsvMapping(
        JSON.parse(fixture('harbour-csv-mapping.json').toString('utf8')),
      ),
    }),
  );
  await f.inTenant((trx) =>
    importStatement(trx, {
      bankAccountId,
      content: fixture('harbour-2026-11.csv'),
      fileName: 'harbour-2026-11.csv',
    }),
  );
}, 180_000);

afterAll(async () => {
  await (f as LedgerFixture | undefined)?.close();
});

describe('SS-PLAT-590 a statement line matched to a customer receipt [T-0537 AC-2]', () => {
  it('matches the line to the receipt; a repeat returns the same match', async () => {
    const line = await lineBy('Direct credit Acme Pty Ltd');
    const r = await receipt('ml-acme', '1375.00', '2026-11-02');
    const m = await f.inTenant((trx) =>
      matchLineToReceipt(trx, {
        statementLineId: line,
        receiptId: r.receiptId,
        method: 'created',
        by: accountant,
      }),
    );
    expect(m).toMatchObject({ journalEntryId: r.entryId, replayed: false });
    const row = await f.inTenant(
      async (trx) =>
        (
          await sql<{ source_kind: string; source_id: string; method: string; status: string }>`
            SELECT m.source_kind, m.source_id::text, m.method, l.status
              FROM app.bank_match m JOIN app.bank_statement_line l ON l.id = m.statement_line_id
             WHERE m.id = ${m.matchId}`.execute(trx)
        ).rows[0],
    );
    expect(row).toEqual({
      source_kind: 'customer_receipt',
      source_id: r.receiptId,
      method: 'created',
      status: 'matched',
    });
    const again = await f.inTenant((trx) =>
      matchLineToReceipt(trx, {
        statementLineId: line,
        receiptId: r.receiptId,
        method: 'created',
        by: accountant,
      }),
    );
    expect(again).toEqual({ ...m, replayed: true });
  });

  it('refuses a receipt of another amount, one not in this bank account, a money-out line, and a line or receipt already matched', async () => {
    const interest = await lineBy('Interest');
    const other = await receipt('ml-other', '100.00', '2026-11-20');
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: interest,
            receiptId: other.receiptId,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toMatch(/^RECEIPT_NOT_THIS_LINE: .*100\.00.*12\.34/);
    const undeposited = await receipt('ml-undep', '12.34', '2026-11-20', true);
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: interest,
            receiptId: undeposited.receiptId,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toMatch(/^RECEIPT_NOT_THIS_LINE: .*another account/);
    const fee = await lineBy('Account fee');
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: fee,
            receiptId: other.receiptId,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toMatch(/^RECEIPT_NOT_THIS_LINE: .*money out/);
    // The Acme receipt is matched to its line (test above): neither may be matched again.
    const acmeLine = await lineBy('Direct credit Acme Pty Ltd');
    const fit = await receipt('ml-fit', '12.34', '2026-11-20');
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: acmeLine,
            receiptId: fit.receiptId,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toMatch(/^ALREADY_MATCHED/);
    const first = await f.inTenant(
      async (trx) =>
        (
          await sql<{
            id: string;
          }>`SELECT id::text FROM app.customer_receipt WHERE idempotency_key = 'ml-acme'`.execute(
            trx,
          )
        ).rows[0]?.id ?? '',
    );
    const capital = await lineBy('Deposit Harbour & Co Pty Ltd');
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: capital,
            receiptId: first,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toMatch(/^(ALREADY_MATCHED|RECEIPT_NOT_THIS_LINE)/);
    // The one that fits is accepted.
    expect(
      await refusal(
        f.inTenant((trx) =>
          matchLineToReceipt(trx, {
            statementLineId: interest,
            receiptId: fit.receiptId,
            method: 'manual',
            by: accountant,
          }),
        ),
      ),
    ).toBe('accepted');
  });
});
