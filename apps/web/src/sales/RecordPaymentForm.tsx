/**
 * Record a customer payment (T-0537 AC-1, AC-2, AC-4; RQ-0274, DL-1856; T-0124, DL-1860).
 *
 * Used on the invoice page (customer and invoice chosen), the Receipts page (any customer who owes
 * something) and a money-in bank statement line (date, amount and bank account are the line's; the
 * receipt is matched to the line in the same step). The person chooses which of the customer's
 * open items it pays — LedgerForce invoices and invoices brought over from the old system.
 *
 * - One Idempotency-Key from the first try until a success: a double click or a lost answer
 *   records one payment (the API replays).
 * - Before saving, receipts of the same customer for the same amount within 7 days are shown with
 *   "Is this the same payment?"; on a bank line one of them can be matched instead. The person
 *   can still go on by saying it is a different payment.
 * - Undeposited funds is not offered (RQ-0274 F1); the date cannot be after today.
 * No arithmetic: amounts are the person's text and the API's decimal strings.
 */
import { Money } from '@ledgerforce/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { AdminApiError } from '../admin/client.ts';
import { Failure, Loading, Refusal, useFailureRouting } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import { dayWords } from '../reports/logic.ts';
import { amountInput } from './cash-logic.ts';
import type { OpenItem, ReceiptRequest } from './client.ts';
import {
  itemLabel,
  localToday,
  MULTI_CUSTOMER_NOTE,
  paymentRequest,
  similarText,
  UNALLOCATED_NOTE,
  unallocatedNote,
} from './payment-logic.ts';

const newKey = () => `receipt-${crypto.randomUUID()}`;

export interface PaymentDone {
  receiptNo: string | null;
  /** The sentence about an amount left unallocated, or null. */
  unallocated: string | null;
  matched: boolean;
}

export interface BankLine {
  id: string;
  date: string;
  /** The line's amount in cents, without a sign ("1375.00"). */
  amount: string;
  accountLabel: string;
}

export function RecordPaymentForm({
  companyId,
  party,
  customers,
  preselect,
  line,
  onDone,
}: {
  companyId: string;
  /** A fixed customer (invoice page). */
  party?: { id: string; name: string };
  /** Customers to choose from (Receipts page, bank line). */
  customers?: readonly { id: string; name: string }[];
  /** An open item ticked to start with, paid in full. */
  preselect?: OpenItem;
  /** Bank mode: the money-in statement line this payment is. */
  line?: BankLine;
  onDone: (d: PaymentDone) => void;
}) {
  const { sales, bank } = useServices();
  const queryClient = useQueryClient();
  const ids = useId();
  const [partyId, setPartyId] = useState(party?.id ?? '');
  const [date, setDate] = useState(line?.date ?? localToday());
  const [amount, setAmount] = useState(
    line?.amount ?? (preselect ? amountInput(preselect.open) : ''),
  );
  const [method, setMethod] = useState<ReceiptRequest['method']>('eft');
  const [depositGl, setDepositGl] = useState('');
  const [reference, setReference] = useState(preselect?.document_no ?? '');
  const [paying, setPaying] = useState<Record<string, string>>(
    preselect ? { [preselect.id]: amountInput(preselect.open) } : {},
  );
  const [different, setDifferent] = useState(false);
  const [key, setKey] = useState(newKey);

  const deposits = useQuery({
    queryKey: ['ar', 'deposit-accounts', companyId],
    queryFn: () => sales.depositAccounts(companyId),
    enabled: !line,
  });
  const items = useQuery({
    queryKey: ['ar', 'open-items', companyId, partyId],
    queryFn: () => sales.openItems(companyId, { partyId }),
    enabled: !!partyId,
  });
  const amountText = amount.trim();
  const checkable = !!partyId && /^\d{1,15}(\.\d{1,2})?$/.test(amountText) && !!date;
  const similar = useQuery({
    queryKey: ['ar', 'receipts', 'similar', companyId, partyId, amountText, date],
    queryFn: () => sales.similarReceipts(companyId, { partyId, amount: amountText, date }),
    enabled: checkable,
  });
  const gl = line ? 'line' : depositGl || (deposits.data?.accounts[0]?.gl_account_id ?? '');
  const open = items.data?.items ?? [];
  const request = paymentRequest({
    companyId,
    partyId,
    date,
    amount,
    method,
    depositGl: gl,
    reference,
    allocations: open
      .filter((i) => paying[i.id] !== undefined)
      .map((i) => ({ item: i, amount: paying[i.id] ?? '' })),
  });
  const twins = similar.data?.receipts ?? [];
  const blockedByTwins = twins.length > 0 && !different;

  const finish = async (d: PaymentDone) => {
    setKey(newKey());
    await queryClient.invalidateQueries({ queryKey: ['ar'] });
    await queryClient.invalidateQueries({ queryKey: ['bank'] });
    onDone(d);
  };
  const save = useMutation({
    mutationFn: async (body: ReceiptRequest) => {
      if (line) {
        const r = await bank.recordLineReceipt(
          companyId,
          line.id,
          {
            party_id: body.party_id,
            method: body.method,
            ...(body.reference ? { reference: body.reference } : {}),
            allocations: body.allocations,
          },
          key,
        );
        return { receiptNo: null, unallocated: null, matched: true, id: r.receipt_id };
      }
      const r = await sales.recordReceipt(body, key);
      return {
        receiptNo: r.receipt_no,
        unallocated: unallocatedNote(r.unallocated),
        matched: false,
        id: r.id,
      };
    },
    // The key is kept after a failure: a lost answer retried replays the payment (AC-4).
    onSuccess: ({ receiptNo, unallocated, matched }) => finish({ receiptNo, unallocated, matched }),
  });
  const matchInstead = useMutation({
    mutationFn: (receiptId: string) =>
      bank.recordLineReceipt(companyId, line?.id ?? '', { receipt_id: receiptId }, key),
    onSuccess: () => finish({ receiptNo: null, unallocated: null, matched: true }),
  });
  useFailureRouting(save.error ?? matchInstead.error ?? items.error ?? deposits.error);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (request && !blockedByTwins) save.mutate(request);
  };
  const refused = (error: unknown) =>
    error instanceof AdminApiError &&
    (error.status === 422 || error.status === 409) &&
    typeof error.body['message'] === 'string' ? (
      <p className="refusal" role="alert">
        We could not record this payment: {error.body['message']}
      </p>
    ) : (
      <Refusal error={error} />
    );

  if (!line && deposits.isPending) return <Loading what="your bank accounts" />;
  if (!line && deposits.isError)
    return (
      <Failure
        heading="We could not load your bank accounts"
        error={deposits.error}
        onRetry={() => void deposits.refetch()}
      />
    );
  if (!line && (deposits.data?.accounts.length ?? 0) === 0)
    return (
      <p className="admin-note">
        Add a bank account in Bank settings first: a payment is recorded into the bank account it
        arrived in.
      </p>
    );

  return (
    <form className="admin-form" onSubmit={submit} noValidate>
      {party ? (
        <p>
          From <strong>{party.name}</strong>
        </p>
      ) : (
        <>
          <label htmlFor={`${ids}-party`}>Customer</label>
          <select
            id={`${ids}-party`}
            required
            value={partyId}
            onChange={(e) => {
              setPartyId(e.target.value);
              setPaying({});
              setDifferent(false);
            }}
          >
            <option value="">Choose a customer</option>
            {(customers ?? []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </>
      )}
      {line ? (
        <p className="admin-note">
          Received on {dayWords(line.date)} into {line.accountLabel}: <Money value={line.amount} />.
          The date, amount and bank account are the statement line’s.
        </p>
      ) : (
        <>
          <label htmlFor={`${ids}-date`}>Date received</label>
          <input
            id={`${ids}-date`}
            type="date"
            required
            max={localToday()}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setDifferent(false);
            }}
          />
          <label htmlFor={`${ids}-amount`}>Amount</label>
          <input
            id={`${ids}-amount`}
            inputMode="decimal"
            autoComplete="off"
            required
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setDifferent(false);
            }}
          />
          <label htmlFor={`${ids}-deposit`}>Bank account</label>
          <select id={`${ids}-deposit`} value={gl} onChange={(e) => setDepositGl(e.target.value)}>
            {(deposits.data?.accounts ?? []).map((a) => (
              <option key={a.id} value={a.gl_account_id}>
                {a.name} {a.account_number}
              </option>
            ))}
          </select>
        </>
      )}
      <label htmlFor={`${ids}-method`}>How it was paid</label>
      <select
        id={`${ids}-method`}
        value={method}
        onChange={(e) => setMethod(e.target.value as ReceiptRequest['method'])}
      >
        <option value="eft">Bank transfer</option>
        <option value="cheque">Cheque</option>
        <option value="cash">Cash</option>
        <option value="card">Card</option>
      </select>
      <label htmlFor={`${ids}-ref`}>Reference (optional)</label>
      <input
        id={`${ids}-ref`}
        autoComplete="off"
        value={reference}
        onChange={(e) => setReference(e.target.value)}
      />

      <fieldset>
        <legend>What it pays</legend>
        {!partyId ? (
          <p className="admin-note">Choose the customer to see what they owe.</p>
        ) : items.isPending ? (
          <Loading what="what this customer owes" />
        ) : items.isError ? (
          <Failure
            heading="We could not load what this customer owes"
            error={items.error}
            onRetry={() => void items.refetch()}
          />
        ) : open.length === 0 ? (
          <p className="admin-note">This customer owes nothing at the moment.</p>
        ) : (
          open.map((i) => {
            const on = paying[i.id] !== undefined;
            return (
              <div key={i.id} className="pay-item">
                <input
                  id={`${ids}-pay-${i.id}`}
                  type="checkbox"
                  checked={on}
                  onChange={(e) =>
                    setPaying((p) =>
                      e.target.checked
                        ? { ...p, [i.id]: amountInput(i.open) }
                        : Object.fromEntries(Object.entries(p).filter(([k]) => k !== i.id)),
                    )
                  }
                />
                <label htmlFor={`${ids}-pay-${i.id}`}>
                  {itemLabel(i)}: still owing <Money value={i.open} />
                </label>
                {on ? (
                  <>
                    <label htmlFor={`${ids}-amt-${i.id}`}>Amount paid on {i.document_no}</label>
                    <input
                      id={`${ids}-amt-${i.id}`}
                      inputMode="decimal"
                      autoComplete="off"
                      value={paying[i.id] ?? ''}
                      onChange={(e) => setPaying((p) => ({ ...p, [i.id]: e.target.value }))}
                    />
                  </>
                ) : null}
              </div>
            );
          })
        )}
        <p className="admin-note">{UNALLOCATED_NOTE}</p>
      </fieldset>

      {twins.length > 0 ? (
        <div className="bas-warning" role="group" aria-labelledby={`${ids}-twins`}>
          <h3 id={`${ids}-twins`}>Is this the same payment?</h3>
          <p>
            {twins.length === 1
              ? 'A payment from this customer for the same amount is already recorded within 7 days:'
              : 'Payments from this customer for the same amount are already recorded within 7 days:'}
          </p>
          <ul>
            {twins.map((t) => (
              <li key={t.id}>
                {similarText(t)}
                {line && !t.matched ? (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="secondary"
                      disabled={matchInstead.isPending}
                      onClick={() => matchInstead.mutate(t.id)}
                    >
                      Match {t.receipt_no} to this bank line instead
                    </button>
                  </>
                ) : null}
              </li>
            ))}
          </ul>
          <div className="pay-item">
            <input
              id={`${ids}-different`}
              type="checkbox"
              checked={different}
              onChange={(e) => setDifferent(e.target.checked)}
            />
            <label htmlFor={`${ids}-different`}>
              This is a different payment: record it as well.
            </label>
          </div>
          {matchInstead.isError ? refused(matchInstead.error) : null}
        </div>
      ) : null}

      {line ? <p className="admin-note">{MULTI_CUSTOMER_NOTE}</p> : null}
      <button
        type="submit"
        className="primary"
        disabled={save.isPending || !request || blockedByTwins}
      >
        {line ? 'Record the payment and match the line' : 'Record payment'}
      </button>
      {blockedByTwins ? (
        <p className="admin-note">
          {line
            ? 'Match the payment already recorded, or tick that this is a different payment.'
            : 'Tick that this is a different payment to record it.'}
        </p>
      ) : null}
      {save.isError ? refused(save.error) : null}
    </form>
  );
}
