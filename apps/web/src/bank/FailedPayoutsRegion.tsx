/**
 * Failed Stripe payouts on the reconciliation report (T-0447, T-0446; RQ-0251, ADR-0142
 * amendments 1 and 2). A payout that failed after it was paid has two posted entries on the bank
 * account: GP-027 (money in) and GP-061 (money out). When the statement shows neither, a person
 * reconciles them against each other; nothing is posted. The screen shows both entries as the API
 * gives them, the action, the step-up prompt the route may ask for, and the reconciled pairs with
 * an undo. Every figure comes from the API; the screen formats decimal strings only.
 */
import { Money } from '@ledgerforce/ui';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from '../purchases/StepUpPrompt.tsx';
import { newKey } from './bank-logic.ts';
import { BankRefusal, dateText, Region } from './common.tsx';
import type { BankClient, FailedPayoutPair, Report } from './client.ts';

type Action = 'reconcile' | 'undo';

function PairEntries({
  pair,
  label,
  currency,
}: {
  pair: FailedPayoutPair;
  label: string;
  currency: string;
}) {
  const rows = [
    { what: 'Payout paid to the bank', e: pair.payout_entry },
    { what: `Payout failed on ${dateText(pair.failed_on)}`, e: pair.failure_entry },
  ];
  return (
    <table className="admin-table" aria-label={label}>
      <thead>
        <tr>
          <th scope="col">Date</th>
          <th scope="col">Entry</th>
          <th scope="col">What</th>
          <th scope="col" className="num">
            Amount
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ what, e }) => (
          <tr key={e.entry_id}>
            <td data-label="Date">{dateText(e.entry_date)}</td>
            <td data-label="Entry">{e.entry_no ?? 'Posted entry'}</td>
            <td data-label="What">{what}</td>
            <td data-label="Amount" className="num">
              <Money value={e.amount} currency={currency} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function FailedPayoutsRegion({
  report,
  bank,
  companyId,
  canReconcile,
  onChanged,
}: {
  report: Report;
  bank: BankClient;
  companyId: string;
  canReconcile: boolean;
  /** Called after a pair was reconciled or undone, to load the report again. */
  onChanged: () => Promise<unknown>;
}) {
  const [key, setKey] = useState(() => newKey('failed-payout'));
  const [prompting, setPrompting] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const act = useMutation({
    mutationFn: (v: { action: Action; payoutId: string }) =>
      v.action === 'reconcile'
        ? bank.reconcileFailedPayout(companyId, report.bank_account_id, v.payoutId, key)
        : bank.undoFailedPayout(companyId, report.bank_account_id, v.payoutId, key),
    onSuccess: async (_r, v) => {
      setKey(newKey('failed-payout'));
      setPrompting(false);
      await onChanged();
      setDone(
        v.action === 'reconcile'
          ? `Payout ${v.payoutId} is reconciled as a pair. Nothing was posted.`
          : `The pair of payout ${v.payoutId} is undone: both entries are outstanding again.`,
      );
    },
    onError: (e) => {
      setKey(newKey('failed-payout'));
      setDone(null);
      setPrompting(isStepUp(e));
    },
  });
  useMutationFailureRouting(act.error);

  const pairs = report.failed_payout_pairs;
  const reconciled = report.reconciled_pairs;
  if (pairs.length === 0 && reconciled.length === 0) return null;
  const locked = report.reconciliation_id !== null;
  const run = (action: Action, payoutId: string) => {
    setDone(null);
    act.mutate({ action, payoutId });
  };

  return (
    <Region heading="Failed Stripe payouts">
      <p className="admin-note">
        Stripe paid these payouts and then reported them as failed, so the books hold the payout and
        its return. When your bank statement shows neither, reconcile the two entries against each
        other. Nothing is posted: both entries stay as they are, and they leave the list of entries
        the bank has not cleared.
      </p>
      {done ? (
        <p className="done" role="status">
          {done}
        </p>
      ) : null}
      {prompting && isStepUp(act.error) ? (
        <StepUpPrompt
          error={act.error}
          why="Reconciling or undoing a failed payout's pair changes what your bank reconciliation counts as cleared, so we ask you to confirm your sign-in first."
          onCancel={() => setPrompting(false)}
        />
      ) : null}
      {act.isError && !isStepUp(act.error) ? (
        <BankRefusal error={act.error} what="change this failed payout" />
      ) : null}

      {pairs.map((p) => (
        <div className="bank-pair" key={p.stripe_payout_id}>
          <h3>
            Payout {p.stripe_payout_id}, <Money value={p.amount} currency={report.currency} />
          </h3>
          <PairEntries
            pair={p}
            label={`Entries of payout ${p.stripe_payout_id}`}
            currency={report.currency}
          />
          {canReconcile && !locked ? (
            <button
              type="button"
              className="secondary"
              aria-label={`Reconcile as a pair, payout ${p.stripe_payout_id}`}
              disabled={act.isPending}
              onClick={() => run('reconcile', p.stripe_payout_id)}
            >
              Reconcile as a pair
            </button>
          ) : null}
        </div>
      ))}
      {pairs.length > 0 && !canReconcile ? (
        <p className="admin-note">
          The Owner, Finance Admin or Accountant reconciles a failed payout's pair.
        </p>
      ) : null}

      {reconciled.length > 0 ? (
        <>
          <h3>Reconciled as a pair</h3>
          {reconciled.map((p) => (
            <div className="bank-pair" key={p.offset_id}>
              <p>
                Payout {p.stripe_payout_id}, <Money value={p.amount} currency={report.currency} />:
                its two entries are reconciled against each other.
              </p>
              <PairEntries
                pair={p}
                label={`Reconciled entries of payout ${p.stripe_payout_id}`}
                currency={report.currency}
              />
              {canReconcile && !locked ? (
                <button
                  type="button"
                  className="secondary"
                  aria-label={`Undo, pair of payout ${p.stripe_payout_id}`}
                  disabled={act.isPending}
                  onClick={() => run('undo', p.stripe_payout_id)}
                >
                  Undo
                </button>
              ) : null}
            </div>
          ))}
        </>
      ) : null}
    </Region>
  );
}
