/**
 * Single-supply contract variation dated at agreement (T-0232; T-0204 AC-6 rest; ADR-0125,
 * ADR-0089; RQ-0207; golden GP-057; migration 0092 — DL-1363; DL-1150..DL-1155; T-0292 follow-ups:
 * ADR-0125 amendment A1, RQ-0222, golden GP-060, DL-1360..DL-1362).
 *
 * recordSingleSupplyVariation — records that the parties agreed on `variationDate` to vary an open
 * contract's GST-exclusive total to `variedNet`. With Δ = variedNet − the current known net, T the
 * GST attributed so far and δ = round(rate × variedNet) − T by the company rounding rule (the
 * corrected GST minus the GST attributed, DL-1361, GP-060; never against the sign of Δ):
 *  - accruals with the whole GST attributed (GP-040a) — posted on the variation date, so the
 *    adjustment falls in the period of agreement (s 29-20(1), review of T-0168 finding 7):
 *    increase (GP-057a, source ar_prepayment, source id the contract): Dr CUSTOMER_PREPAYMENTS
 *    uncoded Δ / Dr GST_ATTRIBUTED_UNBILLED δ / Cr CUSTOMER_PREPAYMENTS coded Δ (tax δ) /
 *    Cr GST collected δ;
 *    decrease (GP-057b, source ar_credit_note): Dr CUSTOMER_PREPAYMENTS coded |Δ| (tax −δ) /
 *    Dr GST collected δ / Cr CUSTOMER_PREPAYMENTS uncoded |Δ| / Cr GST_ATTRIBUTED_UNBILLED δ,
 *    with adjustment-note particulars also when δ is within $75 (s 29-80).
 *    When δ is 0.00 only the two CUSTOMER_PREPAYMENTS lines post (GP-060b). Every contract line
 *    carries the contract's dimension value; every line has a "Contract variation: …" memo.
 *  - accruals with nothing attributed, or the cash basis — no journal (nothing was reported on the
 *    contract price); only the known total changes.
 * The contract's known net and attributed GST then include the variation (singleSupplyContract),
 * so receipts are limited by the varied total, the final invoice at the varied price is GP-045a
 * with the varied amounts (GP-057c/d) and a cancellation is GP-044 with N and T varied.
 *
 * Refused with nothing written: a contract that is not open (CONTRACT_NOT_OPEN); a varied total,
 * GST included, below the cash received (BELOW_CASH_RECEIVED); no change, a varied net ≤ 0 or not
 * whole cents, a reason not 1–500 characters, a date that is not a calendar date or is before the
 * contract or before its last variation (DL-1406), a date before the attribution of an attributed
 * contract (DL-1360, DL-1407: the attribution does not include it), a tax code not in force
 * (INVALID_SINGLE_SUPPLY); a change that cannot correct a drifted attributed GST (GST_DRIFT,
 * DL-1414);
 * a basis in force that differs from the contract's (BASIS_CHANGED). The same idempotency key
 * returns the same variation. Serialised with every other contract document on the contract lock.
 */
import type { Database } from '@ledgerforce/db';
import {
  commandPostingDate,
  post,
  type PostingLineInput,
  type PostOptions,
} from '@ledgerforce/ledger';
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
import { changeGst } from './single-supply-change-gst.ts';
import type { FinalInvoiceAdjustmentNote } from './single-supply-final.ts';

type Trx = Transaction<Database>;

export type VariationErrorCode = SingleSupplyErrorCode | 'BELOW_CASH_RECEIVED' | 'GST_DRIFT';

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
  if (c.variationDate < k.contractDate) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the variation is dated on or after the contract (${k.contractDate})`,
    );
  }
  // DL-1406 (review of T-0292 B1): the varied net is absolute, so a variation dated before the
  // last one would rebase on a price agreed later; every document's figures are the contract's
  // figures as at its own date.
  if (k.lastVariationDate && c.variationDate < k.lastVariationDate) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the variation is dated on or after the last variation of ${k.reference} (${k.lastVariationDate})`,
    );
  }
  const attributed = k.gstBasis === 'accrual' && k.attributedTax !== null;
  // DL-1360/DL-1407: the attribution in force excludes a price agreed before it, so a variation
  // dated before the attribution date is refused; the message names the remedy and its dead ends.
  if (attributed && k.attributionDate && c.variationDate < k.attributionDate) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the variation is dated before the GST attribution of ${k.reference} on ${k.attributionDate}; the attribution does not include it. To record it on its date, reverse the contract's receipts back to the attributing one (last in, first out), record the variation, then record the receipts again. That is not possible when the attribution's period is locked (PERIOD_LOCKED) or a variation has been posted since (VARIATION_AFTER_ATTRIBUTION); posting it as a correction at the attribution date is not built yet (T-0351)`,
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
  const rate = new Decimal(code.rate).toString();
  const gstOn = (amount: Decimal) =>
    new Decimal(
      computeTax({ pricing: 'exclusive', rounding, lines: [{ amount: amount.toString(), rate }] })
        .tax,
    );
  // DL-1361 (GP-060): the change's GST is the corrected GST on the varied total minus the GST
  // attributed so far, so the contract's GST is always the GST on its current total.
  const change = attributed
    ? changeGst({
        rounding,
        rate,
        variedNet,
        attributedTax: new Decimal(k.attributedTax ?? '0'),
        delta,
      })
    : { tax: new Decimal(0), residue: new Decimal(0) };
  // DL-1414 (review m1): a residue exists only for an attributed GST that drifted under the
  // superseded per-change rule; it is refused, never left behind silently.
  if (!change.residue.isZero()) {
    fail(
      'GST_DRIFT',
      `contract ${k.reference} has GST ${numeric(k.attributedTax ?? '0')} attributed while the GST on ${numeric(variedNet)} is ${numeric(new Decimal(k.attributedTax ?? '0').plus(change.tax).plus(change.residue))}; the ${numeric(change.residue)} difference is a legacy data defect (GST attributed under the superseded per-change rule), not a price change. Do not record a variation to correct it: a variation must reflect a price agreed with the customer. The contract is listed under gstDrift in BAS preparation; its GST correction is follow-up T-0375 (DL-1417)`,
    );
  }
  const signedTax = change.tax;
  const deltaTaxAbs = signedTax.abs();
  // The varied total GST included: fixed GST plus the change's GST once attributed, else the GST
  // on the varied total by the company rule (what the first receipt or the final invoice will use).
  const variedGross = attributed
    ? variedNet.plus(k.attributedTax ?? '0').plus(signedTax)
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
    changeTax = signedTax;
    const onContract = { partyId: k.partyId, dimensions: [k.dimensionValueId] };
    const prepay = { role: 'CUSTOMER_PREPAYMENTS' };
    const unbilled = { role: 'GST_ATTRIBUTED_UNBILLED' };
    const gst = { role: 'GST_COLLECTED' };
    const net = numeric(delta.abs());
    const tax = numeric(deltaTaxAbs);
    // credit_note_bas (ADR-0124, GP-058d): a change of GST attributed in an earlier BAS period
    // is coded GST-ADJ (base and GST collected lines) under ato_adjustment.
    // DL-1408 (review M2): the engine may move the entry to the first open date
    // (post_to_first_open_date_with_note); the coding is decided by the date it posts on.
    // DL-1430: the same date fields as the post() command below (commandPostingDate).
    const at = {
      companyId,
      entryDate: c.variationDate,
      sourceType: delta.gt(0) ? 'ar_prepayment' : 'ar_credit_note',
    } as const;
    const postingDate = (await commandPostingDate(trx, at)).entryDate;
    const adj = deltaTaxAbs.isZero()
      ? null
      : await contractAdjustmentCoding(trx, companyId, k, postingDate);
    const coded = { taxCodeId: adj ?? k.taxCodeId, taxAmount: tax, ...onContract };
    const gstCoded = adj ? { taxCodeId: adj } : {};
    const withTax = (line: PostingLineInput): PostingLineInput[] =>
      deltaTaxAbs.isZero() ? [] : [line];
    // DL-1362: every line names the contract variation, so journal lists never read it as a
    // prepayment (the increase's source type is ar_prepayment).
    const memo = (what: string) => ({ memo: `Contract variation: ${what}` });
    const increase = delta.gt(0);
    const lines: PostingLineInput[] = increase
      ? [
          {
            account: prepay,
            debit: net,
            ...onContract,
            ...memo('varied consideration not yet received'),
          },
          ...withTax({
            account: unbilled,
            debit: tax,
            ...onContract,
            ...memo('GST attributed, not yet received'),
          }),
          { account: prepay, credit: net, ...coded, ...memo('price increase attributed') },
          ...withTax({
            account: gst,
            credit: tax,
            ...gstCoded,
            ...memo('GST on the price increase'),
          }),
        ]
      : [
          { account: prepay, debit: net, ...coded, ...memo('price reduction') },
          ...withTax({
            account: gst,
            debit: tax,
            ...gstCoded,
            ...memo('GST on the price reduction'),
          }),
          {
            account: prepay,
            credit: net,
            ...onContract,
            ...memo('consideration never to be received'),
          },
          ...withTax({
            account: unbilled,
            credit: tax,
            ...onContract,
            ...memo('attributed GST no longer to be received'),
          }),
        ];
    const posted = await post(
      trx,
      {
        ...at,
        idempotencyKey: `ar-single-supply-variation:${c.idempotencyKey}`,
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
