/**
 * Single-supply contract variation dated at agreement (T-0232; T-0204 AC-6 rest; ADR-0125,
 * ADR-0089; RQ-0207; golden GP-057; migration 0093; DL-1150..DL-1155).
 *
 * recordSingleSupplyVariation — records that the parties agreed on `variationDate` to vary an open
 * contract's GST-exclusive total to `variedNet`. With Δ = variedNet − the current known net and δ
 * the GST on |Δ| by the company rounding rule:
 *  - accruals with the whole GST attributed (GP-040a) — posted on the variation date, so the
 *    adjustment falls in the period of agreement (s 29-20(1), review of T-0168 finding 7):
 *    increase (GP-057a, source ar_prepayment, source id the contract): Dr CUSTOMER_PREPAYMENTS
 *    uncoded Δ / Dr GST_ATTRIBUTED_UNBILLED δ / Cr CUSTOMER_PREPAYMENTS coded Δ (tax δ) /
 *    Cr GST collected δ;
 *    decrease (GP-057b, source ar_credit_note): Dr CUSTOMER_PREPAYMENTS coded |Δ| (tax −δ) /
 *    Dr GST collected δ / Cr CUSTOMER_PREPAYMENTS uncoded |Δ| / Cr GST_ATTRIBUTED_UNBILLED δ,
 *    with adjustment-note particulars also when δ is within $75 (s 29-80).
 *    Every contract line carries the contract's dimension value.
 *  - accruals with nothing attributed, or the cash basis — no journal (nothing was reported on the
 *    contract price); only the known total changes.
 * The contract's known net and attributed GST then include the variation (singleSupplyContract),
 * so receipts are limited by the varied total, the final invoice at the varied price is GP-045a
 * with the varied amounts (GP-057c/d) and a cancellation is GP-044 with N and T varied.
 *
 * Refused with nothing written: a contract that is not open (CONTRACT_NOT_OPEN); a varied total,
 * GST included, below the cash received (BELOW_CASH_RECEIVED); no change, a varied net ≤ 0 or not
 * whole cents, a reason not 1–500 characters, a date that is not a calendar date or is before the
 * contract, its last receipt or its last variation, a tax code not in force (INVALID_SINGLE_SUPPLY);
 * a basis in force that differs from the contract's (BASIS_CHANGED). The same idempotency key
 * returns the same variation. Serialised with every other contract document on the contract lock.
 */
import type { Database } from '@ledgerforce/db';
import { post, type PostingLineInput, type PostOptions } from '@ledgerforce/ledger';
import { Money } from '@ledgerforce/shared/money';
import { computeTax, taxSettingsOf } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import {
  contractAdjustmentCoding,
  SingleSupplyError,
  singleSupplyContract,
  type SingleSupplyErrorCode,
} from './single-supply.ts';
import type { FinalInvoiceAdjustmentNote } from './single-supply-final.ts';

type Trx = Transaction<Database>;

export type VariationErrorCode = SingleSupplyErrorCode | 'BELOW_CASH_RECEIVED';

const fail = (code: VariationErrorCode, message: string): never => {
  throw new SingleSupplyError(code as SingleSupplyErrorCode, message);
};

export interface ContractVariationView {
  readonly variationId: string;
  readonly contractId: string;
  readonly replayed: boolean;
  readonly variationDate: string;
  /** The known net before this variation. */
  readonly previousNet: string;
  readonly variedNet: string;
  /** Signed: + increase, − decrease. */
  readonly changeNet: string;
  /** Signed GST posted for the change; 0 when nothing is posted. */
  readonly changeTax: string;
  /** The GP-057a/b entry; null when nothing is posted (nothing attributed, cash basis). */
  readonly entryId: string | null;
  readonly reason: string;
  /** Particulars of a posted decrease (GP-057b); null otherwise. */
  readonly adjustmentNote: FinalInvoiceAdjustmentNote | null;
}

/** GST decrease at or under which an adjustment note is not required (s 29-80). */
const ADJUSTMENT_NOTE_THRESHOLD = new Decimal(75);
const AMOUNT_RE = /^\d{1,15}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const numeric = (d: Decimal | string) => Money.of(d, 'XXX').toNumericString();
const isDate = (d: string) => {
  if (!DATE_RE.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
};

async function lockContract(trx: Trx, contractId: string): Promise<void> {
  // Same key as receipts, the final invoice and the cancellation.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lf.single-supply:' + contractId}, 0))`.execute(
    trx,
  );
}

export async function recordSingleSupplyVariation(
  trx: Trx,
  c: {
    companyId: string;
    contractId: string;
    /** YYYY-MM-DD: the date the parties agreed the variation (the adjustment event). */
    variationDate: string;
    /** The varied GST-exclusive total of the contract, > 0, ≤ 2 decimals. */
    variedNet: string;
    /** 1–500 characters: why the price changed (the adjustment-note reason of a decrease). */
    reason: string;
    idempotencyKey: string;
    createdBy?: string;
  },
  opts: PostOptions = {},
): Promise<ContractVariationView> {
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.contractId)) fail('UNKNOWN_CONTRACT', `contract ${c.contractId} not found`);
  const contractId = c.contractId.toLowerCase();
  await lockContract(trx, contractId);
  const existing = await trx
    .selectFrom('app.single_supply_variation')
    .select('id')
    .where('company_id', '=', companyId)
    .where('idempotency_key', '=', c.idempotencyKey)
    .executeTakeFirst();
  if (existing) return variationOf(trx, companyId, existing.id, true);

  const k = await singleSupplyContract(trx, companyId, contractId);
  if (k.status !== 'open') fail('CONTRACT_NOT_OPEN', `contract ${k.reference} is ${k.status}`);
  if (!AMOUNT_RE.test(c.variedNet) || !new Decimal(c.variedNet).gt(0)) {
    fail('INVALID_SINGLE_SUPPLY', 'the varied total must be > 0 with ≤ 2 decimals');
  }
  const reason = c.reason.trim();
  if (reason.length < 1 || reason.length > 500) {
    fail('INVALID_SINGLE_SUPPLY', 'the reason for the variation is 1–500 characters');
  }
  if (!isDate(c.variationDate)) fail('INVALID_SINGLE_SUPPLY', 'variation date is YYYY-MM-DD');
  const lastReceipt = (
    await sql<{ d: string | null }>`
      SELECT to_char(max(receipt_date), 'YYYY-MM-DD') AS d FROM app.single_supply_receipt
       WHERE company_id = ${companyId}::uuid AND contract_id = ${contractId}::uuid`.execute(trx)
  ).rows[0]?.d;
  const after = [k.contractDate, lastReceipt ?? '', k.lastVariationDate ?? ''].reduce((a, b) =>
    b > a ? b : a,
  );
  if (c.variationDate < after) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the variation is dated on or after the contract (${k.contractDate}), its last receipt (${String(lastReceipt)}) and its last variation (${String(k.lastVariationDate)})`,
    );
  }
  const variedNet = new Decimal(c.variedNet);
  const previousNet = new Decimal(k.knownNet);
  const delta = variedNet.minus(previousNet);
  if (delta.isZero()) {
    fail('INVALID_SINGLE_SUPPLY', `no change: ${k.reference} is already ${numeric(variedNet)}`);
  }
  const settings = await taxSettingsOf(trx, companyId, c.variationDate);
  if (settings?.gstBasis !== k.gstBasis) {
    fail(
      'BASIS_CHANGED',
      `contract ${k.reference} is on the ${k.gstBasis} basis; the basis in force on ${c.variationDate} is ${String(settings?.gstBasis)}`,
    );
  }
  const code = (
    await sql<{ rate: string }>`
      SELECT rate::text FROM app.tax_code
       WHERE company_id = ${companyId}::uuid AND id = ${k.taxCodeId}::uuid AND status = 'active'
         AND effective_from <= ${c.variationDate}::date
         AND (effective_to IS NULL OR effective_to >= ${c.variationDate}::date)`.execute(trx)
  ).rows[0];
  if (!code) {
    return fail(
      'INVALID_SINGLE_SUPPLY',
      `the contract's tax code is not in force on ${c.variationDate}`,
    );
  }
  const rounding = (
    await trx
      .selectFrom('app.company')
      .select('tax_rounding')
      .where('id', '=', companyId)
      .executeTakeFirstOrThrow()
  ).tax_rounding;
  const gstOn = (amount: Decimal) =>
    new Decimal(
      computeTax({
        pricing: 'exclusive',
        rounding,
        lines: [{ amount: amount.toString(), rate: new Decimal(code.rate).toString() }],
      }).tax,
    );
  const attributed = k.gstBasis === 'accrual' && k.attributedTax !== null;
  const deltaTaxAbs = gstOn(delta.abs());
  // The varied total GST included: fixed GST ± the change's GST once attributed, else the GST on
  // the varied total by the company rule (what the first receipt or the final invoice will use).
  const variedGross = attributed
    ? variedNet
        .plus(k.attributedTax ?? '0')
        .plus(delta.isNegative() ? deltaTaxAbs.neg() : deltaTaxAbs)
    : variedNet.plus(gstOn(variedNet));
  if (variedGross.lt(k.receivedGross)) {
    fail(
      'BELOW_CASH_RECEIVED',
      `the varied total (${numeric(variedGross)}) is below the ${numeric(k.receivedGross)} already received on ${k.reference}; no golden covers the credit and refund of the difference yet`,
    );
  }

  let entryId: string | null = null;
  let changeTax = new Decimal(0);
  if (attributed) {
    changeTax = delta.isNegative() ? deltaTaxAbs.neg() : deltaTaxAbs;
    const onContract = { partyId: k.partyId, dimensions: [k.dimensionValueId] };
    const prepay = { role: 'CUSTOMER_PREPAYMENTS' };
    const unbilled = { role: 'GST_ATTRIBUTED_UNBILLED' };
    const gst = { role: 'GST_COLLECTED' };
    const net = numeric(delta.abs());
    const tax = numeric(deltaTaxAbs);
    // credit_note_bas (ADR-0124, GP-058d): a change of GST attributed in an earlier BAS period
    // is coded GST-ADJ (base and GST collected lines) under ato_adjustment.
    const adj = deltaTaxAbs.isZero()
      ? null
      : await contractAdjustmentCoding(trx, companyId, k, c.variationDate);
    const coded = { taxCodeId: adj ?? k.taxCodeId, taxAmount: tax, ...onContract };
    const gstCoded = adj ? { taxCodeId: adj } : {};
    const withTax = (line: PostingLineInput): PostingLineInput[] =>
      deltaTaxAbs.isZero() ? [] : [line];
    const increase = delta.gt(0);
    const lines: PostingLineInput[] = increase
      ? [
          { account: prepay, debit: net, ...onContract },
          ...withTax({ account: unbilled, debit: tax, ...onContract }),
          { account: prepay, credit: net, ...coded },
          ...withTax({ account: gst, credit: tax, ...gstCoded }),
        ]
      : [
          { account: prepay, debit: net, ...coded },
          ...withTax({ account: gst, debit: tax, ...gstCoded }),
          { account: prepay, credit: net, ...onContract },
          ...withTax({ account: unbilled, credit: tax, ...onContract }),
        ];
    const posted = await post(
      trx,
      {
        companyId,
        idempotencyKey: `ar-single-supply-variation:${c.idempotencyKey}`,
        entryDate: c.variationDate,
        sourceType: increase ? 'ar_prepayment' : 'ar_credit_note',
        sourceId: contractId,
        memo: `Contract variation of single supply ${k.reference}: ${numeric(previousNet)} → ${numeric(variedNet)} (${increase ? 'GP-057a' : 'GP-057b'})`,
        ...(c.createdBy ? { createdBy: c.createdBy } : {}),
        lines,
      },
      opts,
    );
    entryId = posted.entryId;
  }
  const row = await trx
    .insertInto('app.single_supply_variation')
    .values({
      company_id: companyId,
      contract_id: contractId,
      variation_date: c.variationDate,
      varied_net: numeric(variedNet),
      change_net: numeric(delta),
      change_tax: numeric(changeTax),
      entry_id: entryId,
      reason,
      idempotency_key: c.idempotencyKey,
      created_by: c.createdBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  return variationOf(trx, companyId, row.id, false);
}

/** A recorded variation with the particulars of a posted decrease. */
export async function variationOf(
  trx: Trx,
  companyId: string,
  id: string,
  replayed = false,
): Promise<ContractVariationView> {
  const r = (
    await sql<{
      id: string;
      contract_id: string;
      variation_date: string;
      varied_net: string;
      change_net: string;
      change_tax: string;
      entry_id: string | null;
      reason: string;
    }>`
      SELECT id::text, contract_id::text, to_char(variation_date, 'YYYY-MM-DD') AS variation_date,
             varied_net::text, change_net::text, change_tax::text, entry_id::text, reason
        FROM app.single_supply_variation
       WHERE company_id = ${companyId}::uuid AND id = ${id}::uuid`.execute(trx)
  ).rows[0];
  if (!r) return fail('UNKNOWN_CONTRACT', `variation ${id} not found`);
  const k = await singleSupplyContract(trx, companyId, r.contract_id);
  const net = new Decimal(r.change_net);
  const tax = new Decimal(r.change_tax);
  return {
    variationId: r.id,
    contractId: r.contract_id,
    replayed,
    variationDate: r.variation_date,
    previousNet: numeric(new Decimal(r.varied_net).minus(net)),
    variedNet: numeric(r.varied_net),
    changeNet: numeric(net),
    changeTax: numeric(tax),
    entryId: r.entry_id,
    reason: r.reason,
    adjustmentNote:
      r.entry_id !== null && net.isNegative()
        ? {
            title: 'Adjustment note',
            reason: r.reason,
            decreaseNet: numeric(net.neg()),
            decreaseTax: numeric(tax.neg()),
            decreaseGross: numeric(net.plus(tax).neg()),
            adjusts: `GST attributed on ${k.reference} on ${k.attributionDate ?? ''}`,
            withinThreshold: tax.neg().lte(ADJUSTMENT_NOTE_THRESHOLD),
          }
        : null,
  };
}
