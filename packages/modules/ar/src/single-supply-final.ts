/**
 * Single-supply final tax invoice (T-0204 slice 1, T-0249; ADR-0089 R6, R8 + addendum A; RQ-0178,
 * RQ-0192 Q5–Q7, RQ-0197; goldens GP-045 and GP-022; migration 0078; DL-0830..DL-0833,
 * DL-1040..DL-1044).
 *
 * finaliseSingleSupply issues the final tax invoice of an open contract as a register invoice
 * (app.sales_invoice, numbered from the invoice series), finalises the contract and publishes
 * `ar.invoice.posted` to the customer's Billing To recipients in the same transaction, as
 * `approveInvoice` does (refused NO_BILLING_TO before anything is written). Three paths:
 *
 * - accruals, whole GST attributed at the first receipt (GP-040a) — one GP-045 entry
 *   (source ar_invoice):
 *   Dr AR_CONTROL (the whole tax invoice) / Dr CUSTOMER_PREPAYMENTS (net received) /
 *   [decrease: Dr revenue coded (change, its GST) / Dr GST collected] /
 *   Cr revenue uncoded (the contract's known net, one line per revenue account) /
 *   [increase: Cr revenue coded (change, its GST)] / Cr GST_ATTRIBUTED_UNBILLED (its actual
 *   balance, debit or credit) / [increase: Cr GST collected] / Cr AR_CONTROL (cash received)
 *   and allocates the cash-received credit item to the invoice item at once. The invoice shows
 *   the fixed GST (attributed GST + the change's GST = the GST on the final price, DL-1361) spread over its lines by the GP-023a
 *   residual rule; a decrease returns adjustment-note particulars (AC-10), also when its GST is
 *   within the $75 threshold (s 29-80).
 * - cash basis (R8; GP-020 receipts) — GP-022a, an ordinary invoice with GST on the final price
 *   (`computeTax`, company rounding): Dr AR / Cr revenue coded per account / Cr GST collected;
 *   then, when receipts stand, GP-022b (source ar_prepayment_application, source id the
 *   contract): Dr CUSTOMER_PREPAYMENTS coded (the non-reversed receipts' net, their GST as a
 *   decrease) on the contract / Dr GST collected / Cr AR, its AR credit allocated to the invoice.
 * - accruals with nothing attributed (no receipt, or its only receipts reversed) — GP-022a alone.
 * On both GP-022 paths no GST was attributed on the contract price, so a price change agreed on
 * the invoice date is simply the price: no adjustment-note particulars (DL-1040).
 * The contract becomes finalised (app.single_supply_contract_status) and the finalisation row
 * (0078) keeps the final price and the change with its date and reason.
 *
 * The contract's known net and fixed GST include its recorded variations (T-0232, GP-057): after
 * a variation the lines equal the varied total and the invoice is GP-045a with varied amounts.
 *
 * Refused with nothing written: a final price that differs from the (varied) contract unless the
 * change was agreed on the invoice date (VARIATION_NOT_ON_INVOICE_DATE — a variation agreed earlier
 * is recorded first by recordSingleSupplyVariation); a date before the last variation (DL-1406);
 * a drifted attributed GST the invoice cannot correct (GST_DRIFT, DL-1414); a final invoice below the cash received (BELOW_CASH_RECEIVED, AC-8); a change
 * larger than the revenue of the account that carries it (CHANGE_EXCEEDS_LINE, GP-045 only); a
 * customer without an active Billing To e-mail (NO_BILLING_TO); a basis in force on the invoice
 * date that differs from the contract's (BASIS_CHANGED); a contract that is not open. The same
 * idempotency key returns the same invoice and publishes nothing again.
 */
import type { Database } from '@ledgerforce/db';
import {
  allocate,
  commandPostingDate,
  nextNumber,
  post,
  subledgerEntriesOf,
  type PostingLineInput,
  type PostOptions,
} from '@ledgerforce/ledger';
import { resolvePosting } from '@ledgerforce/products';
import { Money } from '@ledgerforce/shared/money';
import { computeTax, taxSettingsOf } from '@ledgerforce/tax';
import { Decimal } from 'decimal.js';
import { sql, type Transaction } from 'kysely';
import { INVOICE_NUMBER_SERIES, INVOICE_POSTED, type InvoiceDeps } from './invoices.ts';
import {
  contractAdjustmentCoding,
  SingleSupplyError,
  singleSupplyContract,
  type SingleSupplyErrorCode,
} from './single-supply.ts';
import { changeGst } from './single-supply-change-gst.ts';

type Trx = Transaction<Database>;

export type FinalInvoiceErrorCode =
  | SingleSupplyErrorCode
  | 'VARIATION_NOT_ON_INVOICE_DATE'
  | 'BELOW_CASH_RECEIVED'
  | 'CHANGE_EXCEEDS_LINE'
  | 'NO_BILLING_TO'
  | 'GST_DRIFT';

const fail = (code: FinalInvoiceErrorCode, message: string): never => {
  throw new SingleSupplyError(code as SingleSupplyErrorCode, message);
};

export interface FinalInvoiceLineInput {
  readonly description: string;
  /** The product posting profile whose revenue account the line posts to. */
  readonly productProfileId: string;
  /** GST-exclusive line amount, > 0, ≤ 2 decimals. The lines sum to the final price. */
  readonly amount: string;
}

export interface FinalInvoiceAdjustmentNote {
  readonly title: 'Adjustment note';
  readonly reason: string;
  readonly decreaseNet: string;
  readonly decreaseTax: string;
  readonly decreaseGross: string;
  /** The earlier document the decrease adjusts: the contract's GST attribution. */
  readonly adjusts: string;
  /** True when the GST decrease is $75 or less (s 29-80): the note is optional but still issued. */
  readonly withinThreshold: boolean;
}

export interface FinalInvoicePriceChange {
  /** Signed: + increase, − decrease. */
  readonly net: string;
  readonly tax: string;
  readonly variationDate: string;
  readonly reason: string;
  /** Particulars of the decrease (AC-10); null for an increase. */
  readonly adjustmentNote: FinalInvoiceAdjustmentNote | null;
}

export interface FinalInvoiceLineView {
  readonly lineNo: number;
  readonly description: string;
  readonly net: string;
  readonly tax: string;
  readonly gross: string;
}

export interface FinalInvoiceView {
  readonly contractId: string;
  readonly invoiceId: string;
  readonly invoiceNo: string;
  /** The invoice entry: GP-045 on the accruals path, GP-022a on the GP-022 paths. */
  readonly entryId: string;
  /** The GP-022b application of the cash-basis receipts; null when there is none. */
  readonly applicationEntryId: string | null;
  readonly replayed: boolean;
  readonly issueDate: string;
  readonly dueDate: string;
  readonly netTotal: string;
  readonly taxTotal: string;
  readonly grossTotal: string;
  readonly receivedGross: string;
  readonly amountDue: string;
  readonly lines: readonly FinalInvoiceLineView[];
  readonly priceChange: FinalInvoicePriceChange | null;
}

/** GST decrease at or under which an adjustment note is not required (s 29-80). */
const ADJUSTMENT_NOTE_THRESHOLD = new Decimal(75);
const AMOUNT_RE = /^\d{1,15}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const numeric = (d: Decimal | string) => Money.of(d, 'XXX').toNumericString();
const ZERO = new Decimal(0);

/** Index of the largest amount, ties to the last (the GP-023a residual target). */
function largestIndex(amounts: readonly Decimal[]): number {
  let at = 0;
  amounts.forEach((a, i) => {
    if (a.gte(amounts[at] ?? ZERO)) at = i;
  });
  return at;
}

/**
 * Spread a fixed document tax over line nets in proportion, half-up to cents, the residual to the
 * largest line (ties: the last) — the GP-023a total-invoice rule with the total given.
 */
export function distributeTax(nets: readonly Decimal[], total: Decimal): Decimal[] {
  const sum = nets.reduce((s, n) => s.plus(n), ZERO);
  if (sum.isZero()) return nets.map(() => ZERO);
  const taxes = nets.map((n) => n.times(total).div(sum).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  const residual = total.minus(taxes.reduce((s, t) => s.plus(t), ZERO));
  const at = largestIndex(nets);
  taxes[at] = (taxes[at] ?? ZERO).plus(residual);
  return taxes;
}

async function lockContract(trx: Trx, contractId: string): Promise<void> {
  // Same key as receipts (single-supply.ts): receipts and the final invoice are serialised.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${'lf.single-supply:' + contractId}, 0))`.execute(
    trx,
  );
}

export async function finaliseSingleSupply(
  trx: Trx,
  c: {
    companyId: string;
    contractId: string;
    /** YYYY-MM-DD; on or after the contract date and the last receipt. */
    invoiceDate: string;
    /** YYYY-MM-DD; default the invoice date. */
    dueDate?: string;
    lines: readonly FinalInvoiceLineInput[];
    /** Required exactly when the lines differ from the contract's known net (AC-6). */
    priceChange?: { variationDate: string; reason: string };
    idempotencyKey: string;
    createdBy?: string;
  },
  /** Delivery (ar.invoice.posted) as approveInvoice; the engine's options in `posting`. */
  deps: InvoiceDeps,
): Promise<FinalInvoiceView> {
  const opts: PostOptions = deps.posting ?? {};
  const companyId = c.companyId.toLowerCase();
  if (!UUID_RE.test(c.contractId)) fail('UNKNOWN_CONTRACT', `contract ${c.contractId} not found`);
  const contractId = c.contractId.toLowerCase();
  await lockContract(trx, contractId);
  const existing = await trx
    .selectFrom('app.single_supply_finalisation')
    .select('contract_id')
    .where('company_id', '=', companyId)
    .where('idempotency_key', '=', c.idempotencyKey)
    .executeTakeFirst();
  if (existing) return finalInvoiceOf(trx, companyId, existing.contract_id, true);

  const k = await singleSupplyContract(trx, companyId, contractId);
  if (k.status !== 'open') fail('CONTRACT_NOT_OPEN', `contract ${k.reference} is ${k.status}`);
  if (!DATE_RE.test(c.invoiceDate)) fail('INVALID_SINGLE_SUPPLY', 'invoice date is YYYY-MM-DD');
  const dueDate = c.dueDate ?? c.invoiceDate;
  if (!DATE_RE.test(dueDate) || dueDate < c.invoiceDate) {
    fail('INVALID_SINGLE_SUPPLY', 'the due date is YYYY-MM-DD, on or after the invoice date');
  }
  if (c.lines.length === 0 || c.lines.length > 1000) {
    fail('INVALID_SINGLE_SUPPLY', 'the final invoice has 1–1000 lines');
  }
  for (const [i, l] of c.lines.entries()) {
    const at = `line ${String(i + 1)}`;
    if (!AMOUNT_RE.test(l.amount) || !new Decimal(l.amount).gt(0)) {
      fail('INVALID_SINGLE_SUPPLY', `${at}: the amount must be > 0 with ≤ 2 decimals`);
    }
    const d = l.description.trim();
    if (d.length < 1 || d.length > 1000) {
      fail('INVALID_SINGLE_SUPPLY', `${at}: the description is 1–1000 characters`);
    }
    if (!UUID_RE.test(l.productProfileId)) {
      fail('INVALID_SINGLE_SUPPLY', `${at}: unknown product posting profile`);
    }
  }

  const settings = await taxSettingsOf(trx, companyId, c.invoiceDate);
  if (settings?.gstBasis !== k.gstBasis) {
    fail(
      'BASIS_CHANGED',
      `contract ${k.reference} is on the ${k.gstBasis} basis; the basis in force on ${c.invoiceDate} is ${String(settings?.gstBasis)}`,
    );
  }
  const received = new Decimal(k.receivedGross);
  // GP-045 when the whole GST was attributed (accruals); otherwise an ordinary GP-022a invoice,
  // with GP-022b applying the cash-basis receipts (RQ-0192 Q5/Q6).
  const attributed = k.gstBasis === 'accrual' && k.attributedTax !== null;
  if (k.gstBasis === 'accrual' && !attributed && !received.isZero()) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `contract ${k.reference} has receipts but no GST attribution; it is inconsistent and cannot be invoiced`,
    );
  }
  const last = (
    await sql<{ d: string | null }>`
      SELECT to_char(max(receipt_date), 'YYYY-MM-DD') AS d FROM app.single_supply_receipt
       WHERE company_id = ${companyId}::uuid AND contract_id = ${contractId}::uuid`.execute(trx)
  ).rows[0]?.d;
  if (c.invoiceDate < k.contractDate || (last && c.invoiceDate < last)) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the final invoice is dated on or after the contract (${k.contractDate}) and its last receipt (${String(last)})`,
    );
  }
  // DL-1406 (review of T-0292 B2): the invoice carries the contract's figures as at its date, so
  // it may not be dated before the last variation.
  if (k.lastVariationDate && c.invoiceDate < k.lastVariationDate) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      `the final invoice is dated on or after the last variation of ${k.reference} (${k.lastVariationDate})`,
    );
  }
  const recipients = await billingToRecipients(trx, companyId, k.partyId);

  const code = (
    await sql<{ code: string; rate: string }>`
      SELECT code, rate::text FROM app.tax_code
       WHERE company_id = ${companyId}::uuid AND id = ${k.taxCodeId}::uuid AND status = 'active'
         AND effective_from <= ${c.invoiceDate}::date
         AND (effective_to IS NULL OR effective_to >= ${c.invoiceDate}::date)`.execute(trx)
  ).rows[0];
  if (!code) {
    return fail(
      'INVALID_SINGLE_SUPPLY',
      `the contract's tax code is not in force on ${c.invoiceDate}`,
    );
  }
  const rounding = await trx
    .selectFrom('app.company')
    .select(['tax_rounding', 'base_currency'])
    .where('id', '=', companyId)
    .executeTakeFirstOrThrow();
  const rate = new Decimal(code.rate).toString();
  const gstOn = (amounts: readonly Decimal[]) =>
    computeTax({
      pricing: 'exclusive',
      rounding: rounding.tax_rounding,
      lines: amounts.map((a) => ({ amount: a.toString(), rate })),
    });

  // AC-6: a different final price only for a variation agreed on the invoice date (DL-1040).
  const amounts = c.lines.map((l) => new Decimal(l.amount));
  const finalNet = amounts.reduce((s, a) => s.plus(a), ZERO);
  const knownNet = new Decimal(k.knownNet);
  const delta = finalNet.minus(knownNet);
  const reason = c.priceChange?.reason.trim() ?? '';
  if (delta.isZero() && c.priceChange) {
    fail(
      'INVALID_SINGLE_SUPPLY',
      'a price change was given but the lines equal the contract price',
    );
  }
  if (!delta.isZero()) {
    if (c.priceChange?.variationDate !== c.invoiceDate) {
      fail(
        'VARIATION_NOT_ON_INVOICE_DATE',
        `the lines (${numeric(finalNet)}) differ from contract ${k.reference} (${numeric(knownNet)}): a price change is posted on the invoice only when agreed on the invoice date; record a variation agreed earlier on its own date first (recordSingleSupplyVariation, GP-057)`,
      );
    }
    if (reason.length < 1 || reason.length > 500) {
      fail('INVALID_SINGLE_SUPPLY', 'the reason for the price change is 1–500 characters');
    }
  }
  // The GST of the change (signed like the change; zero without one). On GP-045 it is posted and
  // is the corrected GST on the final net minus the GST attributed (DL-1361, GP-060), so the
  // invoice's GST is the GST on its final price; on the GP-022 paths it is only recorded with the
  // change, as the GST on the change itself (DL-1040).
  const onChange = delta.isZero() ? ZERO : new Decimal(gstOn([delta.abs()]).tax);
  const corrected = attributed
    ? changeGst({
        rounding: rounding.tax_rounding,
        rate,
        variedNet: finalNet,
        attributedTax: new Decimal(k.attributedTax ?? '0'),
        delta,
      })
    : null;
  // DL-1414 (review m1): the invoice's GST is round(rate × final net); a drifted attributed GST
  // that the change cannot correct is refused, never invoiced silently.
  if (corrected && !corrected.residue.isZero()) {
    fail(
      'GST_DRIFT',
      `contract ${k.reference} has GST ${numeric(k.attributedTax ?? '0')} attributed while the GST on the final price ${numeric(finalNet)} is ${numeric(new Decimal(k.attributedTax ?? '0').plus(corrected.tax).plus(corrected.residue))}; the ${numeric(corrected.residue)} difference is a legacy data defect (GST attributed under the superseded per-change rule), not a price change. Do not record a variation to correct it: a variation must reflect a price agreed with the customer. The contract is listed under gstDrift in BAS preparation; its GST correction is follow-up T-0375 (DL-1417)`,
    );
  }
  const deltaTax = corrected ? corrected.tax : delta.isNegative() ? onChange.neg() : onChange;
  const deltaTaxAbs = deltaTax.abs();
  let taxTotal: Decimal;
  let lineTaxes: Decimal[];
  if (attributed) {
    taxTotal = new Decimal(k.attributedTax ?? '0').plus(deltaTax);
    lineTaxes = distributeTax(amounts, taxTotal);
  } else {
    // GP-022a: an ordinary invoice, GST on the final price by the company rule (DL-1044).
    const taxed = gstOn(amounts);
    taxTotal = new Decimal(taxed.tax);
    lineTaxes = taxed.lines.map((l) => new Decimal(l.tax));
  }
  const gross = finalNet.plus(taxTotal);
  if (gross.lt(received)) {
    fail(
      'BELOW_CASH_RECEIVED',
      `the final invoice (${numeric(gross)}) is below the ${numeric(received)} already received on ${k.reference}; no golden covers the credit and refund of the difference yet`,
    );
  }

  // Revenue accounts by the posting matrix; GP-045: one uncoded line per account, the change on
  // the account of the largest line (RQ-0178 Q2).
  const party = await trx
    .selectFrom('app.party')
    .select('customer_profile_id')
    .where('company_id', '=', companyId)
    .where('id', '=', k.partyId)
    .executeTakeFirst();
  if (!party?.customer_profile_id) {
    return fail('INVALID_SINGLE_SUPPLY', 'the customer has no party posting profile');
  }
  const accounts: string[] = [];
  let controlAccountId = '';
  for (const [i, l] of c.lines.entries()) {
    const r = await resolvePosting(trx, companyId, {
      partyProfileId: party.customer_profile_id,
      productProfileId: l.productProfileId,
      purpose: 'sale',
      date: c.invoiceDate,
    });
    if (!r.ok) return fail('INVALID_SINGLE_SUPPLY', `line ${String(i + 1)}: ${r.gap.message}`);
    accounts.push(r.accountId);
    controlAccountId = r.controlAccountId;
  }
  const byAccount = (values: readonly Decimal[]) => {
    const m = new Map<string, Decimal>();
    accounts.forEach((a, i) => m.set(a, (m.get(a) ?? ZERO).plus(values[i] ?? ZERO)));
    return m;
  };
  const revenue = byAccount(amounts);
  const changeAccount = accounts[largestIndex(amounts)] ?? '';
  if (attributed) {
    const carrying = (revenue.get(changeAccount) ?? ZERO).minus(delta);
    if (!carrying.gt(0)) {
      fail(
        'CHANGE_EXCEEDS_LINE',
        `the price change ${numeric(delta)} is larger than the revenue of the largest line's account; put the change on one line`,
      );
    }
    revenue.set(changeAccount, carrying);
  }

  // The register invoice: a draft with its priced lines, posted below (lines are frozen once
  // the invoice is posted, 0035 guard).
  const invoice = await trx
    .insertInto('app.sales_invoice')
    .values({
      company_id: companyId,
      party_id: k.partyId,
      issue_date: c.invoiceDate,
      due_date: dueDate,
      pricing: 'exclusive',
      currency: rounding.base_currency,
      reference: k.reference,
      source_key: `single-supply:${contractId}`,
      created_by: c.createdBy ?? null,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  for (const [i, l] of c.lines.entries()) {
    const net = amounts[i] ?? ZERO;
    const tax = lineTaxes[i] ?? ZERO;
    await trx
      .insertInto('app.sales_invoice_line')
      .values({
        company_id: companyId,
        invoice_id: invoice.id,
        line_no: i + 1,
        product_profile_id: l.productProfileId,
        description: l.description.trim(),
        quantity: '1',
        unit_price: numeric(net),
        amount: numeric(net),
        tax_code: code.code,
        net: numeric(net),
        tax: numeric(tax),
        gross: numeric(net.plus(tax)),
        account_id: accounts[i] ?? '',
        tax_code_id: k.taxCodeId,
      })
      .execute();
  }

  const onContract = { partyId: k.partyId, dimensions: [k.dimensionValueId] };
  const signed = (account: PostingLineInput['account'], amount: Decimal, extra = {}) =>
    amount.isZero()
      ? []
      : [
          {
            account,
            ...(amount.gt(0) ? { debit: numeric(amount) } : { credit: numeric(amount.neg()) }),
            ...extra,
          },
        ];
  const ar = { id: controlAccountId };
  const arDebit: PostingLineInput = {
    account: ar,
    debit: numeric(gross),
    partyId: k.partyId,
    dueDate,
  };
  let lines: PostingLineInput[];
  // The posting command's date fields, shared by post() and the coding date (DL-1430).
  const at = { companyId, entryDate: c.invoiceDate, sourceType: 'ar_invoice' } as const;
  if (attributed) {
    // credit_note_bas (ADR-0124, GP-058c / GP-045b): a price change of GST attributed in an
    // earlier BAS period is coded GST-ADJ under ato_adjustment. DL-1430 (T-0360, review R2-M1):
    // decided by the date the entry posts on (the lock-date policy may move it to the first open
    // date); the invoice keeps its own date.
    const adj =
      delta.isZero() || deltaTaxAbs.isZero()
        ? null
        : await contractAdjustmentCoding(
            trx,
            companyId,
            k,
            (await commandPostingDate(trx, at)).entryDate,
          );
    const gstExtra = adj ? { taxCodeId: adj } : {};
    const change = (side: 'debit' | 'credit'): PostingLineInput[] => [
      {
        account: { id: changeAccount },
        [side]: numeric(delta.abs()),
        taxCodeId: adj ?? k.taxCodeId,
        taxAmount: numeric(deltaTaxAbs),
        partyId: k.partyId,
      },
    ];
    lines = [
      arDebit,
      ...signed({ role: 'CUSTOMER_PREPAYMENTS' }, new Decimal(k.receivedNet), onContract),
      ...(delta.isNegative()
        ? [...change('debit'), ...signed({ role: 'GST_COLLECTED' }, deltaTaxAbs, gstExtra)]
        : []),
      ...[...revenue].map(([account, amount]) => ({
        account: { id: account },
        credit: numeric(amount),
        partyId: k.partyId,
      })),
      ...(delta.gt(0) ? change('credit') : []),
      ...signed({ role: 'GST_ATTRIBUTED_UNBILLED' }, new Decimal(k.unbilledTax).neg(), onContract),
      ...(delta.gt(0) ? signed({ role: 'GST_COLLECTED' }, deltaTaxAbs.neg(), gstExtra) : []),
      ...signed(ar, received.neg(), { partyId: k.partyId }),
    ];
  } else {
    const taxByAccount = byAccount(lineTaxes);
    lines = [
      arDebit,
      ...[...revenue].map(([account, amount]) => ({
        account: { id: account },
        credit: numeric(amount),
        taxCodeId: k.taxCodeId,
        taxAmount: numeric(taxByAccount.get(account) ?? ZERO),
        partyId: k.partyId,
      })),
      ...signed({ role: 'GST_COLLECTED' }, taxTotal.neg()),
    ];
  }
  const golden = attributed ? 'GP-045' : 'GP-022a';
  const invoiceNo = await nextNumber(trx, companyId, INVOICE_NUMBER_SERIES);
  const posted = await post(
    trx,
    {
      ...at,
      idempotencyKey: `ar-single-supply-final:${contractId}`,
      sourceId: invoice.id,
      memo: `Invoice ${invoiceNo} — final tax invoice for single supply ${k.reference} (${golden})`,
      ...(c.createdBy ? { createdBy: c.createdBy } : {}),
      lines,
    },
    opts,
  );
  const [invoiceItem] = (await subledgerEntriesOf(trx, posted.entryId)).filter((i) =>
    new Decimal(i.originalAmount).gt(0),
  );
  let creditEntryId = posted.entryId;
  let creditEntryDate = posted.entryDate;
  if (!attributed && received.gt(0)) {
    // GP-022b: apply the non-reversed cash-basis receipts with the GST each reported (DL-1044).
    const appliedTax = new Decimal(k.receivedTax);
    const application = await post(
      trx,
      {
        companyId,
        idempotencyKey: `ar-single-supply-final-apply:${contractId}`,
        entryDate: c.invoiceDate,
        sourceType: 'ar_prepayment_application',
        sourceId: contractId,
        memo: `Receipts on single supply ${k.reference} applied to invoice ${invoiceNo} (GP-022b)`,
        ...(c.createdBy ? { createdBy: c.createdBy } : {}),
        lines: [
          {
            account: { role: 'CUSTOMER_PREPAYMENTS' },
            debit: numeric(k.receivedNet),
            taxCodeId: k.taxCodeId,
            taxAmount: numeric(appliedTax),
            ...onContract,
          },
          ...signed({ role: 'GST_COLLECTED' }, appliedTax),
          { account: ar, credit: numeric(received), partyId: k.partyId },
        ],
      },
      opts,
    );
    creditEntryId = application.entryId;
    creditEntryDate = application.entryDate;
  }
  if (received.gt(0)) {
    const [credit] = (await subledgerEntriesOf(trx, creditEntryId)).filter((i) =>
      new Decimal(i.originalAmount).lt(0),
    );
    await allocate(trx, {
      companyId,
      idempotencyKey: `ar-single-supply-final-alloc:${creditEntryId}`,
      fromEntryId: credit?.id ?? '',
      toEntryId: invoiceItem?.id ?? '',
      amount: numeric(received),
      // DL-1431: on the later entry's date; the lock-date policy may have moved both entries.
      allocationDate: creditEntryDate > posted.entryDate ? creditEntryDate : posted.entryDate,
    });
  }
  await trx
    .updateTable('app.sales_invoice')
    .set({
      status: 'posted',
      invoice_no: invoiceNo,
      entry_id: posted.entryId,
      net_total: numeric(finalNet),
      tax_total: numeric(taxTotal),
      gross_total: numeric(gross),
      approved_by: c.createdBy ?? null,
      approved_at: sql<Date>`clock_timestamp()`,
      updated_at: sql<Date>`clock_timestamp()`,
    })
    .where('id', '=', invoice.id)
    .execute();
  await trx
    .insertInto('app.single_supply_finalisation')
    .values({
      company_id: companyId,
      contract_id: contractId,
      invoice_id: invoice.id,
      entry_id: posted.entryId,
      invoice_date: c.invoiceDate,
      final_net: numeric(finalNet),
      price_change_net: numeric(delta),
      price_change_tax: numeric(deltaTax),
      variation_date: delta.isZero() ? null : c.invoiceDate,
      variation_reason: delta.isZero() ? null : reason,
      idempotency_key: c.idempotencyKey,
      created_by: c.createdBy ?? null,
    })
    .execute();
  await trx
    .insertInto('app.single_supply_contract_status')
    .values({
      company_id: companyId,
      contract_id: contractId,
      status: 'finalised',
      status_date: c.invoiceDate,
      entry_id: posted.entryId,
      set_by: c.createdBy ?? null,
    })
    .execute();
  // Delivery as approveInvoice (RQ-0192 Q7, DL-1043): same transaction, same payload.
  await deps.outbox.publish(trx, {
    companyId,
    topic: INVOICE_POSTED,
    aggregateType: 'sales_invoice',
    aggregateId: invoice.id,
    payload: {
      invoiceId: invoice.id,
      invoiceNo,
      entryId: posted.entryId,
      partyId: k.partyId,
      gross: numeric(gross),
      recipients,
    },
  });
  return finalInvoiceOf(trx, companyId, contractId, false);
}

/** Active Billing To e-mail addresses of the customer, as approveInvoice; NO_BILLING_TO if none. */
async function billingToRecipients(
  trx: Trx,
  companyId: string,
  partyId: string,
): Promise<string[]> {
  const recipients = (
    await sql<{ email: string }>`
      SELECT c.email FROM app.party_contact_role r
        JOIN app.party_contact c ON c.tenant_id = r.tenant_id AND c.id = r.contact_id
       WHERE r.company_id = ${companyId}::uuid AND r.party_id = ${partyId}::uuid
         AND r.role = 'billing_to' AND r.active AND c.status = 'active' AND c.email IS NOT NULL
       ORDER BY c.email`.execute(trx)
  ).rows.map((r) => r.email);
  if (recipients.length === 0) {
    fail('NO_BILLING_TO', 'the customer has no active Billing To contact with an email address');
  }
  return recipients;
}

/** The final invoice of a finalised contract, as issued. */
export async function finalInvoiceOf(
  trx: Trx,
  companyId: string,
  contractId: string,
  replayed = false,
): Promise<FinalInvoiceView> {
  const r = (
    await sql<{
      invoice_id: string;
      invoice_no: string;
      entry_id: string;
      issue_date: string;
      due_date: string;
      net_total: string;
      tax_total: string;
      gross_total: string;
      price_change_net: string;
      price_change_tax: string;
      variation_date: string | null;
      variation_reason: string | null;
    }>`
      SELECT fz.invoice_id::text, i.invoice_no, fz.entry_id::text,
             to_char(i.issue_date, 'YYYY-MM-DD') AS issue_date,
             to_char(i.due_date, 'YYYY-MM-DD') AS due_date,
             i.net_total::text, i.tax_total::text, i.gross_total::text,
             fz.price_change_net::text, fz.price_change_tax::text,
             to_char(fz.variation_date, 'YYYY-MM-DD') AS variation_date, fz.variation_reason
        FROM app.single_supply_finalisation fz
        JOIN app.sales_invoice i ON i.tenant_id = fz.tenant_id AND i.id = fz.invoice_id
       WHERE fz.company_id = ${companyId}::uuid AND fz.contract_id = ${contractId}::uuid`.execute(
      trx,
    )
  ).rows[0];
  if (!r) return fail('UNKNOWN_CONTRACT', `contract ${contractId} has no final invoice`);
  const k = await singleSupplyContract(trx, companyId, contractId);
  const lines = (
    await sql<{ line_no: number; description: string; net: string; tax: string; gross: string }>`
      SELECT line_no, description, net::text, tax::text, gross::text FROM app.sales_invoice_line
       WHERE company_id = ${companyId}::uuid AND invoice_id = ${r.invoice_id}::uuid
       ORDER BY line_no`.execute(trx)
  ).rows;
  const changeNet = new Decimal(r.price_change_net);
  const changeTax = new Decimal(r.price_change_tax);
  const reason = r.variation_reason ?? '';
  // GP-022b is sourced to the contract (DL-1041); none on GP-045 or without receipts.
  const application = (
    await sql<{ id: string }>`
      SELECT id::text FROM app.journal_entry
       WHERE company_id = ${companyId}::uuid AND source_type = 'ar_prepayment_application'
         AND source_id = ${contractId}`.execute(trx)
  ).rows[0];
  // Adjustment-note particulars only where GST was attributed on the contract price (GP-045).
  const attributed = k.gstBasis === 'accrual' && k.attributedTax !== null;
  return {
    contractId,
    invoiceId: r.invoice_id,
    invoiceNo: r.invoice_no,
    entryId: r.entry_id,
    applicationEntryId: application?.id ?? null,
    replayed,
    issueDate: r.issue_date,
    dueDate: r.due_date,
    netTotal: numeric(r.net_total),
    taxTotal: numeric(r.tax_total),
    grossTotal: numeric(r.gross_total),
    receivedGross: k.receivedGross,
    amountDue: numeric(new Decimal(r.gross_total).minus(k.receivedGross)),
    lines: lines.map((l) => ({
      lineNo: l.line_no,
      description: l.description,
      net: numeric(l.net),
      tax: numeric(l.tax),
      gross: numeric(l.gross),
    })),
    priceChange: changeNet.isZero()
      ? null
      : {
          net: numeric(changeNet),
          tax: numeric(changeTax),
          variationDate: r.variation_date ?? '',
          reason,
          adjustmentNote:
            attributed && changeNet.isNegative()
              ? {
                  title: 'Adjustment note',
                  reason,
                  decreaseNet: numeric(changeNet.neg()),
                  decreaseTax: numeric(changeTax.neg()),
                  decreaseGross: numeric(changeNet.plus(changeTax).neg()),
                  adjusts: `GST attributed on ${k.reference} on ${k.attributionDate ?? ''}`,
                  withinThreshold: changeTax.neg().lte(ADJUSTMENT_NOTE_THRESHOLD),
                }
              : null,
        },
  };
}
