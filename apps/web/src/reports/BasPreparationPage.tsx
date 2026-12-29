/**
 * BAS preparation (T-0420, ADR-0140 amendment A2 R9, RQ-0247, DL-1564; design §3.6, UC-04, UC-11):
 * the prepared BAS labels of a period and, before them, every lodgement warning — the decreases
 * with GST over $75 whose adjustment note is not held, the day held is tested on (the lodgement
 * day once recorded, T-0419), and the GST / net / GST-inclusive totals to add back or defer — with
 * a link to the listed decreases. Each decrease opens its customer's ledger lines on its entry date
 * (P1). Since T-0427 (ADR-0140 R6, DL-1616, DL-1617) the labels leave those decreases out; the
 * screen lists the decreases carried in from an earlier lodged period, with that period, and
 * reconciles the GST collected control account to 1A with every moved decrease. The lodgement is shown once recorded and can be recorded here (tax.bas.prepare). Every
 * figure is the API's decimal string; nothing is added up in the browser.
 *
 * T-0457 (ADR-0140 A4, RQ-0254, DL-1635, DL-1636): the lodgement block says whether what the BAS
 * reported is stored (at lodgement, or confirmed by the preparer). The lodged-BAS warnings (an
 * attribution that differs from what was claimed, a late or backdated record, an earlier period
 * without a lodgement record, a lodgement to confirm) are shown before the labels, each naming the
 * other period with a link to it and listing its decreases. For a lodgement recorded without a
 * snapshot, a preparer with tax.bas.prepare ticks the decreases that BAS claimed and confirms.
 *
 * T-0464 (ADR-0140 A10, RQ-0257, DL-1739): on a lodged BAS a preparer records what was lodged when
 * it differs from the stored figures: an entered statement, a revision made with the ATO or a
 * correction of a mistyped record. Each is a new version; nothing stored is changed. The versions
 * are listed with the superseded ones marked.
 *
 * T-0460 (RQ-0267, DL-1791): after this period's decreases without a note, the decreases of earlier
 * periods still waiting for their note are listed with their period and where they are claimed once
 * held, so that none is forgotten.
 *
 * T-0465 (ADR-0140 A12, DL-1798..DL-1800): a lodged BAS lists every change of its period since it
 * was recorded, with what it does to the GST, and a preparer answers each: included in a named
 * later BAS, or the lodged BAS revised with the ATO. A later BAS lists the changes it includes and
 * explains them in the GST reconciliation. LedgerForce sends nothing to the ATO.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Money } from '@ledgerforce/ui';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { PageHead, useAccess } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import type {
  AnswerLodgedChanges,
  IncludedChange,
  LodgedPeriod,
  LodgedPeriodChange,
  BasLodgementWarning,
  BasPreparation,
  ConfirmationCandidate,
  GstReconciliation,
  LodgedBasRecordVersion,
  LodgedBasSnapshot,
  LodgedBasWarning,
  MissingAdjustmentNote,
  RecordStatement,
  StatementCandidate,
  CorrectionSource,
  StatementCorrection,
  WaitingDecrease,
} from './client.ts';
import { queryState, ReportFilters, ReportScope, useReportGate } from './common.tsx';
import {
  basDefaultNote,
  basNotStarted,
  basOldestUnrecorded,
  basPeriod,
  booksStartHeading,
  booksStartNotes,
  dayWords,
  localToday,
  reportMessage,
  type RangeSearch,
} from './logic.ts';

/** The ATO's names for the BAS labels, in form order. */
const LABEL_NAMES: readonly (readonly [string, string])[] = [
  ['G1', 'Total sales'],
  ['G2', 'Export sales'],
  ['G3', 'Other GST-free sales'],
  ['G4', 'Input taxed sales'],
  ['G7', 'Adjustments (sales)'],
  ['G10', 'Capital purchases'],
  ['G11', 'Non-capital purchases'],
  ['G13', 'Purchases for making input taxed sales'],
  ['G14', 'Purchases without GST in the price'],
  ['G18', 'Adjustments (purchases)'],
  ['1A', 'GST on sales'],
  ['1B', 'GST on purchases'],
  ['W1', 'Total salary, wages and other payments'],
  ['W2', 'Amount withheld from payments shown at W1'],
];

const SOURCE_WORDS: Record<MissingAdjustmentNote['source_type'], string> = {
  single_supply_cancellation: 'Contract cancellation',
  single_supply_refund: 'Contract refund',
  single_supply_final_invoice: 'Final invoice price reduction',
  single_supply_variation: 'Contract variation',
};

const BASIS_WORDS: Record<BasPreparation['basis'], string> = {
  accrual: 'accruals basis',
  cash: 'cash basis',
};

const NOTES_ID = 'notes-not-held';

/** "1 decrease" or "3 decreases". */
const countWords = (n: number) => `${String(n)} decrease${n === 1 ? '' : 's'}`;

function Warning({ w }: { w: BasLodgementWarning }) {
  const id = useId();
  return (
    <section className="admin-block bas-warning" aria-labelledby={id}>
      <h2 id={id}>Adjustment notes not held</h2>
      <p>{w.message}</p>
      <p className="admin-note">
        {w.lodged_on
          ? `Held on ${dayWords(w.as_at)}, the lodgement day: a note recorded later does not count for this BAS.`
          : `Held on ${dayWords(w.as_at)}: notes issued on or before this day count.`}
      </p>
      <dl className="bas-totals">
        <div>
          <dt>GST left out of this BAS</dt>
          <dd>
            <Money value={w.decrease_tax} />
          </dd>
        </div>
        <div>
          <dt>Net</dt>
          <dd>
            <Money value={w.decrease_net} />
          </dd>
        </div>
        <div>
          <dt>GST-inclusive (G1)</dt>
          <dd>
            <Money value={w.decrease_gross} />
          </dd>
        </div>
      </dl>
      <p>
        <a href={`#${NOTES_ID}`}>
          See the {String(w.count)} decrease{w.count === 1 ? '' : 's'}
        </a>
      </p>
    </section>
  );
}

const ledgerLink = (m: MissingAdjustmentNote) => (
  <Link
    to="/reports/gl-detail"
    search={{ from: m.entry_date, to: m.entry_date, party_id: m.party_id }}
  >
    {m.reference}
  </Link>
);

/**
 * T-0460 (RQ-0267 Findings 3 and 4, DL-1791): decreases of earlier periods still waiting for their
 * adjustment note, with their period, so that none is forgotten. Named as T-0488 names a decrease
 * (contract, decrease, entry date). A period with no lodgement record says only that: the warning
 * above explains it, and the list does not repeat it.
 */
function WaitingForNotes({ bas }: { bas: BasPreparation }) {
  const id = useId();
  const rows = bas.waiting_for_notes ?? [];
  if (rows.length === 0) return null;
  const total = bas.waiting_for_notes_total;
  const lodged = bas.lodgement !== null;
  const title = lodged
    ? 'Earlier decreases waiting for an adjustment note when this BAS was lodged'
    : 'Earlier decreases still waiting for an adjustment note';
  const at = (m: WaitingDecrease) =>
    m.claimed_at === '1b'
      ? 'at 1B, as an adjustment of GST on sales (G1 unchanged)'
      : 'at G1 and 1A';
  // T-0464 re-review 5 v1 (DL-1847): a decrease a lodged record still claims is not carried in.
  const recorded = rows.some((m) => m.lodged_on !== null && m.carry !== 'by_hand');
  const unrecorded = rows.some((m) => m.lodged_on === null && m.carry !== 'by_hand');
  const byHand = rows.some((m) => m.carry === 'by_hand');
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <p className="admin-note">
        {countWords(rows.length).replace(/^./, (c) => c.toUpperCase())} from earlier periods{' '}
        {lodged ? 'had' : rows.length === 1 ? 'has' : 'have'} no adjustment note held for this BAS
        {total ? (
          <>
            {' '}
            (GST <Money value={total.decrease_tax} />)
          </>
        ) : null}
        . {rows.length === 1 ? 'It is' : 'They are'} not in the labels above.
        {/* T-0460 review 1 M1 (DL-1817): only a recorded period's decrease is carried in. */}
        {recorded
          ? ' A decrease of a period recorded as lodged is claimed in the first BAS lodged while its note is held: LedgerForce carries it in then.'
          : null}
        {byHand
          ? ' A decrease a lodged BAS record still claims is not carried in by LedgerForce: once its note is held, check the claim count and claim it by hand if it says so.'
          : null}
        {unrecorded
          ? ' For a decrease of a period with no lodgement record: get the note. If the BAS for that period was lodged, record the lodgement: until then nothing carries it forward (a decrease never claimed overpays GST).'
          : null}
      </p>
      {bas.waiting_notice ? <p className="admin-note">{bas.waiting_notice}</p> : null}
      <table className="admin-table report-aged bas-waiting" aria-label={title}>
        <thead>
          <tr>
            <th scope="col">Contract</th>
            <th scope="col">Decrease</th>
            <th scope="col">Period</th>
            <th scope="col">Entry date</th>
            <th scope="col" className="num">
              Net
            </th>
            <th scope="col" className="num">
              GST
            </th>
            <th scope="col">Next step</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => (
            <tr key={`${m.source_type}:${m.source_id}`}>
              <th scope="row" data-label="Contract">
                {ledgerLink(m)}
                {/* Review 1 m3: the customer tells apart contracts with the same reference. */}
                {m.party_name ? <span className="bas-waiting-party">{m.party_name}</span> : null}
              </th>
              <td data-label="Decrease">{SOURCE_WORDS[m.source_type]}</td>
              <td data-label="Period">
                {dayWords(m.period_from)} to {dayWords(m.period_to)},{' '}
                {m.lodged_on ? `lodged ${dayWords(m.lodged_on)}` : 'no lodgement record'}
              </td>
              <td data-label="Entry date">{dayWords(m.entry_date)}</td>
              <td data-label="Net" className="num">
                <Money value={m.decrease_net} />
              </td>
              <td data-label="GST" className="num">
                <Money value={m.decrease_tax} />
              </td>
              <td data-label="Next step">
                {m.carry === 'by_hand'
                  ? 'Get the note. Then check the claim count here: LedgerForce does not carry this one in by itself.'
                  : m.lodged_on !== null
                    ? `Get the note. Once it is held, LedgerForce carries the decrease into the first BAS lodged, ${at(m)}.`
                    : `Get the note. If the BAS for that period was lodged, record the lodgement: until then nothing carries it forward. Then it is claimed ${at(m)}.`}
                {m.note_no && m.note_issued_on
                  ? lodged
                    ? ` Note ${m.note_no} was issued ${dayWords(m.note_issued_on)} and recorded after this BAS was lodged: it counts from the next BAS.`
                    : ` Note ${m.note_no} is dated ${dayWords(m.note_issued_on)}, after ${dayWords(bas.held_on)}: it counts from ${dayWords(m.note_issued_on)}.`
                  : null}
                {m.claimed_now_in
                  ? ` Since this BAS was lodged, the record of the BAS for ${dayWords(m.claimed_now_in.from)} to ${dayWords(m.claimed_now_in.to)} says it claimed this decrease.`
                  : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Reconciliation({ r, basis }: { r: GstReconciliation; basis: BasPreparation['basis'] }) {
  const id = useId();
  const rows: readonly (readonly [string, string])[] = [
    ['GST collected in the ledger for this period', r.gst_control],
    ['Add: GST of decreases left out of this BAS', r.excluded_tax],
    ['Less: GST of decreases carried in', r.carried_in_tax],
    ['GST collected after the moved decreases', r.control_after_moves],
    ['1A as reported, before presentation', r.reported_1a],
    // T-0456 (DL-1750): GST-ADJ decreases of GST collected are at 1B, so not in 1A; shown when any.
    ...(r.adjustment_1b !== undefined && !/^-?0*(\.0*)?$/.test(r.adjustment_1b)
      ? ([
          ['Less: decreasing adjustments of GST collected reported at 1B', r.adjustment_1b],
        ] as const)
      : []),
    // T-0465 (ADR-0140 A12): changes of earlier lodged periods this BAS includes.
    ...(r.included_changes_tax !== undefined && !/^-?0*(\.0*)?$/.test(r.included_changes_tax)
      ? ([
          [
            'Add: GST of changes of earlier lodged periods included in this BAS',
            r.included_changes_tax,
          ],
        ] as const)
      : []),
    ['Difference not explained by the moved decreases', r.unexplained],
  ];
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>GST reconciliation</h2>
      <p className="admin-note">
        Decreases with GST over $75 are reported in the first BAS lodged while their adjustment note
        is held, so the GST collected account and 1A can differ by those decreases. Decreasing
        adjustments reported at 1B (for example under the ATO adjustment setting) are in the GST
        collected account but not in 1A, so they are deducted from 1A before the difference.
      </p>
      {basis === 'cash' ? (
        // T-0456 accounting review m1 (DL-1766): on the cash basis 1A follows payments, the
        // GST collected account follows invoices.
        <p className="admin-note">
          On the cash basis the GST collected account includes the GST of invoices and credit notes
          as they are issued, while 1A includes it only as they are paid or refunded. GST on
          invoices not yet paid, or paid in another period, therefore also shows in the difference
          below; check any amount there against your unpaid and part-paid invoices.
        </p>
      ) : null}
      <table className="admin-table report-aged bas-recon" aria-label="GST reconciliation">
        <thead>
          <tr>
            <th scope="col">Line</th>
            <th scope="col" className="num">
              Amount
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, value]) => (
            <tr key={name}>
              <th scope="row" data-label="Line">
                {name}
              </th>
              <td data-label="Amount" className="num">
                <Money value={value} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {r.changes_since_lodgement !== undefined &&
      !/^-?0*(\.0*)?$/.test(r.changes_since_lodgement) ? (
        <p className="admin-note">
          The ledger for this period has changed since its BAS was recorded as lodged: GST of{' '}
          <Money value={r.changes_since_lodgement.replace(/^-/, '')} />{' '}
          {r.changes_since_lodgement.startsWith('-') ? 'less' : 'more'} than lodged. See the changes
          listed above; the figures here are today&apos;s.
        </p>
      ) : null}
      {r.moved.length > 0 ? (
        <ul className="bas-moved">
          {r.moved.map((m) => (
            <li key={`${m.direction}:${m.source_type}:${m.source_id}`}>
              {m.direction === 'excluded' ? 'Left out: ' : 'Carried in: '}
              {ledgerLink(m)}, {SOURCE_WORDS[m.source_type].toLowerCase()} of{' '}
              {dayWords(m.entry_date)}
              {m.source_from && m.source_to
                ? `, from the BAS for ${dayWords(m.source_from)} to ${dayWords(m.source_to)}`
                : ''}
              , GST <Money value={m.decrease_tax} />
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

const LODGED_TITLES: Record<LodgedBasWarning['code'], string> = {
  LODGED_ATTRIBUTION_DIFFERS: 'Lodged BAS: attribution differs',
  LODGEMENT_RECORDED_LATE: 'Lodged BAS: recorded late',
  EARLIER_PERIOD_NOT_LODGED: 'Earlier period without a lodgement record',
  LODGEMENT_NEEDS_CONFIRMATION: 'Lodged BAS: confirm its decreases',
  CARRIED_PAST_UNRECORDED_PERIOD: 'Carried past a period without a lodgement record',
  CARRY_ASSUMED_BY_UNCONFIRMED:
    'Not carried: an unconfirmed lodgement is assumed to have claimed it',
  LATER_PERIOD_NOT_RECORDED: 'Later period without a lodgement record',
  PERIOD_OVERLAPS_LODGEMENT: 'Overlaps a recorded lodgement',
  // T-0488 re-review 2 X8 (DL-1747): a heading an owner understands.
  STORED_CLAIM_AFTER_LODGEMENT_DAY: 'Check a BAS that was recorded late',
  // T-0464 review 1 (ADR-0140 A11).
  CLAIMED_IN_ANOTHER_BAS: 'Left out: another BAS claimed it',
  DECREASE_CLAIMED_TWICE: 'Claimed twice: GST under-paid',
  STATEMENT_LABELS_DIFFER: 'Check the labels entered as lodged',
  REVISIONS_OUT_OF_ORDER: 'Check the order of the revisions',
  // T-0464 re-review 4 u2 (DL-1840).
  DECREASE_CLAIM_COUNT: 'Not claimed exactly once: check the claim count',
  LABEL_CORRECTION_UNCHECKED: 'A label correction LedgerForce cannot check',
  STATEMENT_LABELS_INCOMPLETE: 'Enter 1A and 1B as lodged',
  // T-0465 (ADR-0140 A12, DL-1798).
  LODGED_PERIOD_CHANGED: 'A lodged BAS period changed after it was recorded',
};

function ConfirmForm({
  bas,
  candidates,
  onDone,
}: {
  bas: BasPreparation;
  candidates: readonly ConfirmationCandidate[];
  onDone: () => void;
}) {
  const { reports } = useServices();
  const base = useId();
  const [claimed, setClaimed] = useState<ReadonlySet<string>>(() => new Set());
  const [key] = useState(() => `bas-confirm-${crypto.randomUUID()}`);
  const keyOf = (c: ConfirmationCandidate) => `${c.source_type}:${c.source_id}`;
  const m = useMutation({
    mutationFn: () =>
      reports.confirmLodgement(
        bas.lodgement?.lodgement_id ?? '',
        {
          company_id: bas.company_id,
          claimed: candidates
            .filter((c) => claimed.has(keyOf(c)))
            .map((c) => ({ source_type: c.source_type, source_id: c.source_id })),
        },
        key,
      ),
    onSuccess: onDone,
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <form
      className="bas-confirm"
      aria-label="Confirm the decreases this BAS claimed"
      onSubmit={submit}
    >
      <p className="admin-note">
        Tick each decrease that was included in the figures you lodged. Leave it unticked if it was
        left out: it is then carried into the first BAS lodged while its note is held.
      </p>
      <ul className="bas-confirm-list">
        {candidates.map((c, i) => (
          <li key={keyOf(c)}>
            <input
              id={`${base}-${String(i)}`}
              type="checkbox"
              checked={claimed.has(keyOf(c))}
              onChange={(e) => {
                const next = new Set(claimed);
                if (e.target.checked) next.add(keyOf(c));
                else next.delete(keyOf(c));
                setClaimed(next);
              }}
            />{' '}
            <label htmlFor={`${base}-${String(i)}`}>
              {c.reference}, {SOURCE_WORDS[c.source_type].toLowerCase()} of {dayWords(c.entry_date)}
              {c.kind === 'carried_in' ? ' (from an earlier BAS)' : ''}, GST{' '}
              <Money value={c.decrease_tax} />: claimed in this BAS
            </label>
          </li>
        ))}
      </ul>
      <div className="actions">
        <button type="submit" className="secondary" disabled={m.isPending}>
          Confirm decreases
        </button>
      </div>
      {m.isError ? (
        <p className="admin-note" role="alert">
          {reportMessage(m.error)}
        </p>
      ) : null}
    </form>
  );
}

const STATEMENT_WORDS: Record<RecordStatement['kind'], string> = {
  entered: 'Entered by the preparer as lodged',
  revision: 'Revised with the ATO',
  correction: 'Corrected by the preparer (the earlier record was mistyped)',
};

const ORIGIN_WORDS: Record<LodgedBasSnapshot['origin'], string> = {
  at_lodgement: 'Prepared by LedgerForce when recorded',
  preparer_confirmed: 'Decreases confirmed by the preparer',
  entered: 'Entered as lodged',
  revision: 'Revision',
  correction: 'Correction',
};

/** T-0464 review 1 M5: a version's labels as presented on the BAS, or "Not recorded". */
function labelsWords(h: LodgedBasRecordVersion): string {
  const l = h.presented_labels;
  if (!l || Object.keys(l).length === 0) return 'Not recorded';
  const words = LABEL_NAMES.filter(([code]) => l[code] !== undefined)
    .map(([code]) => `${code} ${(l[code] ?? '').replace(/(\.\d\d)00$/, '$1')}`)
    .join(', ');
  return h.label_form === 'raw' ? `${words} (prepared by LedgerForce)` : words;
}

/**
 * T-0464: every version of the lodgement record, oldest first, with the labels each stored (review
 * 1 M5: an auditor sees what was recorded as lodged, without the form).
 */
function RecordHistory({ snapshot }: { snapshot: LodgedBasSnapshot }) {
  const history = snapshot.history ?? [];
  if (history.length === 0) return null;
  return (
    <table className="admin-table bas-history" aria-label="Versions of the lodgement record">
      <thead>
        <tr>
          <th scope="col">Version</th>
          <th scope="col">Record</th>
          <th scope="col">Lodged on</th>
          <th scope="col">Recorded on</th>
          <th scope="col">Labels</th>
          <th scope="col">Reason</th>
          <th scope="col">Status</th>
        </tr>
      </thead>
      <tbody>
        {history.map((h) => (
          <tr key={h.version}>
            <td data-label="Version">{h.version}</td>
            <td data-label="Record">
              {ORIGIN_WORDS[h.origin]}
              {h.revised_on ? ` on ${dayWords(h.revised_on)}` : ''}
              {h.ato_reference ? ` (ATO reference ${h.ato_reference})` : ''}
            </td>
            <td data-label="Lodged on">{dayWords(h.lodged_on)}</td>
            <td data-label="Recorded on">{dayWords(h.recorded_on)}</td>
            <td data-label="Labels">{labelsWords(h)}</td>
            <td data-label="Reason">{h.reason ?? '—'}</td>
            <td data-label="Status">{h.superseded ? 'Superseded' : 'Current'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * T-0464 re-review 2: the corrections of earlier BASs the effective record includes (what this BAS
 * reported for them), so the preparer and an auditor see them with the record.
 */
const ZERO = /^-?0*(\.0*)?$/;

/** What a change's answer says, in words (T-0465). */
function changeStatus(c: LodgedPeriodChange): string {
  const twice =
    c.count > 1 ? ' Dealt with twice: check it with your registered tax or BAS agent.' : '';
  const a = c.answer;
  if (a?.answer === 'included_later' && a.later_from && a.later_to) {
    const named = `the BAS for ${dayWords(a.later_from)} to ${dayWords(a.later_to)}`;
    if (a.left_out) return `Left out of ${named} as recorded: answer again.${twice}`;
    if (a.final) return `Included in ${named}.${twice}`;
    return `To be included in ${named}.${twice}`;
  }
  if (a?.answer === 'revised') return `Dealt with by the revision recorded.${twice}`;
  if (c.included_in.length > 0) return `Included in a later lodged BAS record.${twice}`;
  if (c.needs_answer) return 'Needs an answer';
  return 'Cancels out with its reversal: no answer needed';
}

/**
 * T-0465 (ADR-0140 A12, DL-1799): the changes of a lodged BAS's period since it was recorded, and
 * the form that answers them. Figures are the API's; nothing is added up here.
 */
function LodgedPeriodChanges({
  bas,
  lp,
  onDone,
}: {
  bas: BasPreparation;
  lp: LodgedPeriod;
  onDone: () => void;
}) {
  const id = useId();
  const access = useAccess();
  if (lp.changes.length === 0) return null;
  const under = !lp.gst_change.startsWith('-');
  return (
    <section className="admin-block bas-warning" aria-labelledby={id}>
      <h2 id={id}>Changes since this BAS was recorded as lodged</h2>
      <p className="admin-note">
        {lp.identified_by === 'inputs'
          ? 'Each change is found by what the lodgement record included, not by when it was posted: an entry or payment dated in this period that the BAS did not include.'
          : 'This lodgement was recorded before LedgerForce kept what a BAS included, so changes are found by when they were posted: the list may show too much. Check each against the BAS as lodged.'}{' '}
        The BAS as lodged is not changed. Answer each change: included in a later BAS, or this BAS
        revised with the ATO. LedgerForce does not send anything to the ATO.
      </p>
      {ZERO.test(lp.gst_change) ? null : (
        <p>
          GST {under ? 'under-paid' : 'over-paid'} on this BAS as lodged:{' '}
          <Money value={lp.gst_change.replace(/^-/, '')} />.{' '}
          {under
            ? 'Ask your registered tax or BAS agent whether a later BAS can carry it or this one must be revised.'
            : 'A later BAS may claim it back, or this one may be revised; ask your registered tax or BAS agent.'}
        </p>
      )}
      <table
        className="admin-table report-aged bas-lodged-changes"
        aria-label="Changes since this BAS was recorded"
      >
        <thead>
          <tr>
            <th scope="col">Entry</th>
            <th scope="col">Dated</th>
            <th scope="col" className="num">
              GST payable
            </th>
            <th scope="col">Answer</th>
          </tr>
        </thead>
        <tbody>
          {lp.changes.map((c) => (
            <tr key={c.key}>
              <th scope="row" data-label="Entry">
                {c.entry_no ?? (c.kind === 'allocation' ? 'Payment applied' : 'Entry')}
                {c.memo ? `, ${c.memo}` : ''}
              </th>
              <td data-label="Dated">{dayWords(c.date)}</td>
              <td data-label="GST payable" className="num">
                <Money value={c.gst} />
              </td>
              <td data-label="Answer">{changeStatus(c)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {access.can('tax.bas.prepare') ? (
        <AnswerChangesForm bas={bas} lp={lp} onDone={onDone} />
      ) : null}
    </section>
  );
}

function AnswerChangesForm({
  bas,
  lp,
  onDone,
}: {
  bas: BasPreparation;
  lp: LodgedPeriod;
  onDone: () => void;
}) {
  const { reports } = useServices();
  const base = useId();
  const open = lp.changes.filter(
    (c) => c.included_in.length === 0 && (c.needs_answer || (c.answer !== null && !c.answer.final)),
  );
  const revision = bas.snapshot?.origin === 'revision' ? bas.snapshot.snapshot_id : null;
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [answer, setAnswer] = useState<AnswerLodgedChanges['answer']>('included_later');
  const [laterFrom, setLaterFrom] = useState('');
  const [laterTo, setLaterTo] = useState('');
  const [reason, setReason] = useState('');
  const [key, setKey] = useState(() => `bas-answer-${crypto.randomUUID()}`);
  const m = useMutation({
    mutationFn: () =>
      reports.answerLodgedChanges(
        lp.lodgement_id,
        {
          company_id: bas.company_id,
          keys: open.filter((c) => picked.has(c.key)).map((c) => c.key),
          answer,
          ...(answer === 'included_later' ? { later_from: laterFrom, later_to: laterTo } : {}),
          ...(answer === 'revised' && revision ? { statement_id: revision } : {}),
          reason: reason.trim(),
        },
        key,
      ),
    onSuccess: () => {
      setKey(`bas-answer-${crypto.randomUUID()}`);
      setPicked(new Set());
      onDone();
    },
    onError: () => {
      setKey(`bas-answer-${crypto.randomUUID()}`);
    },
  });
  if (open.length === 0) return null;
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <form className="bas-statement" aria-label="Answer the changes" onSubmit={submit}>
      <h3>Answer the changes</h3>
      {lp.revised_matches_today && revision ? (
        <p className="admin-note" role="note">
          The revision recorded for this BAS equals today&apos;s figures. If it included these
          changes, answer them as dealt with by the revision.
        </p>
      ) : null}
      <fieldset>
        <legend>Changes to answer</legend>
        <ul className="bas-confirm-list">
          {open.map((c, i) => (
            <li key={c.key}>
              <input
                id={`${base}-ch-${String(i)}`}
                type="checkbox"
                checked={picked.has(c.key)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(c.key);
                  else next.delete(c.key);
                  setPicked(next);
                }}
              />{' '}
              <label htmlFor={`${base}-ch-${String(i)}`}>
                {c.entry_no ?? 'The entry'} dated {dayWords(c.date)}, GST payable{' '}
                <Money value={c.gst} />
              </label>
            </li>
          ))}
        </ul>
      </fieldset>
      <fieldset>
        <legend>How it is dealt with</legend>
        <div>
          <input
            id={`${base}-later`}
            type="radio"
            name={`${base}-answer`}
            checked={answer === 'included_later'}
            onChange={() => {
              setAnswer('included_later');
            }}
          />{' '}
          <label htmlFor={`${base}-later`}>
            Included in a later BAS not yet lodged, where the ATO allows (it can be changed until
            that BAS is recorded as lodged)
          </label>
        </div>
        <div>
          <input
            id={`${base}-revised`}
            type="radio"
            name={`${base}-answer`}
            disabled={!revision}
            checked={answer === 'revised'}
            onChange={() => {
              setAnswer('revised');
            }}
          />{' '}
          <label htmlFor={`${base}-revised`}>
            This BAS was revised with the ATO
            {revision ? '' : ' (record the revision above first)'}
          </label>
        </div>
      </fieldset>
      {answer === 'included_later' ? (
        <div className="bas-statement-labels">
          <div className="field">
            <label htmlFor={`${base}-from`}>Later BAS from</label>
            <input
              id={`${base}-from`}
              type="date"
              value={laterFrom}
              onChange={(e) => {
                setLaterFrom(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${base}-to`}>Later BAS to</label>
            <input
              id={`${base}-to`}
              type="date"
              value={laterTo}
              onChange={(e) => {
                setLaterTo(e.target.value);
              }}
            />
          </div>
        </div>
      ) : null}
      <div className="field">
        <label htmlFor={`${base}-reason`}>Reason</label>
        <textarea
          id={`${base}-reason`}
          maxLength={500}
          rows={2}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
          }}
        />
      </div>
      <div className="actions">
        <button type="submit" className="secondary" disabled={m.isPending || picked.size === 0}>
          Record the answer
        </button>
      </div>
      {m.isError ? (
        <p className="admin-note" role="alert">
          {reportMessage(m.error)}
        </p>
      ) : null}
    </form>
  );
}

/** T-0465: the changes of earlier lodged periods this BAS includes, as answered there. */
function IncludedChanges({ list }: { list: readonly IncludedChange[] }) {
  const id = useId();
  if (list.length === 0) return null;
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>Changes of earlier lodged periods included in this BAS</h2>
      <p className="admin-note">
        Each was answered on the earlier BAS&apos;s page as included here. They are in the labels
        above and in the GST reconciliation below.
      </p>
      <table
        className="admin-table report-aged bas-included-changes"
        aria-label="Changes of earlier lodged periods included"
      >
        <thead>
          <tr>
            <th scope="col">Dated</th>
            <th scope="col">From the BAS for</th>
            <th scope="col" className="num">
              GST payable
            </th>
          </tr>
        </thead>
        <tbody>
          {list.map((c) => (
            <tr key={`${c.source_lodgement_id}:${c.key}`}>
              <th scope="row" data-label="Dated">
                {dayWords(c.date)}
              </th>
              <td data-label="From the BAS for">
                {dayWords(c.source_from)} to {dayWords(c.source_to)}
              </td>
              <td data-label="GST payable" className="num">
                <Money value={c.gst} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function IncludedCorrections({
  snapshot,
  sources,
}: {
  snapshot: LodgedBasSnapshot;
  sources: readonly CorrectionSource[];
}) {
  const list = (snapshot.corrections ?? []).filter(
    (c) => c.kind === 'labels' || c.kind === 'double_claim',
  );
  if (list.length === 0) return null;
  const named = (id: string) => {
    const x = sources.find((s) => s.lodgement_id === id);
    return x ? `the BAS for ${dayWords(x.from)} to ${dayWords(x.to)}` : 'an earlier BAS';
  };
  const cents = (v: string) => v.replace(/^-/, '').replace(/(\.\d\d)00$/, '$1');
  return (
    <ul className="admin-note" aria-label="Corrections of earlier BASs in this record">
      {list.map((c) => (
        <li key={`${c.source_lodgement_id}:${c.kind}:${'source_id' in c ? c.source_id : ''}`}>
          {c.kind === 'labels'
            ? `$${cents(c.amount)} ${c.amount.startsWith('-') ? 'less' : 'more'} GST for ${named(c.source_lodgement_id)} (a difference of its labels)`
            : `$${'amount' in c ? cents(c.amount) : ''} more GST for ${named(c.source_lodgement_id)}: a decrease it claimed twice, paid back`}
        </li>
      ))}
    </ul>
  );
}

/** One correction of an earlier BAS in the statement form (re-review 2). */
interface CorrectionRow {
  source: string;
  kind: 'labels' | 'double_claim';
  /** Labels: more GST on this BAS (else less). */
  more: boolean;
  amount: string;
  /** Double claim: `<source type>:<source id>` of a decrease the earlier BAS's record claims. */
  decrease: string;
}

/**
 * T-0464 re-review 2 (ADR-0140 A13): the GST of earlier lodged BASs this BAS reported, as the
 * warnings advise: a label difference reported as more or less GST, or a double claim paid back.
 * Recorded with the statement; nothing posts.
 */
function CorrectionsFieldset({
  base,
  sources,
  candidates,
  rows,
  onChange,
}: {
  base: string;
  sources: readonly CorrectionSource[];
  candidates: readonly StatementCandidate[];
  rows: readonly CorrectionRow[];
  onChange: (rows: CorrectionRow[]) => void;
}) {
  const set = (i: number, patch: Partial<CorrectionRow>) => {
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  };
  const first = sources[0];
  const decreaseWords = (d: { source_type: string; source_id: string; decrease_tax: string }) => {
    const c = candidates.find(
      (x) => x.source_type === d.source_type && x.source_id === d.source_id,
    );
    return c ? `The ${c.reference} decrease of ${dayWords(c.entry_date)}` : 'A decrease';
  };
  return (
    <fieldset>
      <legend>Corrections of earlier BASs this BAS reported</legend>
      <p className="admin-note">
        If this BAS reported GST to correct an earlier BAS, as a warning advised (a label
        difference, or a decrease claimed twice and paid back here), record it so the warning on the
        earlier BAS ends. Leave this empty if it did not.
      </p>
      {rows.map((r, i) => {
        const source = sources.find((x) => x.lodgement_id === r.source);
        const id = `${base}-corr-${String(i)}`;
        return (
          <div
            className="bas-correction"
            key={id}
            role="group"
            aria-label={`Correction ${String(i + 1)}`}
          >
            <div className="field">
              <label htmlFor={`${id}-source`}>Earlier BAS</label>
              <select
                id={`${id}-source`}
                value={r.source}
                onChange={(e) => {
                  set(i, { source: e.target.value, decrease: '' });
                }}
              >
                {sources.map((x) => (
                  <option key={x.lodgement_id} value={x.lodgement_id}>
                    {dayWords(x.from)} to {dayWords(x.to)}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={`${id}-kind`}>What this BAS reported for it</label>
              <select
                id={`${id}-kind`}
                value={r.kind}
                onChange={(e) => {
                  set(i, { kind: e.target.value === 'double_claim' ? 'double_claim' : 'labels' });
                }}
              >
                <option value="labels">A GST difference of its labels</option>
                <option value="double_claim">A decrease it claimed twice, paid back here</option>
              </select>
            </div>
            {r.kind === 'labels' ? (
              <>
                <div className="field">
                  <label htmlFor={`${id}-dir`}>Reported on this BAS as</label>
                  <select
                    id={`${id}-dir`}
                    value={r.more ? 'more' : 'less'}
                    onChange={(e) => {
                      set(i, { more: e.target.value === 'more' });
                    }}
                  >
                    <option value="less">Less GST (the earlier BAS over-paid)</option>
                    <option value="more">More GST (the earlier BAS under-paid)</option>
                  </select>
                </div>
                <div className="field">
                  <label htmlFor={`${id}-amount`}>GST amount</label>
                  <input
                    id={`${id}-amount`}
                    type="text"
                    inputMode="decimal"
                    value={r.amount}
                    onChange={(e) => {
                      set(i, { amount: e.target.value });
                    }}
                  />
                </div>
              </>
            ) : (
              <div className="field">
                <label htmlFor={`${id}-decrease`}>Decrease paid back (its GST)</label>
                <select
                  id={`${id}-decrease`}
                  value={r.decrease}
                  onChange={(e) => {
                    set(i, { decrease: e.target.value });
                  }}
                >
                  <option value="">Choose a decrease claimed twice</option>
                  {/* Re-review 4 u3: a payback the row holds is always shown (it is sent). */}
                  {r.decrease &&
                  !(source?.claimed ?? []).some(
                    (d) => `${d.source_type}:${d.source_id}` === r.decrease,
                  ) ? (
                    <option value={r.decrease}>
                      A decrease paid back in this record, GST of $
                      {r.amount.replace(/(\.\d\d)00$/, '$1')}
                    </option>
                  ) : null}
                  {(source?.claimed ?? []).map((d) => (
                    <option
                      key={`${d.source_type}:${d.source_id}`}
                      value={`${d.source_type}:${d.source_id}`}
                    >
                      {decreaseWords(d)}, GST of ${d.decrease_tax.replace(/(\.\d\d)00$/, '$1')}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onChange(rows.filter((_, j) => j !== i));
              }}
            >
              Remove correction {i + 1}
            </button>
          </div>
        );
      })}
      {first ? (
        <button
          type="button"
          className="secondary"
          onClick={() => {
            onChange([
              ...rows,
              { source: first.lodgement_id, kind: 'labels', more: false, amount: '', decrease: '' },
            ]);
          }}
        >
          Add a correction of an earlier BAS
        </button>
      ) : null}
    </fieldset>
  );
}

/**
 * T-0464: record what a lodged BAS reported when it differs from the stored record. Decreases are
 * named by contract reference and date (as the warnings do, T-0488 DL-1747).
 */
function StatementForm({
  bas,
  snapshot,
  candidates,
  onDone,
}: {
  bas: BasPreparation;
  snapshot: LodgedBasSnapshot | null;
  candidates: readonly StatementCandidate[];
  onDone: () => void;
}) {
  const { reports } = useServices();
  const base = useId();
  const keyOf = (c: { source_type: string; source_id: string }) =>
    `${c.source_type}:${c.source_id}`;
  const [kind, setKind] = useState<RecordStatement['kind']>('entered');
  const [revisedOn, setRevisedOn] = useState('');
  const [lodgedOn, setLodgedOn] = useState(bas.lodgement?.lodged_on ?? '');
  const [reason, setReason] = useState('');
  const [lodgedWithAto, setLodgedWithAto] = useState(false);
  const [atoReference, setAtoReference] = useState('');
  const [latestConfirmed, setLatestConfirmed] = useState(false);
  // Re-review 2 R1/R2: corrections of earlier BASs this BAS reported, prefilled from the record.
  const sources = bas.correction_sources ?? [];
  const [corrections, setCorrections] = useState<CorrectionRow[]>(() =>
    (snapshot?.corrections ?? []).flatMap((c): CorrectionRow[] =>
      c.kind === 'labels'
        ? [
            {
              source: c.source_lodgement_id,
              kind: 'labels',
              more: !c.amount.startsWith('-'),
              amount: c.amount.replace(/^-/, '').replace(/(\.\d\d)00$/, '$1'),
              decrease: '',
            },
          ]
        : c.kind === 'double_claim'
          ? [
              {
                source: c.source_lodgement_id,
                kind: 'double_claim',
                more: true,
                amount: c.amount,
                decrease: `${c.source_type}:${c.source_id}`,
              },
            ]
          : [],
    ),
  );
  // Review 1 B1/M5: prefilled with the stored labels as presented on the BAS; empty where none
  // were stored (never today's prepared figures). Only the labels filled in are sent.
  const [labels, setLabels] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      LABEL_NAMES.map(([code]) => [
        code,
        snapshot?.presented_labels?.[code]?.replace(/(\.\d\d)00$/, '$1') ?? '',
      ]),
    ),
  );
  // Review 1 M3: the decreases the preparer answered for; a prefilled tick left alone is no answer.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  // Re-review 3 m1: `checked` is sent only when the person changed an answer; otherwise a
  // correction keeps the answers of the version it corrects.
  const [answersChanged, setAnswersChanged] = useState(false);
  const [claimed, setClaimed] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        (snapshot?.decreases ?? []).filter((d) => d.treatment !== 'excluded').map((d) => keyOf(d)),
      ),
  );
  const [key, setKey] = useState(() => `bas-statement-${crypto.randomUUID()}`);
  const m = useMutation({
    mutationFn: () =>
      reports.recordStatement(
        bas.lodgement?.lodgement_id ?? '',
        {
          company_id: bas.company_id,
          kind,
          reason: reason.trim(),
          ...(kind === 'revision' && revisedOn ? { revised_on: revisedOn } : {}),
          ...(kind === 'correction' && lodgedOn ? { lodged_on: lodgedOn } : {}),
          ...(kind === 'revision'
            ? {
                lodged_with_ato: lodgedWithAto,
                ...(atoReference.trim() ? { ato_reference: atoReference.trim() } : {}),
                ...(latestConfirmed ? { latest_confirmed: true } : {}),
              }
            : {}),
          corrections: corrections.map((c): StatementCorrection => {
            if (c.kind === 'labels') {
              return {
                kind: 'labels',
                source_lodgement_id: c.source,
                amount: `${c.more ? '' : '-'}${c.amount.trim()}`,
              };
            }
            const [sourceType = '', sourceId = ''] = c.decrease.split(':');
            const claim = sources
              .find((x) => x.lodgement_id === c.source)
              ?.claimed.find((d) => d.source_type === sourceType && d.source_id === sourceId);
            return {
              kind: 'double_claim',
              source_lodgement_id: c.source,
              source_type: sourceType,
              source_id: sourceId,
              amount: (claim?.decrease_tax ?? c.amount).replace(/(\.\d\d)00$/, '$1'),
            };
          }),
          ...(Object.values(labels).some((v) => v.trim() !== '')
            ? {
                labels: Object.fromEntries(
                  Object.entries(labels)
                    .filter(([, v]) => v.trim() !== '')
                    .map(([k, v]) => [k, v.trim()]),
                ),
              }
            : {}),
          claimed: candidates
            .filter((c) => claimed.has(keyOf(c)))
            .map((c) => ({ source_type: c.source_type, source_id: c.source_id })),
          ...(answersChanged
            ? {
                checked: candidates
                  .filter((c) => answered.has(keyOf(c)))
                  .map((c) => ({ source_type: c.source_type, source_id: c.source_id })),
              }
            : {}),
        },
        key,
      ),
    onSuccess: onDone,
    // A refused statement may be sent again after it is fixed: a new key for the next attempt.
    onError: () => {
      setKey(`bas-statement-${crypto.randomUUID()}`);
    },
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate();
  };
  const kinds: [RecordStatement['kind'], string][] = [
    ['entered', 'Entered: the BAS as lodged differs from these figures'],
    ['revision', 'Revision: the BAS was revised with the ATO'],
    ['correction', 'Correction: this record was mistyped (for example the lodgement day)'],
  ];
  return (
    <form
      className="bas-statement"
      aria-label="Record what was lodged"
      aria-describedby={`${base}-about`}
      onSubmit={submit}
    >
      <h3>Record what was lodged</h3>
      <p className="admin-note" id={`${base}-about`}>
        If the BAS as lodged, or as revised with the ATO, differs from the record above, enter it
        here, even if what was lodged was wrong: LedgerForce then warns until it is dealt with.
        Records are never changed: this adds a new version, and later BASs follow the latest.
        LedgerForce does not send anything to the ATO.
      </p>
      <fieldset>
        <legend>What this record is</legend>
        {kinds.map(([k, words]) => (
          <div key={k}>
            <input
              id={`${base}-kind-${k}`}
              type="radio"
              name={`${base}-kind`}
              checked={kind === k}
              onChange={() => {
                setKind(k);
              }}
            />{' '}
            <label htmlFor={`${base}-kind-${k}`}>{words}</label>
          </div>
        ))}
      </fieldset>
      {kind === 'revision' ? (
        <>
          <p className="admin-note" role="note">
            LedgerForce does not send anything to the ATO. Lodge the revision with the ATO first,
            then record it here. Once recorded, the next BAS follows it: a decrease the revision
            leaves out is claimed there.
          </p>
          <div className="field">
            <input
              id={`${base}-ato`}
              type="checkbox"
              checked={lodgedWithAto}
              onChange={(e) => {
                setLodgedWithAto(e.target.checked);
              }}
            />{' '}
            <label htmlFor={`${base}-ato`}>This revision was lodged with the ATO</label>
          </div>
          <div className="field">
            <label htmlFor={`${base}-revised`}>Revised with the ATO on</label>
            <input
              id={`${base}-revised`}
              type="date"
              value={revisedOn}
              onChange={(e) => {
                setRevisedOn(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <label htmlFor={`${base}-ato-ref`}>ATO reference (optional)</label>
            <input
              id={`${base}-ato-ref`}
              type="text"
              maxLength={50}
              value={atoReference}
              onChange={(e) => {
                setAtoReference(e.target.value);
              }}
            />
          </div>
          <div className="field">
            <input
              id={`${base}-latest`}
              type="checkbox"
              checked={latestConfirmed}
              onChange={(e) => {
                setLatestConfirmed(e.target.checked);
              }}
            />{' '}
            <label htmlFor={`${base}-latest`}>
              This is the latest revision the ATO holds (tick it if an earlier recorded revision has
              a later revision day)
            </label>
          </div>
        </>
      ) : null}
      {kind === 'correction' ? (
        <div className="field">
          <label htmlFor={`${base}-lodged`}>Lodged on</label>
          <input
            id={`${base}-lodged`}
            type="date"
            value={lodgedOn}
            onChange={(e) => {
              setLodgedOn(e.target.value);
            }}
          />
        </div>
      ) : null}
      <fieldset>
        <legend>{kind === 'revision' ? 'Labels as revised' : 'Labels as lodged'}</legend>
        <p className="admin-note">
          As shown on the BAS: whole dollars or dollars and cents, no negative figures. Leave a
          label empty if you do not have it, and type 0 for a nil label: with 1A or 1B empty,
          LedgerForce cannot compare the GST.
          {kind === 'correction'
            ? ' A correction with every label empty keeps the labels already recorded.'
            : ' With every label empty, no labels are recorded for this version.'}
        </p>
        <div className="bas-statement-labels">
          {LABEL_NAMES.map(([code, name]) => (
            <div className="field" key={code}>
              <label htmlFor={`${base}-label-${code}`}>
                {code} {name}
              </label>
              <input
                id={`${base}-label-${code}`}
                type="text"
                inputMode="decimal"
                value={labels[code] ?? ''}
                onChange={(e) => {
                  setLabels({ ...labels, [code]: e.target.value });
                }}
              />
            </div>
          ))}
        </div>
      </fieldset>
      {candidates.length > 0 ? (
        <fieldset>
          <legend>Decreases with GST over $75 this BAS claimed</legend>
          <p className="admin-note">
            Tick each decrease the BAS claimed, and say which ones you checked against the BAS: only
            a checked answer settles a warning about it. If another BAS also claimed one, record it
            as claimed: LedgerForce then warns that it was claimed twice.
          </p>
          <ul className="bas-confirm-list">
            {candidates.map((c, i) => (
              <li key={keyOf(c)}>
                <input
                  id={`${base}-dec-${String(i)}`}
                  type="checkbox"
                  checked={claimed.has(keyOf(c))}
                  onChange={(e) => {
                    const next = new Set(claimed);
                    if (e.target.checked) next.add(keyOf(c));
                    else next.delete(keyOf(c));
                    setClaimed(next);
                    setAnswered(new Set(answered).add(keyOf(c)));
                    setAnswersChanged(true);
                  }}
                />{' '}
                <label htmlFor={`${base}-dec-${String(i)}`}>
                  The {c.reference} decrease of {dayWords(c.entry_date)}
                  {c.shares_reference_and_date
                    ? c.adjustment_note_no
                      ? ` (adjustment note ${c.adjustment_note_no})`
                      : ''
                    : ''}
                  {c.own_period ? '' : ' (from an earlier period)'}, GST of{' '}
                  <Money value={c.decrease_tax} />: claimed in this BAS
                </label>
                {c.adjustment_note_no ? null : (
                  <span className="admin-note">
                    {' '}
                    No adjustment note is issued for it: a claim needs one (GST Act s 29-20).
                  </span>
                )}
                <div>
                  <input
                    id={`${base}-ans-${String(i)}`}
                    type="checkbox"
                    checked={answered.has(keyOf(c))}
                    onChange={(e) => {
                      const next = new Set(answered);
                      if (e.target.checked) next.add(keyOf(c));
                      else next.delete(keyOf(c));
                      setAnswered(next);
                      setAnswersChanged(true);
                    }}
                  />{' '}
                  <label htmlFor={`${base}-ans-${String(i)}`}>
                    I checked this against the BAS as {kind === 'revision' ? 'revised' : 'lodged'}
                  </label>
                </div>
              </li>
            ))}
          </ul>
        </fieldset>
      ) : null}
      {sources.length > 0 ? (
        <CorrectionsFieldset
          base={base}
          sources={sources}
          candidates={candidates}
          rows={corrections}
          onChange={setCorrections}
        />
      ) : null}
      <div className="field">
        <label htmlFor={`${base}-reason`}>Reason</label>
        <textarea
          id={`${base}-reason`}
          maxLength={500}
          rows={2}
          value={reason}
          onChange={(e) => {
            setReason(e.target.value);
          }}
        />
      </div>
      <div className="actions">
        <button type="submit" className="secondary" disabled={m.isPending}>
          Record what was lodged
        </button>
      </div>
      {m.isError ? (
        <p className="admin-note" role="alert">
          {reportMessage(m.error)}
        </p>
      ) : null}
    </form>
  );
}

/**
 * What a lodged BAS stored (T-0457 accounting review M3, DL-1665): LedgerForce's preparation when
 * the lodgement was recorded, which may differ from what was lodged; a record made after the
 * lodgement day is flagged.
 */
function StoredNote({ snapshot, lodgedOn }: { snapshot: LodgedBasSnapshot; lodgedOn: string }) {
  if (
    snapshot.origin === 'entered' ||
    snapshot.origin === 'revision' ||
    snapshot.origin === 'correction'
  ) {
    return (
      <p className="admin-note">
        {STATEMENT_WORDS[snapshot.origin]}
        {snapshot.origin === 'revision' && snapshot.revised_on
          ? ` on ${dayWords(snapshot.revised_on)}`
          : ''}
        : the labels and the decreases claimed are stored as the preparer recorded them
        {snapshot.recorded_on ? ` on ${dayWords(snapshot.recorded_on)}` : ''}
        {snapshot.reason ? ` (${snapshot.reason})` : ''}. Later BASs follow this record.
      </p>
    );
  }
  if (snapshot.origin !== 'at_lodgement') {
    return (
      <p className="admin-note">
        Decreases confirmed by the preparer: the decreases this BAS claimed are stored; its labels
        were not recorded.
      </p>
    );
  }
  const recordedOn = snapshot.recorded_on;
  return (
    <>
      <p className="admin-note">
        These are the figures LedgerForce prepared when the lodgement was recorded
        {recordedOn ? ` on ${dayWords(recordedOn)}` : ''}: the labels and the decreases claimed,
        left out or carried in. They are stored as they were then, and may differ from what was
        lodged with the ATO; check them against the lodged BAS.
      </p>
      {recordedOn && recordedOn > lodgedOn ? (
        <p className="admin-note" role="note">
          This lodgement was recorded after the lodgement day ({dayWords(lodgedOn)}): the stored
          figures are the preparation on {dayWords(recordedOn)}, not necessarily the BAS as lodged.
        </p>
      ) : null}
    </>
  );
}

/** T-0528 (SS-PLAT-584): the books start inside this period; the fact and the next step. */
function BooksStartWarning({ heading, notes }: { heading: string; notes: readonly string[] }) {
  const id = useId();
  return (
    <section className="admin-block bas-warning" aria-labelledby={id}>
      <h2 id={id}>{heading}</h2>
      {notes.map((n) => (
        <p key={n}>{n}</p>
      ))}
    </section>
  );
}

function LodgedWarning({
  w,
  here,
  confirm,
}: {
  w: LodgedBasWarning;
  /** The period on screen: a warning naming it does not link to itself. */
  here: { from: string; to: string };
  confirm?: ReactNode | undefined;
}) {
  const id = useId();
  return (
    <section className="admin-block bas-warning" aria-labelledby={id}>
      <h2 id={id}>{LODGED_TITLES[w.code]}</h2>
      <p>{w.message}</p>
      {w.from && w.to && !(w.from === here.from && w.to === here.to) ? (
        <p className="admin-note">
          See the{' '}
          <Link to="/reports/bas" search={{ from: w.from, to: w.to }}>
            BAS for {dayWords(w.from)} to {dayWords(w.to)}
          </Link>
          .
        </p>
      ) : null}
      {(w.periods ?? []).length > 0 ? (
        <div className="admin-note">
          <p>
            {w.code === 'PERIOD_OVERLAPS_LODGEMENT'
              ? 'Days of this BAS already in a recorded lodgement:'
              : // Re-review 4: these name lodged BASs in the claim count, not unrecorded periods.
                w.code === 'DECREASE_CLAIM_COUNT' || w.code === 'DECREASE_CLAIMED_TWICE'
                ? `${(w.periods ?? []).length === 1 ? 'The other lodged BAS' : 'The other lodged BASs'} in the count:`
                : `${(w.periods ?? []).length === 1 ? 'Period' : 'Periods'} without a lodgement record:`}
          </p>
          <ul>
            {(w.periods ?? []).map((p) => (
              <li key={p.from}>
                <Link to="/reports/bas" search={{ from: p.from, to: p.to }}>
                  BAS for {dayWords(p.from)} to {dayWords(p.to)}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {w.decreases.length > 0 ? (
        <table
          className="admin-table report-aged bas-notes"
          aria-label="Decreases named in this warning"
        >
          <thead>
            <tr>
              <th scope="col">Contract</th>
              <th scope="col">Decrease</th>
              <th scope="col">Entry date</th>
              <th scope="col" className="num">
                Net
              </th>
              <th scope="col" className="num">
                GST
              </th>
            </tr>
          </thead>
          <tbody>
            {w.decreases.map((m) => (
              <tr key={`${m.source_type}:${m.source_id}`}>
                <th scope="row" data-label="Contract">
                  {ledgerLink(m)}
                </th>
                <td data-label="Decrease">{SOURCE_WORDS[m.source_type]}</td>
                <td data-label="Entry date">{dayWords(m.entry_date)}</td>
                <td data-label="Net" className="num">
                  <Money value={m.decrease_net} />
                </td>
                <td data-label="GST" className="num">
                  <Money value={m.decrease_tax} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {confirm}
    </section>
  );
}

function LodgementForm({ bas, onDone }: { bas: BasPreparation; onDone: () => void }) {
  const { reports } = useServices();
  const base = useId();
  const [lodgedOn, setLodgedOn] = useState('');
  const [reference, setReference] = useState('');
  const [key] = useState(() => `bas-lodge-${crypto.randomUUID()}`);
  const m = useMutation({
    mutationFn: () =>
      reports.recordLodgement(
        {
          company_id: bas.company_id,
          from: bas.from,
          to: bas.to,
          lodged_on: lodgedOn,
          ...(reference.trim() ? { reference: reference.trim() } : {}),
        },
        key,
      ),
    onSuccess: onDone,
  });
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    m.mutate();
  };
  return (
    <>
      <div className="admin-note" id={`${base}-notice`}>
        <p>
          Recording the lodgement permanently stores LedgerForce’s preparation of this period as it
          stands now: these labels and the decreases claimed, left out or carried in. Check them
          against the BAS you lodged. If the BAS you lodged differs from these figures, still record
          it, and enter the day you lodged it. Keep a copy of the BAS as lodged.
        </p>
        <ul>
          <li>
            If the lodged BAS was wrong: correct it with the ATO in a later BAS or a revision.
          </li>
          <li>
            If the lodged BAS was right: nothing needs correcting, but check each later BAS, because
            LedgerForce assumes the figures shown here.
          </li>
        </ul>
        <p>
          Once it is recorded, use “Record what was lodged” on this page to store the BAS as lodged
          where it differs, so later BASs follow it.
        </p>
      </div>
      <form
        className="admin-filters bas-lodge"
        aria-label="Record the lodgement"
        aria-describedby={`${base}-notice`}
        onSubmit={submit}
      >
        <div className="field">
          <label htmlFor={`${base}-lodged`}>Lodged on</label>
          <input
            id={`${base}-lodged`}
            type="date"
            required
            value={lodgedOn}
            onChange={(e) => {
              setLodgedOn(e.target.value);
            }}
          />
        </div>
        <div className="field">
          <label htmlFor={`${base}-ref`}>Reference (optional)</label>
          <input
            id={`${base}-ref`}
            type="text"
            maxLength={100}
            value={reference}
            onChange={(e) => {
              setReference(e.target.value);
            }}
          />
        </div>
        <div className="actions">
          <button type="submit" className="secondary" disabled={m.isPending}>
            Record lodgement
          </button>
        </div>
        {m.isError ? (
          <p className="admin-note" role="alert">
            {reportMessage(m.error)}
          </p>
        ) : null}
      </form>
    </>
  );
}

export function BasPreparationPage({ search }: { search: RangeSearch }) {
  const { reports } = useServices();
  const access = useAccess();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const gate = useReportGate('tax.read', 'BAS preparation');
  const co = gate.company;
  // T-0481 (DL-1744, DL-1759): with no from or to, open on the period the API works out (today in
  // the report time zone). Until it answers the dates stay empty; if it fails, the error is shown
  // with a retry and nothing is prepared until dates are chosen (accounting review 1 P3).
  const wantsDefault = !search.from && !search.to;
  const dq = useQuery({
    queryKey: ['reports', 'bas-default-period', co?.id ?? ''],
    queryFn: () => reports.basDefaultPeriod(co?.id ?? ''),
    enabled: !!co && wantsDefault,
  });
  const dflt = wantsDefault ? dq.data : undefined;
  const period = basPeriod(search, localToday(), dflt);
  const awaiting = wantsDefault && !dq.isSuccess;
  // T-0516 accounting review 1 M1: the first BAS period chosen at set-up has not started.
  const notStarted = dflt ? basNotStarted(dflt) : null;
  const queryKey = ['reports', 'bas', co?.id ?? '', period.from, period.to];
  const q = useQuery({
    queryKey,
    queryFn: () => reports.basPreparation(co?.id ?? '', period),
    enabled: !!co && (!wantsDefault || (dq.isSuccess && notStarted === null)),
  });
  const bas = q.data;
  // T-0503 (DL-1767): a link to the oldest ended period not recorded as lodged in LedgerForce. It
  // is a pointer only: a failure shows nothing and the default period stays as T-0481 sets it.
  const oldestKey = ['reports', 'bas-oldest-unrecorded', co?.id ?? ''];
  const oq = useQuery({
    queryKey: oldestKey,
    queryFn: () => reports.basOldestUnrecordedPeriod(co?.id ?? ''),
    enabled: !!co,
    retry: false,
  });
  // Review m2 (DL-1826): also when the period on screen is refused, so a company whose default
  // period cannot be prepared still sees the older days it can prepare and record.
  const shownRange = bas ? { from: bas.from, to: bas.to } : q.isError ? period : null;
  const oldest = shownRange ? basOldestUnrecorded(oq.data, shownRange) : null;
  const oldestNote = oldest ? (
    <p className="admin-note">
      {oldest.text}{' '}
      <Link to="/reports/bas" search={oldest.search}>
        {oldest.link}
      </Link>
    </p>
  ) : null;
  const labelsId = useId();
  const notesHeadingId = useId();
  const carriedHeadingId = useId();

  let body = gate.blocked;
  if (!body) {
    const state = awaiting ? (
      <>
        {queryState(dq, 'the BAS period to open')}
        {dq.isError ? (
          <p className="admin-note">
            Nothing is prepared until the dates are known: try again, or choose the dates above.
          </p>
        ) : null}
      </>
    ) : notStarted ? (
      <p className="admin-note" role="status">
        {notStarted}
      </p>
    ) : q.isError ? (
      <>
        {queryState(q, 'the BAS preparation')}
        {oldestNote}
      </>
    ) : (
      queryState(q, 'the BAS preparation')
    );
    body = (
      <>
        <ReportFilters
          key={awaiting ? 'awaiting' : `${period.from}|${period.to}`}
          fields={[
            { name: 'from', label: 'From', value: awaiting ? '' : period.from },
            { name: 'to', label: 'To', value: awaiting ? '' : period.to },
          ]}
          onShow={(v) =>
            void navigate({
              to: '/reports/bas',
              search: { from: v['from'] ?? period.from, to: v['to'] ?? period.to },
            })
          }
        />
        {state ??
          (bas ? (
            <>
              {/* T-0528: before the lodgement form, so it is read before recording. */}
              {(() => {
                const notes = booksStartNotes(bas.books_start, bas.books_start_recorded, {
                  basis: bas.basis,
                  periodTo: bas.to,
                  lodged: bas.lodgement !== null,
                });
                return notes ? (
                  <BooksStartWarning heading={booksStartHeading(bas.basis)} notes={notes} />
                ) : null;
              })()}
              <div className="admin-block">
                <ReportScope>
                  {co?.name}, {dayWords(bas.from)} to {dayWords(bas.to)}, {BASIS_WORDS[bas.basis]}.
                  Amounts in {co?.base_currency}.
                </ReportScope>
                {dflt && dflt.from === bas.from && dflt.to === bas.to ? (
                  <p className="admin-note">{basDefaultNote(dflt)}</p>
                ) : null}
                <h2>Lodgement</h2>
                <p className="admin-note">
                  LedgerForce knows only the lodgements recorded in it: a BAS lodged with the ATO
                  but not recorded here is not part of these figures or warnings.
                </p>
                {oldestNote}
                {bas.lodgement ? (
                  <>
                    <p>
                      Lodged on {dayWords(bas.lodgement.lodged_on)}
                      {bas.lodgement.reference ? ` (${bas.lodgement.reference})` : ''}.
                    </p>
                    {bas.snapshot ? (
                      <StoredNote snapshot={bas.snapshot} lodgedOn={bas.lodgement.lodged_on} />
                    ) : null}
                    {bas.snapshot ? (
                      <IncludedCorrections
                        snapshot={bas.snapshot}
                        sources={bas.correction_sources ?? []}
                      />
                    ) : null}
                    {bas.snapshot ? <RecordHistory snapshot={bas.snapshot} /> : null}
                    {access.can('tax.bas.prepare') ? (
                      <StatementForm
                        key={bas.snapshot?.snapshot_id ?? 'none'}
                        bas={bas}
                        snapshot={bas.snapshot ?? null}
                        candidates={bas.statement_candidates ?? []}
                        onDone={() => void qc.invalidateQueries({ queryKey })}
                      />
                    ) : null}
                  </>
                ) : (
                  <>
                    <p>Not recorded as lodged.</p>
                    {access.can('tax.bas.prepare') ? (
                      <LodgementForm
                        bas={bas}
                        onDone={() => {
                          void qc.invalidateQueries({ queryKey });
                          void qc.invalidateQueries({ queryKey: oldestKey });
                        }}
                      />
                    ) : null}
                  </>
                )}
              </div>
              {bas.lodged_period ? (
                <LodgedPeriodChanges
                  bas={bas}
                  lp={bas.lodged_period}
                  onDone={() =>
                    void qc.invalidateQueries({ queryKey: ['reports', 'bas', co?.id ?? ''] })
                  }
                />
              ) : null}
              {(bas.lodged_bas_warnings ?? []).map((w, i) => (
                <LodgedWarning
                  key={`${w.code}:${w.from ?? ''}:${String(i)}`}
                  w={w}
                  here={bas}
                  confirm={
                    w.code === 'LODGEMENT_NEEDS_CONFIRMATION' &&
                    w.from === bas.from &&
                    w.to === bas.to &&
                    bas.lodgement &&
                    !bas.snapshot &&
                    access.can('tax.bas.prepare') ? (
                      <ConfirmForm
                        bas={bas}
                        candidates={bas.confirmation_candidates ?? []}
                        onDone={() => void qc.invalidateQueries({ queryKey })}
                      />
                    ) : undefined
                  }
                />
              ))}
              {bas.lodgement_warnings.length > 0 ? (
                bas.lodgement_warnings.map((w) => <Warning key={w.code} w={w} />)
              ) : (bas.claimed_before_note_held ?? []).length > 0 ? (
                <p className="admin-note">
                  The lodgement record says this BAS claimed{' '}
                  {countWords((bas.claimed_before_note_held ?? []).length)} with GST over $75 before
                  its adjustment note was held: see the warnings above.
                </p>
              ) : (
                <p className="admin-note">
                  Every decrease with GST over $75 in this period has its adjustment note held.
                  {/* T-0460 review 1 m2 (DL-1817): point to both when both are on the page. */}
                  {(bas.lodged_bas_warnings ?? []).some((w) => w.decreases.length > 0)
                    ? (bas.waiting_for_notes ?? []).length > 0
                      ? ' Decreases from other periods need attention: see the warnings above and the list of earlier decreases still waiting for an adjustment note below.'
                      : ' Decreases from other periods need attention: see the warnings above.'
                    : (bas.waiting_for_notes ?? []).length > 0
                      ? ' Decreases from earlier periods still wait for their note: see the list below.'
                      : ''}
                </p>
              )}
              <div className="admin-block">
                <h2 id={labelsId}>Labels</h2>
                <table className="admin-table report-aged bas-labels" aria-label="BAS labels">
                  <thead>
                    <tr>
                      <th scope="col">Label</th>
                      <th scope="col" className="num">
                        Amount
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {LABEL_NAMES.filter(([code]) => bas.labels[code] !== undefined).map(
                      ([code, name]) => (
                        <tr key={code}>
                          <th scope="row" data-label="Label">
                            <span className="code">{code}</span> {name}
                          </th>
                          <td data-label="Amount" className="num">
                            <Money value={bas.labels[code] ?? '0'} />
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
              </div>
              {bas.carried_in.length > 0 ? (
                <div className="admin-block">
                  <h2 id={carriedHeadingId}>Decreases carried in</h2>
                  <p className="admin-note">
                    Left out of an earlier lodged BAS because the adjustment note was not held then;
                    the note is held for this BAS. Included in the labels above.
                  </p>
                  <table
                    className="admin-table report-aged bas-carried"
                    aria-label="Decreases carried in"
                  >
                    <thead>
                      <tr>
                        <th scope="col">Contract</th>
                        <th scope="col">Decrease</th>
                        <th scope="col">From the BAS for</th>
                        <th scope="col">Entry date</th>
                        <th scope="col" className="num">
                          Net
                        </th>
                        <th scope="col" className="num">
                          GST
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {bas.carried_in.map((m) => (
                        <tr key={`${m.source_type}:${m.source_id}`}>
                          <th scope="row" data-label="Contract">
                            {ledgerLink(m)}
                          </th>
                          <td data-label="Decrease">{SOURCE_WORDS[m.source_type]}</td>
                          <td data-label="From the BAS for">
                            {dayWords(m.source_from)} to {dayWords(m.source_to)}, lodged{' '}
                            {dayWords(m.source_lodged_on)}
                          </td>
                          <td data-label="Entry date">{dayWords(m.entry_date)}</td>
                          <td data-label="Net" className="num">
                            <Money value={m.decrease_net} />
                          </td>
                          <td data-label="GST" className="num">
                            <Money value={m.decrease_tax} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              {bas.missing_adjustment_notes.length > 0 ? (
                <div className="admin-block" id={NOTES_ID}>
                  <h2 id={notesHeadingId}>Decreases without an adjustment note held</h2>
                  <p className="admin-note">
                    Left out of the labels above. Each goes to the first BAS lodged while its note
                    is held.
                  </p>
                  <table
                    className="admin-table report-aged bas-notes"
                    aria-label="Decreases without an adjustment note held"
                  >
                    <thead>
                      <tr>
                        <th scope="col">Contract</th>
                        <th scope="col">Decrease</th>
                        <th scope="col">Document date</th>
                        <th scope="col">Entry date</th>
                        <th scope="col" className="num">
                          Net
                        </th>
                        <th scope="col" className="num">
                          GST
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {bas.missing_adjustment_notes.map((m) => (
                        <tr key={`${m.source_type}:${m.source_id}`}>
                          <th scope="row" data-label="Contract">
                            {ledgerLink(m)}
                          </th>
                          <td data-label="Decrease">{SOURCE_WORDS[m.source_type]}</td>
                          <td data-label="Document date">{dayWords(m.document_date)}</td>
                          <td data-label="Entry date">{dayWords(m.entry_date)}</td>
                          <td data-label="Net" className="num">
                            <Money value={m.decrease_net} />
                          </td>
                          <td data-label="GST" className="num">
                            <Money value={m.decrease_tax} />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : null}
              <WaitingForNotes bas={bas} />
              <IncludedChanges list={bas.included_changes ?? []} />
              <Reconciliation r={bas.gst_reconciliation} basis={bas.basis} />
            </>
          ) : null)}
      </>
    );
  }

  return (
    <>
      <PageHead
        title="BAS preparation"
        gloss="The BAS labels for a period, and what to resolve before you lodge it."
      />
      {body}
    </>
  );
}
