/**
 * Golden-posting runner support (T-0031, SS-PLAT-12, design §10.8 gate 4).
 *
 * Parses Docs/accounting/postings.md into journal tables and turns each into a raw posting
 * command. Only Approved entries are used; a file that still contains a Draft entry is refused,
 * because a Draft expectation is not yet the owner's (Docs/accounting/AGENTS.md). Accounts in
 * the golden file are bindings (system role, tax account, bank, product profile, setting, or a
 * named expense/asset account), never codes; AU_SERVICES_BINDINGS resolves them onto the AU
 * services SMB chart template for the engine replay.
 *
 * Amounts stay decimal strings end to end (no floating point on money, AGENTS.md §4).
 */
import type { AccountRef, PostingCommand, PostingLineInput } from '../posting-command.ts';
import { sourceClassOf, storedSourceType } from '../period-matrix.ts';

export type GoldenStatus = 'approved' | 'superseded' | 'draft';

export interface GoldenLine {
  /** Binding as written in the Account column, without any parenthetical note. */
  readonly binding: string;
  /** Illustrative reference code from the golden file (never used to resolve accounts). */
  readonly ref: string;
  /** Plain decimal strings; "0" for the empty side. */
  readonly debit: string;
  readonly credit: string;
  readonly taxCode: string | null;
  /** Absolute tax amount shown on the line, if any (the side carries the sign). */
  readonly taxAmount: string | null;
  /** Party short name (Acme, Supplier, Stripe, ATO) or null. */
  readonly party: string | null;
}

export interface GoldenTable {
  readonly lines: readonly GoldenLine[];
  readonly total: string;
}

export interface GoldenEntry {
  readonly id: string;
  readonly title: string;
  readonly status: GoldenStatus;
  readonly supersededBy: string | null;
  /** Golden source types in the order the entry names them. */
  readonly sourceTypes: readonly string[];
  /** A reversal's original (`reversal_of_id = GP-NNN entry` in the source-type note), else null. */
  readonly reversalOf: string | null;
  readonly tables: readonly GoldenTable[];
}

/** One journal to replay: an Approved entry's table with its source type. */
export interface GoldenJournal extends GoldenTable {
  readonly entryId: string;
  /** '' for a single-table entry, else 'a', 'b', 'c' in table order. */
  readonly label: string;
  readonly sourceType: string;
  /**
   * For a reversal table: the entry whose (first non-reversal) journal it reverses, replayed
   * through reverse(); null for every other table, even in an entry that also holds a reversal.
   */
  readonly reversalOf: string | null;
}

export class GoldenDraftError extends Error {
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super(`golden postings still Draft (owner approval required): ${ids.join(', ')}`);
    this.ids = ids;
    this.name = 'GoldenDraftError';
  }
}

/** Per-table source types where an entry names fewer types than it has tables. */
const TABLE_SOURCE_TYPES: Readonly<Record<string, readonly string[]>> = {
  // 21a advance tax invoice, 21b receipt, 21c revenue recognised on completion.
  'GP-021': ['ar.invoice', 'ar.receipt', 'revrec.release'],
  // A rule-generated deposit invoice (design §4.5) posts as an AR invoice; the rule id and
  // version are entry metadata, not a source type.
  'GP-014': ['ar.invoice'],
};

const ENTRY_RE = /^## (GP-\d{3}) — (.*)$/;
const TABLE_HEADER_RE = /^\|\s*#\s*\|\s*Account\s*\|\s*Ref\s*\|\s*Debit\s*\|\s*Credit\s*\|/;

function plain(cell: string): string {
  const s = cell.replace(/\*\*/g, '').replace(/,/g, '').trim();
  return s === '' ? '0' : s;
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function parseLine(row: string): GoldenLine {
  const [, account = '', ref = '', debit = '', credit = '', tax = '', party = ''] = cells(row);
  const binding = account.replace(/\s*\(.*\)\s*$/, '').trim();
  const taxCode = tax === '—' || tax === '' ? null : (tax.split(/\s|\(/)[0] ?? null);
  const m = /\(tax\s+[−-]?([\d,]+\.\d+)/.exec(tax);
  return {
    binding,
    ref,
    debit: plain(debit),
    credit: plain(credit),
    taxCode,
    taxAmount: m?.[1] ? m[1].replace(/,/g, '') : null,
    party: party === '—' || party === '' ? null : party,
  };
}

/** Parse every `## GP-NNN` entry and its journal tables. */
export function parsePostings(markdown: string): GoldenEntry[] {
  const raw: {
    id: string;
    title: string;
    body: string[];
  }[] = [];
  for (const line of markdown.split('\n')) {
    const m = ENTRY_RE.exec(line);
    if (m?.[1]) raw.push({ id: m[1], title: m[2] ?? '', body: [] });
    else if (/^## /.test(line)) raw.push({ id: '', title: line, body: [] });
    else raw.at(-1)?.body.push(line);
  }
  const entries: GoldenEntry[] = [];
  const tablesById = new Map<string, GoldenTable[]>();
  for (const r of raw.filter((x) => x.id)) {
    const text = r.body.join('\n');
    const statusLine = r.body.find((l) => /\*\*Status:/.test(l)) ?? '';
    const sup = /Superseded by (GP-\d{3})/.exec(statusLine);
    const status: GoldenStatus = sup
      ? 'superseded'
      : /\*\*Status:\s*Approved/.test(statusLine)
        ? 'approved'
        : 'draft';
    const stSeg = /Source type:\s*(.*?)(?:\s+·\s+|$)/m.exec(text)?.[1] ?? '';
    const sourceTypes = [...stSeg.matchAll(/`([^`]+)`/g)].map((x) => x[1] ?? '');
    const tables: GoldenTable[] = [];
    let current: GoldenLine[] | null = null;
    for (const line of r.body) {
      if (TABLE_HEADER_RE.test(line)) current = [];
      else if (current && /^\|\s*\|\s*\*\*Total\*\*/.test(line)) {
        const c = cells(line);
        tables.push({ lines: current, total: plain(c[3] ?? '') });
        current = null;
      } else if (current && /^\|\s*\d+\s*\|/.test(line)) current.push(parseLine(line));
    }
    tablesById.set(r.id, tables);
    entries.push({
      id: r.id,
      title: r.title,
      status,
      supersededBy: sup?.[1] ?? null,
      sourceTypes,
      reversalOf: /reversal_of_id = (GP-\d{3})/.exec(text)?.[1] ?? null,
      tables,
    });
  }
  // Approved predecessors are immutable. A successor can retire the whole entry with an
  // explicit bold declaration; prose about correcting part of an entry is not sufficient.
  const successors = new Map<string, string>();
  for (const [index, entry] of entries.entries()) {
    if (entry.status !== 'approved') continue;
    const body = raw.find((r) => r.id === entry.id)?.body.join('\n') ?? '';
    for (const match of body.matchAll(
      /\*\*Supersedes (GP-\d{3})(?: for current implementation:?)?\*\*/g,
    )) {
      const predecessorId = match[1] ?? '';
      const predecessor = entries.slice(0, index).find((e) => e.id === predecessorId);
      if (!predecessor || predecessor.status === 'draft') {
        throw new Error(`${entry.id} must supersede an earlier approved entry: ${predecessorId}`);
      }
      const existing = successors.get(predecessorId) ?? predecessor.supersededBy;
      if (existing && existing !== entry.id) {
        throw new Error(`Conflicting successors for ${predecessorId}: ${existing}, ${entry.id}`);
      }
      successors.set(predecessorId, entry.id);
    }
  }
  // An entry whose journal is "identical to GP-NNN" replays that entry's table(s).
  return entries.map((e) => {
    const successor = successors.get(e.id);
    const effective: GoldenEntry = successor
      ? { ...e, status: 'superseded', supersededBy: successor }
      : e;
    if (e.tables.length > 0) return effective;
    const body = raw.find((r) => r.id === e.id)?.body.join('\n') ?? '';
    const same = /identical to (GP-\d{3})/.exec(body)?.[1];
    return same ? { ...effective, tables: tablesById.get(same) ?? [] } : effective;
  });
}

const isReversalType = (t: string | undefined) =>
  sourceClassOf(storedSourceType(t ?? '')) === 'reversal';

/** Per-table source types of an entry (as approvedTables assigns them). */
const tableTypes = (e: GoldenEntry) => {
  const types = TABLE_SOURCE_TYPES[e.id] ?? e.sourceTypes;
  return e.tables.map((_, i) => (types.length === e.tables.length ? types[i] : types[0]));
};

/**
 * T-0229 review r13 L6: a `reversal_of_id = GP-NNN` declaration is never silently ignored. The
 * declaring entry must hold at least one reversal-class table, and the original it names must
 * have exactly one non-reversal table (the journal replayReversal posts and reverses).
 */
export function checkReversalDeclarations(entries: readonly GoldenEntry[]): void {
  for (const e of entries.filter((x) => x.reversalOf && x.status === 'approved')) {
    if (!tableTypes(e).some(isReversalType)) {
      throw new Error(
        `${e.id} declares reversal_of_id = ${String(e.reversalOf)} but has no reversal table`,
      );
    }
    const original = entries.find((x) => x.id === e.reversalOf);
    const plainTables = original
      ? tableTypes(original).filter((t) => !isReversalType(t)).length
      : 0;
    if (plainTables !== 1) {
      throw new Error(
        `${e.id} reverses ${String(e.reversalOf)}, which has ${String(plainTables)} non-reversal tables (exactly one is needed)`,
      );
    }
  }
}

/** Approved journals, one per table. Refuses any Draft entry; skips superseded ones. */
export function approvedTables(entries: readonly GoldenEntry[]): GoldenJournal[] {
  const drafts = entries.filter((e) => e.status === 'draft').map((e) => e.id);
  if (drafts.length > 0) throw new GoldenDraftError(drafts);
  checkReversalDeclarations(entries);
  const out: GoldenJournal[] = [];
  for (const e of entries.filter((x) => x.status === 'approved')) {
    const types = TABLE_SOURCE_TYPES[e.id] ?? e.sourceTypes;
    e.tables.forEach((t, i) => {
      const sourceType = types.length === e.tables.length ? types[i] : types[0];
      out.push({
        ...t,
        entryId: e.id,
        label: e.tables.length > 1 ? String.fromCharCode(97 + i) : '',
        sourceType: sourceType ?? '',
        // Only a reversal table reverses (GP-053 holds its original 53a and its reversal 53b).
        reversalOf:
          e.reversalOf && sourceClassOf(storedSourceType(sourceType ?? '')) === 'reversal'
            ? e.reversalOf
            : null,
      });
    });
  }
  return out;
}

export interface CommandContext {
  readonly companyId: string;
  readonly entryDate: string;
  readonly idempotencyKey?: string;
  readonly account: (binding: string) => AccountRef;
  readonly party: (name: string) => string;
}

/** The raw posting command for a golden journal (tax amounts are left to the tax engine). */
export function toCommand(t: GoldenJournal, ctx: CommandContext): PostingCommand {
  const lines: PostingLineInput[] = t.lines.map((l) => ({
    account: ctx.account(l.binding),
    ...(l.debit !== '0' ? { debit: l.debit } : { credit: l.credit }),
    ...(l.party ? { partyId: ctx.party(l.party) } : {}),
  }));
  return {
    companyId: ctx.companyId,
    idempotencyKey: ctx.idempotencyKey ?? `golden:${t.entryId}${t.label}`,
    entryDate: ctx.entryDate,
    sourceType: storedSourceType(t.sourceType),
    memo: `${t.entryId}${t.label}`,
    lines,
  };
}

/**
 * Golden bindings → AU services SMB template (packages/modules/gl templates). `role` resolves
 * through the company's system-role binding; `code` names a template account; null means the
 * template has no account for it yet.
 */
export const AU_SERVICES_BINDINGS: Readonly<
  Record<string, { readonly role: string } | { readonly code: string } | null>
> = {
  'system:AR_CONTROL': { role: 'AR_CONTROL' },
  'system:AP_CONTROL': { role: 'AP_CONTROL' },
  'system:UNDEPOSITED_FUNDS': { role: 'UNDEPOSITED_FUNDS' },
  'system:CUSTOMER_PREPAYMENTS': { role: 'CUSTOMER_PREPAYMENTS' },
  'system:GST_ATTRIBUTED_UNBILLED': { role: 'GST_ATTRIBUTED_UNBILLED' },
  'system:DEFERRED_REVENUE': { role: 'DEFERRED_REVENUE' },
  'system:ROUNDING': { role: 'ROUNDING' },
  'system:WAGES_PAYABLE': { role: 'WAGES_PAYABLE' },
  'system:PAYG_WITHHOLDING': { role: 'PAYG_WITHHOLDING' },
  'system:SUPER_PAYABLE': { role: 'SUPER_PAYABLE' },
  'tax:GST.collected': { role: 'GST_COLLECTED' },
  'tax:GST.paid': { role: 'GST_PAID' },
  'bank:OPERATING': { code: '1010' },
  'setting:stripe.clearing_account': { code: '1210' },
  'setting:stripe.fee_account': { code: '6120' },
  'setting:ar.bad_debt_account': { code: '6500' },
  'setting:payroll.wages_expense': { code: '6400' },
  'setting:payroll.super_expense': { code: '6410' },
  'product:PROFESSIONAL_SERVICES.revenue': { code: '4110' },
  'product:SUBSCRIPTION.revenue': { code: '4120' },
  'asset: Computer equipment': { code: '1500' },
  'expense: Insurance': { code: '6800' },
  // Period-end roles (design §3.2/§3.10), bound in app.account_system_role_ext (ADR-0061, T-0117).
  'system:PREPAYMENTS': { role: 'PREPAYMENTS' },
  'system:ACCUM_DEPRECIATION': { role: 'ACCUM_DEPRECIATION' },
  'system:DEPRECIATION_EXPENSE': { role: 'DEPRECIATION_EXPENSE' },
  'system:AR_ECL_ALLOWANCE': { role: 'AR_ECL_ALLOWANCE' },
  'system:ACCRUED_EXPENSES': { role: 'ACCRUED_EXPENSES' },
  'system:SGC_PAYABLE': { role: 'SGC_PAYABLE' },
  'system:PRIOR_PERIOD_ADJUSTMENTS': { role: 'PRIOR_PERIOD_ADJUSTMENTS' },
  'system:RETAINED_EARNINGS': { role: 'RETAINED_EARNINGS' },
  'setting:payroll.sgc_expense': { code: '6420' },
  'expense: Office expenses': { code: '6230' },
  'expense: Electricity': { code: '6240' },
};
