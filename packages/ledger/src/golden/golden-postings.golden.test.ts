/**
 * SS-PLAT-12 golden-posting runner, pure half (T-0031, design §10.8 gate 4).
 *
 * Parses Docs/accounting/postings.md, keeps Approved entries only (refuses Draft), and proves
 * every Approved journal table balances, equals its Total row and converts into a raw posting
 * command that the engine's in-memory check accepts. The database half
 * (golden-engine.db.test.ts) replays the same commands through preview() on the AU services
 * chart and compares line by line.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Money } from '@ledgerforce/shared/money';
import { describe, expect, it } from 'vitest';
import { checkCommand } from '../posting-command.ts';
import { SOURCE_TYPES, sourceClassOf, storedSourceType } from '../period-matrix.ts';
import {
  GoldenDraftError,
  approvedTables,
  checkReversalDeclarations,
  parsePostings,
  toCommand,
  type GoldenEntry,
} from './postings.ts';

const FILE = resolve(import.meta.dirname, '../../../../Docs/accounting/postings.md');
const entries: GoldenEntry[] = parsePostings(readFileSync(FILE, 'utf8'));
const byId = new Map(entries.map((e) => [e.id, e]));

const SUPERSEDED: Record<string, string> = {
  'GP-004': 'GP-027',
  'GP-007': 'GP-024',
  'GP-012': 'GP-020',
  'GP-013': 'GP-022',
  'GP-018': 'GP-023',
  'GP-035': 'GP-036',
  'GP-038': 'GP-039',
  'GP-041': 'GP-045',
  'GP-042': 'GP-044',
};
const ALL = [
  ...Array.from({ length: 37 }, (_, i) => `GP-${String(i + 1).padStart(3, '0')}`),
  'GP-038',
  'GP-039',
  'GP-040',
  'GP-041',
  'GP-042',
  'GP-043',
  'GP-044',
  'GP-045',
  'GP-053',
  'GP-057',
  'GP-058',
  'GP-059',
  'GP-060',
  'GP-061',
];

/** Source types named by Approved entries that the engine does not accept yet (emptied in T-0116). */
const PENDING_SOURCE_TYPES: string[] = [];

/** Deterministic stand-in UUIDs: the pure check validates shape, not existence. */
const fakeId = (key: string) => {
  let h = 0;
  for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `00000000-0000-4000-8000-${h.toString(16).padStart(12, '0').slice(-12)}`;
};

describe('SS-PLAT-12: Every Approved golden posting is reproduced exactly — parser and commands', () => {
  it('parses GP-001…GP-037 with their statuses; superseded entries point forward', () => {
    expect(entries.map((e) => e.id)).toEqual(ALL);
    for (const e of entries) {
      if (e.id in SUPERSEDED) {
        expect(e.status, e.id).toBe('superseded');
        expect(e.supersededBy, e.id).toBe(SUPERSEDED[e.id]);
      } else {
        expect(e.status, e.id).toBe('approved');
      }
    }
  });

  it('runs on Approved entries only and refuses a file that still has Draft entries', () => {
    const ids = new Set(approvedTables(entries).map((t) => t.entryId));
    for (const id of Object.keys(SUPERSEDED)) expect(ids.has(id), id).toBe(false);
    expect(ids.size).toBe(42); // 30 base entries + GP-037 (T-0080) + GP-039 (T-0166) + GP-040, GP-044, GP-045 (T-0168) + GP-043 (T-0126) + GP-053 (T-0229) + GP-057 (T-0232) + GP-058 (T-0283) + GP-059 (T-0301) + GP-060 (T-0292) + GP-061 (T-0402); GP-038, GP-041 and GP-042 are superseded
    const draft = parsePostings(
      '## GP-900 — x\n\n- **Status: Draft** · Source type: `manual_journal`\n\n' +
        '| # | Account | Ref | Debit | Credit | Tax code | Party |\n|---|---|---|---:|---:|---|---|\n' +
        '| 1 | system:SUSPENSE | 2900 | 1.00 | | — | — |\n| 2 | system:ROUNDING | 6900 | | 1.00 | — | — |\n' +
        '| | **Total** | | **1.00** | **1.00** | | |\n',
    );
    expect(() => approvedTables(draft)).toThrow(GoldenDraftError);
  });

  it('every Approved journal table balances and equals its Total row', () => {
    const tables = approvedTables(entries);
    expect(tables.length).toBe(65); // 36 base tables, GP-037 adds one, GP-039 adds three current journals, GP-040/044/045 add 2 + 4 + 3 (T-0168), GP-043 adds one (T-0126), GP-053 adds two (T-0229), GP-057 adds four (T-0232), GP-058 adds four (T-0283), GP-059 adds one (T-0301), GP-060 adds three (T-0292), GP-061 adds one (T-0402)
    for (const t of tables) {
      const d = t.lines.reduce((s, l) => s.add(Money.of(l.debit, 'AUD')), Money.zero('AUD'));
      const c = t.lines.reduce((s, l) => s.add(Money.of(l.credit, 'AUD')), Money.zero('AUD'));
      const label = `${t.entryId}${t.label}`;
      expect(
        d.equals(c),
        `${label} Σdebit ${d.toNumericString()} ≠ Σcredit ${c.toNumericString()}`,
      ).toBe(true);
      expect(d.equals(Money.of(t.total, 'AUD')), `${label} total`).toBe(true);
    }
  });

  it('GP-053 reverses its own 53a only: the original table is not a reversal, 53b mirrors it [T-0229]', () => {
    const t053 = approvedTables(entries).filter((t) => t.entryId === 'GP-053');
    expect(t053.map((t) => [t.label, t.sourceType, t.reversalOf])).toEqual([
      ['a', 'ar.refund', null],
      ['b', 'ledger.reversal', 'GP-053'],
    ]);
    const [a, b] = t053;
    expect(b?.lines.map((l) => [l.binding, l.credit, l.debit, l.party])).toEqual(
      a?.lines.map((l) => [l.binding, l.debit, l.credit, l.party]),
    );
  });

  it('a declared reversal_of_id needs a reversal table and an original with exactly one non-reversal table [T-0229 review r13 L6]', () => {
    expect(() => checkReversalDeclarations(entries)).not.toThrow();
    const table = (src: string) =>
      `| # | Account | Ref | Debit | Credit | Tax code | Party |\n|---|---|---|---:|---:|---|---|\n` +
      `| 1 | system:SUSPENSE | 2900 | 1.00 | | — | — |\n| 2 | system:ROUNDING | 6900 | | 1.00 | — | — |\n` +
      `| | **Total** | | **1.00** | **1.00** | | |\n${src}`;
    const entry = (id: string, st: string, tables: number) =>
      `## ${id} — x\n\n- **Status: Approved** · Source type: ${st}\n\n` +
      Array.from({ length: tables }, () => table('\n')).join('');
    // Declared, but no table of the entry is a reversal: the declaration would be ignored.
    const noReversal = parsePostings(
      entry('GP-901', '`manual_journal`', 1) +
        entry('GP-902', '`manual_journal` (reversal_of_id = GP-901 entry)', 1),
    );
    expect(() => checkReversalDeclarations(noReversal)).toThrow(/GP-902.*no reversal table/);
    // The original has two non-reversal tables: which one is reversed would be ambiguous.
    const ambiguous = parsePostings(
      entry('GP-903', '`manual_journal`', 2) +
        entry('GP-904', '`ledger.reversal` (reversal_of_id = GP-903 entry)', 1),
    );
    expect(() => checkReversalDeclarations(ambiguous)).toThrow(
      /GP-904.*GP-903.*2 non-reversal tables/,
    );
  });

  it('GP-061 undoes only the transfer leg of GP-027: Dr clearing / Cr bank, the net paid out, no fee or GST line [T-0402]', () => {
    const t061 = approvedTables(entries).filter((t) => t.entryId === 'GP-061');
    expect(t061.map((t) => [t.sourceType, t.reversalOf])).toEqual([
      ['payments.stripe.payout_failure', null],
    ]);
    expect(t061[0]?.lines.map((l) => [l.binding, l.debit, l.credit, l.party])).toEqual([
      ['setting:stripe.clearing_account', '1351.32', '0', null],
      ['bank:OPERATING', '0', '1351.32', null],
    ]);
    // The amount is GP-027's bank debit (the net paid out), not its gross or fees.
    const bank027 = approvedTables(entries)
      .find((t) => t.entryId === 'GP-027')
      ?.lines.find((l) => l.binding === 'bank:OPERATING');
    expect(bank027?.debit).toBe('1351.32');
    expect(sourceClassOf(storedSourceType('payments.stripe.payout_failure'))).toBe('payout');
  });

  it('GP-027 reuses the journal of GP-004 (identical lines, new evidence status)', () => {
    const t027 = approvedTables(entries).filter((t) => t.entryId === 'GP-027');
    expect(t027).toHaveLength(1);
    expect(t027[0]?.lines).toEqual(byId.get('GP-004')?.tables[0]?.lines);
  });

  it('every table becomes a raw command the engine check accepts (known source types)', () => {
    const pending = new Set<string>();
    const reversals = new Set<string>();
    for (const t of approvedTables(entries)) {
      if (!Object.hasOwn(SOURCE_TYPES, storedSourceType(t.sourceType))) {
        pending.add(t.sourceType);
        continue;
      }
      // Reversals are produced by the reversal API from the original entry, never as raw lines.
      if (sourceClassOf(storedSourceType(t.sourceType)) === 'reversal') {
        reversals.add(t.entryId);
        continue;
      }
      const command = toCommand(t, {
        companyId: fakeId('company'),
        entryDate: '2026-11-15',
        account: (binding) => ({ id: fakeId(binding) }),
        party: (name) => fakeId(`party:${name}`),
      });
      const checked = checkCommand(command);
      expect(checked.lines, `${t.entryId}${t.label}`).toHaveLength(t.lines.length);
      expect(
        Money.of(checked.total, 'AUD').equals(Money.of(t.total, 'AUD')),
        `${t.entryId}${t.label}`,
      ).toBe(true);
    }
    expect([...pending].sort()).toEqual(PENDING_SOURCE_TYPES);
    expect([...reversals]).toEqual(['GP-019', 'GP-053']);
  });
});
