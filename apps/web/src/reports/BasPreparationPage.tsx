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
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Money } from '@ledgerforce/ui';
import { useId, useState, type FormEvent } from 'react';
import { PageHead, useAccess } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import type {
  BasLodgementWarning,
  BasPreparation,
  GstReconciliation,
  MissingAdjustmentNote,
} from './client.ts';
import { queryState, ReportFilters, ReportScope, useReportGate } from './common.tsx';
import { basPeriod, dayWords, localToday, reportMessage, type RangeSearch } from './logic.ts';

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

function Reconciliation({ r }: { r: GstReconciliation }) {
  const id = useId();
  const rows: readonly (readonly [string, string])[] = [
    ['GST collected in the ledger for this period', r.gst_control],
    ['Add: GST of decreases left out of this BAS', r.excluded_tax],
    ['Less: GST of decreases carried in', r.carried_in_tax],
    ['GST collected after the moved decreases', r.control_after_moves],
    ['1A as reported, before presentation', r.reported_1a],
    ['Difference not explained by the moved decreases', r.unexplained],
  ];
  return (
    <section className="admin-block" aria-labelledby={id}>
      <h2 id={id}>GST reconciliation</h2>
      <p className="admin-note">
        Decreases with GST over $75 are reported in the first BAS lodged while their adjustment note
        is held, so the GST collected account and 1A can differ by those decreases.
      </p>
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
    <form className="admin-filters bas-lodge" aria-label="Record the lodgement" onSubmit={submit}>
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
  );
}

export function BasPreparationPage({ search }: { search: RangeSearch }) {
  const { reports } = useServices();
  const access = useAccess();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const period = basPeriod(search, localToday());
  const gate = useReportGate('tax.read', 'BAS preparation');
  const co = gate.company;
  const queryKey = ['reports', 'bas', co?.id ?? '', period.from, period.to];
  const q = useQuery({
    queryKey,
    queryFn: () => reports.basPreparation(co?.id ?? '', period),
    enabled: !!co,
  });
  const bas = q.data;
  const labelsId = useId();
  const notesHeadingId = useId();
  const carriedHeadingId = useId();

  let body = gate.blocked;
  if (!body) {
    const state = queryState(q, 'the BAS preparation');
    body = (
      <>
        <ReportFilters
          key={`${period.from}|${period.to}`}
          fields={[
            { name: 'from', label: 'From', value: period.from },
            { name: 'to', label: 'To', value: period.to },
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
                <h2>Lodgement</h2>
                {bas.lodgement ? (
                  <p>
                    Lodged on {dayWords(bas.lodgement.lodged_on)}
                    {bas.lodgement.reference ? ` (${bas.lodgement.reference})` : ''}.
                  </p>
                ) : (
                  <>
                    <p>Not recorded as lodged.</p>
                    {access.can('tax.bas.prepare') ? (
                      <LodgementForm
                        bas={bas}
                        onDone={() => void qc.invalidateQueries({ queryKey })}
                      />
                    ) : null}
                  </>
                )}
              </div>
              {bas.lodgement_warnings.length > 0 ? (
                bas.lodgement_warnings.map((w) => <Warning key={w.code} w={w} />)
              ) : (
                <p className="admin-note">
                  Every decrease with GST over $75 in this period has its adjustment note held.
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
                    Left out of the labels above (ADR-0140 R6). Each goes to the first BAS lodged
                    while its note is held.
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
              <Reconciliation r={bas.gst_reconciliation} />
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
