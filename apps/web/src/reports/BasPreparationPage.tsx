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
 * T-0460 (RQ-0267, DL-1791): after this period's decreases without a note, the decreases of earlier
 * periods still waiting for their note are listed with their period and where they are claimed once
 * held, so that none is forgotten.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Money } from '@ledgerforce/ui';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { PageHead, useAccess } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import type {
  BasLodgementWarning,
  BasPreparation,
  ConfirmationCandidate,
  GstReconciliation,
  LodgedBasSnapshot,
  LodgedBasWarning,
  MissingAdjustmentNote,
  WaitingDecrease,
} from './client.ts';
import { queryState, ReportFilters, ReportScope, useReportGate } from './common.tsx';
import {
  basDefaultNote,
  basOldestUnrecorded,
  basPeriod,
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
  const recorded = rows.some((m) => m.lodged_on !== null);
  const unrecorded = rows.some((m) => m.lodged_on === null);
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
                {m.lodged_on !== null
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

/**
 * What a lodged BAS stored (T-0457 accounting review M3, DL-1665): LedgerForce's preparation when
 * the lodgement was recorded, which may differ from what was lodged; a record made after the
 * lodgement day is flagged.
 */
function StoredNote({ snapshot, lodgedOn }: { snapshot: LodgedBasSnapshot; lodgedOn: string }) {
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
  const queryKey = ['reports', 'bas', co?.id ?? '', period.from, period.to];
  const q = useQuery({
    queryKey,
    queryFn: () => reports.basPreparation(co?.id ?? '', period),
    enabled: !!co && (!wantsDefault || dq.isSuccess),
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
                  The confirmed lodgement record says this BAS claimed{' '}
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
