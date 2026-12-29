/**
 * Test fixture for changes to a lodged BAS period (T-0465, ADR-0140 A12 and A14): a company on
 * either GST basis, sales (GP-001) and purchases (GP-008) posted through the engine from the
 * Approved golden tables, cash settlement by a receipt or payment allocated in full, reversals,
 * lodgements, statements and answers. Test code only; nothing here is exported by the package.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  allocate,
  entrySeriesFor,
  post,
  reverse,
  reverseAllocation,
  SOURCE_TYPES,
  subledgerEntriesOf,
} from '@ledgerforce/ledger';
import {
  AU_SERVICES_BINDINGS,
  approvedTables,
  parsePostings,
  toCommand,
  type GoldenJournal,
} from '@ledgerforce/ledger/golden';
import { createLedgerFixture, type LedgerFixture } from '@ledgerforce/ledger/testing';
import { basLabels, setTaxSettings, taxCodeIdOn, type GstBasis } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { answerLodgedPeriodChanges, LodgedChangeError } from '../bas-lodged-changes.ts';
import { recordLodgedBas } from '../bas-lodged-snapshot.ts';
import { recordLodgedBasStatement } from '../bas-lodged-statement.ts';
import { prepareSingleSupplyBas } from '../single-supply-bas.ts';
import { seedBillableCustomers, seedBillingCompany } from './batch-fixture.ts';

const FILE = resolve(import.meta.dirname, '../../../../../Docs/accounting/postings.md');
const tables = approvedTables(parsePostings(readFileSync(FILE, 'utf8')));
const table = (id: string): GoldenJournal => {
  const t = tables.find((x) => `${x.entryId}${x.label}` === id);
  if (!t) throw new Error(`golden ${id} not Approved`);
  return t;
};

export type Period = readonly [string, string];
const M = (m: string, e: string): Period => [`2026-${m}-01`, `2026-${m}-${e}`];
export const AUG = M('08', '31');
export const SEP = M('09', '30');
export const OCT = M('10', '31');
export const NOV = M('11', '30');

type Trx = Parameters<typeof post>[0];

export interface Co {
  readonly f: LedgerFixture;
  readonly acme: string;
  readonly owner: string;
  readonly basis: GstBasis;
  revisions: number;
}

/** One test database for every company of a test file; close with `closeAll`. */
export function lodgedCompanies(prefix: string) {
  const all: Co[] = [];
  let tdb: LedgerFixture['tdb'] | undefined;
  let n = 10;
  return {
    async company(basis: GstBasis): Promise<Co> {
      const f = await createLedgerFixture(
        `${prefix}${String(n++).padStart(4, '0')}`,
        tdb ? { tdb } : {},
      );
      tdb ??= f.tdb;
      const profiles = await seedBillingCompany(f);
      const [acme = ''] = await seedBillableCustomers(f, profiles, {
        count: 1,
        prefix: 'Acme',
        billDate: '2026-07-01',
      });
      const owner = await f.addUser('owner');
      await f.inTenant(async (trx) => {
        const series = [...new Set(Object.keys(SOURCE_TYPES).map((s) => entrySeriesFor(s)))];
        for (const [i, code] of series.entries()) {
          await trx
            .insertInto('app.number_series')
            .values({ company_id: f.companyId, code, prefix: `C${String(i)}-` })
            .onConflict((oc) => oc.doNothing())
            .execute();
        }
        await setTaxSettings(trx, {
          companyId: f.companyId,
          effectiveFrom: '2026-07-01',
          gstBasis: basis,
          basFrequency: 'monthly',
        });
      });
      const c: Co = { f, acme, owner, basis, revisions: 0 };
      all.push(c);
      return c;
    },
    async closeAll() {
      for (const c of all.reverse()) await c.f.close();
    },
  };
}

/** A golden journal posted through the engine on `date`. */
export async function golden(c: Co, id: string, date: string, trx0?: Trx): Promise<string> {
  const t = table(id);
  const run = async (trx: Trx) => {
    const command = toCommand(t, {
      companyId: c.f.companyId,
      entryDate: date,
      idempotencyKey: randomUUID(),
      account: (binding) => {
        const b = AU_SERVICES_BINDINGS[binding];
        if (!b) throw new Error(`${id}: unresolved ${binding}`);
        return 'role' in b ? { role: b.role } : { id: c.f.acct[b.code] ?? `missing ${b.code}` };
      },
      party: () => c.acme,
    });
    const lines = [];
    for (const [i, l] of command.lines.entries()) {
      const g = t.lines[i];
      const taxCodeId = g?.taxCode
        ? await taxCodeIdOn(trx, c.f.companyId, g.taxCode, date)
        : undefined;
      if (g?.taxCode && !taxCodeId) throw new Error(`${id}: tax code ${g.taxCode} not seeded`);
      lines.push({
        ...l,
        ...(taxCodeId ? { taxCodeId } : {}),
        ...(g?.taxAmount ? { taxAmount: g.taxAmount } : {}),
      });
    }
    return (await post(trx, { ...command, lines })).entryId;
  };
  return trx0 ? run(trx0) : c.f.inTenant(run);
}

/** The document's gross, settled in full on `date` by a receipt (sale) or a payment (bill). */
export async function settle(c: Co, docEntryId: string, sale: boolean, date: string) {
  return c.f.inTenant(async (trx) => {
    const [doc] = await subledgerEntriesOf(trx, docEntryId);
    if (!doc) throw new Error('no open item');
    const amount = new Decimal(doc.originalAmount).abs().toString();
    const control = { account: { role: sale ? 'AR_CONTROL' : 'AP_CONTROL' }, partyId: c.acme };
    const bank = { account: { id: c.f.acct['1010'] ?? '' } };
    const e = await post(trx, {
      companyId: c.f.companyId,
      idempotencyKey: randomUUID(),
      entryDate: date,
      sourceType: sale ? 'ar_receipt' : 'ap_payment',
      lines: sale
        ? [
            { ...control, credit: amount },
            { ...bank, debit: amount },
          ]
        : [
            { ...control, debit: amount },
            { ...bank, credit: amount },
          ],
    } as never);
    const [item] = await subledgerEntriesOf(trx, e.entryId);
    return (
      await allocate(trx, {
        companyId: c.f.companyId,
        idempotencyKey: randomUUID(),
        fromEntryId: item?.id ?? '',
        toEntryId: doc.id,
        amount,
        allocationDate: date,
      })
    ).allocationId;
  });
}

export const unapply = (c: Co, allocationId: string, date: string) =>
  c.f.inTenant((trx) =>
    reverseAllocation(trx, {
      companyId: c.f.companyId,
      idempotencyKey: randomUUID(),
      allocationId,
      allocationDate: date,
    }),
  );

export const reverseEntry = (c: Co, entryId: string, date: string) =>
  c.f.inTenant((trx) =>
    reverse(trx, {
      companyId: c.f.companyId,
      entryId,
      idempotencyKey: randomUUID(),
      entryDate: date,
    }),
  );

/**
 * A change to August: a sale (GP-001, GST 125.00) or a bill (GP-008, GST 250.00) dated 10 Aug; on
 * the cash basis also settled in full on 15 Aug. Returns the change's key and how to reverse it.
 */
export async function augustChange(c: Co, sale: boolean) {
  const entry = await golden(c, sale ? 'GP-001' : 'GP-008', '2026-08-10');
  if (c.basis === 'accrual') {
    return {
      key: `entry:${entry}`,
      entry,
      reverse: async () => `entry:${(await reverseEntry(c, entry, '2026-08-30')).entryId}`,
    };
  }
  const allocation = await settle(c, entry, sale, '2026-08-15');
  return {
    key: `allocation:${allocation}`,
    entry,
    reverse: async () => `allocation:${(await unapply(c, allocation, '2026-08-30')).allocationId}`,
  };
}

export const prepare = (c: Co, [from, to]: Period) =>
  c.f.inTenant((trx) => prepareSingleSupplyBas(trx, { companyId: c.f.companyId, from, to }));

export const lodge = async (c: Co, [from, to]: Period, lodgedOn: string) =>
  (
    await c.f.inTenant((trx) =>
      recordLodgedBas(trx, { companyId: c.f.companyId, from, to, lodgedOn, recordedBy: c.owner }),
    )
  ).lodgement.lodgementId;

export const answer = (
  c: Co,
  lodgementId: string,
  a: {
    keys: readonly string[];
    answer: 'included_later' | 'revised';
    later?: Period;
    statementId?: string;
  },
) =>
  c.f.inTenant((trx) =>
    answerLodgedPeriodChanges(trx, {
      companyId: c.f.companyId,
      lodgementId,
      keys: a.keys,
      answer: a.answer,
      ...(a.later ? { laterFrom: a.later[0], laterTo: a.later[1] } : {}),
      ...(a.statementId ? { statementId: a.statementId } : {}),
      reason: 'Agreed with the BAS agent',
      answeredBy: c.owner,
    }),
  );

/** The labels as a statement takes them (two decimals). */
export const asEntered = (l: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(l).map(([k, v]) => [k, new Decimal(v).toDecimalPlaces(2).toString()]),
  );

/** An entered statement (labels as lodged) or a revision of the lodged BAS. */
export async function statement(
  c: Co,
  lodgementId: string,
  kind: 'entered' | 'revision',
  labels: Readonly<Record<string, string>>,
  extra: Record<string, unknown> = {},
) {
  c.revisions += 1;
  const day = String(c.revisions).padStart(2, '0');
  const r = await c.f.inTenant((trx) =>
    recordLodgedBasStatement(trx, {
      companyId: c.f.companyId,
      lodgementId,
      kind,
      labels: asEntered(labels),
      claimed: [],
      checked: [],
      reason: kind === 'entered' ? 'As lodged' : 'Revised with the ATO',
      recordedBy: c.owner,
      ...(kind === 'revision' ? { revisedOn: `2026-12-${day}`, lodgedWithAto: true } : {}),
      ...extra,
    } as never),
  );
  return r.statementId ?? '';
}

/** The refusal code of a lodged-change call, or OK. */
export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (e) {
    if (e instanceof LodgedChangeError) return e.code;
    throw e;
  }
}

/** GST payable (1A less 1B) of the ledger for a period today, from the label query. */
export const ledgerGst = async (c: Co, [from, to]: Period) => {
  const l = await c.f.inTenant((trx) =>
    basLabels(trx, { companyId: c.f.companyId, basis: c.basis, from, to }),
  );
  return new Decimal(l['1A']).minus(l['1B']);
};
