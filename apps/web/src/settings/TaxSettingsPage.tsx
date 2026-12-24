/**
 * Tax settings: setup wizard step 3 (T-0176, SS-PLAT-129, design §3.6, §4.1, ADR-0081, RQ-0153).
 * How the company accounts for GST (cash or accrual) and how often it lodges the BAS, effective
 * from a month, and the tax codes. Someone with settings.tax.manage changes them; others with
 * settings.read see them read-only. The ATO conditions are shown as guidance only: LedgerForce
 * holds no turnover or ATO direction, so it refuses no lawful choice (RQ-0153).
 * T-0298 (ADR-0131, ADR-0124, GP-029, DL-1226, DL-1367): how credit notes show on the BAS — net
 * (default) or the ATO adjustment, which is offered only on the accruals basis; a change must start
 * a BAS period. The API decides both rules; the screen states them and says its refusals.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Money } from '@ledgerforce/ui';
import { Link } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import {
  Failure,
  Forbidden,
  Loading,
  PageHead,
  Refusal,
  useAccess,
  useFailureRouting,
} from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import { useCompany } from '../sales/InvoicesPage.tsx';
import {
  createSettingsClient,
  type BasFrequency,
  type BasisChangePreview,
  type CreditNoteBas,
  type GstBasis,
  type TaxSettingsView,
} from './client.ts';
import {
  basPeriodStartHint,
  creditNoteBasChoices,
  creditNoteBasFor,
  creditNoteBasText,
  dayText,
  isBasPeriodStart,
  percentOf,
  taxRefusal,
} from './settings-logic.ts';

const TITLE = 'Tax settings';
const GLOSS =
  'How you account for GST, how often you lodge the BAS, and the GST codes LedgerForce uses. Setup step 3.';
const newKey = () => `tax-${crypto.randomUUID()}`;

const BASES: { value: GstBasis; name: string; gloss: string }[] = [
  {
    value: 'accrual',
    name: 'Accrual basis',
    gloss: 'GST is reported for the period you invoice or are billed. Anyone may use it.',
  },
  {
    value: 'cash',
    name: 'Cash basis',
    gloss:
      'GST is reported for the period you are paid or pay. For small businesses (turnover under $10 million) or with ATO permission.',
  },
];
const FREQUENCIES: { value: BasFrequency; name: string; gloss: string }[] = [
  {
    value: 'monthly',
    name: 'Monthly',
    gloss: 'Required at GST turnover of $20 million or more; anyone may choose it.',
  },
  { value: 'quarterly', name: 'Quarterly', gloss: 'The usual choice below $20 million.' },
  {
    value: 'annual',
    name: 'Annually',
    gloss:
      'Only if registered for GST voluntarily with turnover under $75,000 ($150,000 for not-for-profits).',
  },
];
const BASIS_WORD: Record<GstBasis, string> = { accrual: 'accrual basis', cash: 'cash basis' };
const FREQ_WORD: Record<BasFrequency, string> = {
  monthly: 'monthly BAS',
  quarterly: 'quarterly BAS',
  annual: 'annual GST return',
};

function InForce({ t }: { t: TaxSettingsView }) {
  if (!t.settings) return <p className="admin-note">Not set yet.</p>;
  const s = t.settings;
  return (
    <>
      <p className="admin-note">
        In force today: {BASIS_WORD[s.gst_basis]}, {FREQ_WORD[s.bas_frequency]}, from{' '}
        {dayText(s.effective_from)}.
      </p>
      <p className="admin-note">{creditNoteBasText(s.credit_note_bas)}</p>
    </>
  );
}

function Said({ error }: { error: unknown }) {
  const text = taxRefusal(error);
  if (!text) return <Refusal error={error} />;
  return (
    <p className="refusal" role="alert">
      {text}
    </p>
  );
}

function Codes({ t }: { t: TaxSettingsView }) {
  if (t.codes.length === 0)
    return (
      <p className="admin-note">
        No tax codes yet. The standard Australian codes cover GST at 10%, GST-free, input-taxed and
        BAS-excluded amounts.
      </p>
    );
  return (
    <div className="settings-scroll">
      <table className="admin-table" aria-label="Tax codes">
        <thead>
          <tr>
            <th scope="col">Code</th>
            <th scope="col">Name</th>
            <th scope="col">Rate</th>
            <th scope="col">From</th>
            <th scope="col">To</th>
          </tr>
        </thead>
        <tbody>
          {t.codes.map((c) => (
            <tr key={`${c.code}@${c.effective_from}`}>
              <td data-label="Code">{c.code}</td>
              <td data-label="Name">
                {c.name}
                {c.status === 'active' ? null : ' (not in use)'}
              </td>
              <td data-label="Rate">{percentOf(c.rate)}</td>
              <td data-label="From">{dayText(c.effective_from)}</td>
              <td data-label="To">{c.effective_to ? dayText(c.effective_to) : 'No end'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const BASIS_NAME = { accrual: 'accruals', cash: 'cash' } as const;

/**
 * T-0499 (ADR-0146 Proposed, DL-1763): before the GST basis is changed, the documents issued
 * before the change and still open at it, whose GST the BAS will count twice or never.
 */
function BasisChangeNotice({ p }: { p: BasisChangePreview }) {
  const id = useId();
  if (!p.change) return null;
  const n = p.items.length;
  const again = p.change.to_basis === 'cash';
  return (
    <section className="bas-warning" aria-labelledby={id}>
      <h3 id={id}>Before you change the GST basis</h3>
      <p>
        {n === 1 ? '1 document' : `${String(n)} documents`} issued before{' '}
        {dayText(p.change.effective_from)} will still be open when the basis changes from{' '}
        {BASIS_NAME[p.change.from_basis]} to {BASIS_NAME[p.change.to_basis]}: GST on sales{' '}
        <Money value={p.gst_open_at_change['1A']} />, GST on purchases{' '}
        <Money value={p.gst_open_at_change['1B']} />.{' '}
        {again
          ? 'Their GST was reported on the accruals basis, and the cash-basis BAS will count it again as it is paid.'
          : 'Their GST not yet paid was not reported on the cash basis, and the accruals-basis BAS will not report it.'}{' '}
        LedgerForce does not correct this yet: each BAS after the change lists these documents, and
        recording its lodgement needs your statement that you adjusted the figures. Ask your
        registered tax or BAS agent how to adjust them.
      </p>
      <table className="admin-table" aria-label="Documents open at the change of GST basis">
        <thead>
          <tr>
            <th scope="col">Document</th>
            <th scope="col">Date</th>
            <th scope="col" className="num">
              Open
            </th>
            <th scope="col" className="num">
              GST
            </th>
          </tr>
        </thead>
        <tbody>
          {p.items.map((i) => (
            <tr key={i.entry_id}>
              <th scope="row" data-label="Document">
                {i.entry_no ?? i.source_type.replace(/_/g, ' ')}
              </th>
              <td data-label="Date">{dayText(i.entry_date)}</td>
              <td data-label="Open" className="num">
                <Money value={i.open_at_change} />
              </td>
              <td data-label="GST" className="num">
                <Money
                  value={
                    /^-?0*(\.0*)?$/.test(i.gst_open_at_change['1A'])
                      ? i.gst_open_at_change['1B']
                      : i.gst_open_at_change['1A']
                  }
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function TaxForm({ t, companyId }: { t: TaxSettingsView; companyId: string }) {
  const { env } = useServices();
  const client = useMemo(() => createSettingsClient(env), [env]);
  const queryClient = useQueryClient();
  const [basis, setBasis] = useState<GstBasis | ''>(t.settings?.gst_basis ?? '');
  const [freq, setFreq] = useState<BasFrequency | ''>(t.settings?.bas_frequency ?? '');
  const [from, setFrom] = useState(t.settings?.effective_from.slice(0, 7) ?? '');
  const inForce: CreditNoteBas = t.settings?.credit_note_bas ?? 'net';
  const [cnb, setCnb] = useState<CreditNoteBas>(inForce);
  const [cnbMoved, setCnbMoved] = useState(false);
  const [missing, setMissing] = useState(false);
  const [key, setKey] = useState(newKey);
  const [codesKey, setCodesKey] = useState(newKey);
  const ids = {
    from: useId(),
    err: useId(),
    h: useId(),
    c: useId(),
    cnbWhy: useId(),
    cnbHint: useId(),
  };
  const sendCnb = creditNoteBasFor(basis, cnb);
  const offPeriod = sendCnb !== inForce && !isBasPeriodStart(from, freq);
  const taxKey = ['setup', 'tax', companyId] as const;
  // T-0499 (ADR-0146 Proposed): what a change of GST basis from that month will affect.
  const monthOk = /^\d{4}-\d{2}$/.test(from);
  const preview = useQuery({
    queryKey: ['setup', 'tax', companyId, 'basis-change', from, basis] as const,
    queryFn: () => client.basisChange(companyId, `${from}-01`, basis as GstBasis),
    enabled: basis !== '' && monthOk,
  });

  const save = useMutation({
    mutationFn: (v: {
      gst_basis: GstBasis;
      bas_frequency: BasFrequency;
      effective_from: string;
      credit_note_bas: CreditNoteBas;
    }) => client.saveTax(companyId, v, key),
    onSettled: async () => {
      setKey(newKey());
      await queryClient.invalidateQueries({ queryKey: taxKey });
    },
  });
  const seed = useMutation({
    mutationFn: () => client.addStandardTaxCodes(companyId, codesKey),
    onSettled: async () => {
      setCodesKey(newKey());
      await queryClient.invalidateQueries({ queryKey: taxKey });
    },
  });

  return (
    <>
      <section className="admin-block" aria-labelledby={ids.h}>
        <h2 id={ids.h}>GST and BAS</h2>
        <InForce t={t} />
        <form
          className="admin-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (basis === '' || freq === '' || !/^\d{4}-\d{2}$/.test(from)) {
              setMissing(true);
              return;
            }
            setMissing(false);
            save.mutate({
              gst_basis: basis,
              bas_frequency: freq,
              effective_from: `${from}-01`,
              credit_note_bas: creditNoteBasFor(basis, cnb),
            });
          }}
        >
          <fieldset className="settings-choices">
            <legend>How you account for GST</legend>
            {BASES.map((b) => (
              <label key={b.value} className="check">
                <input
                  type="radio"
                  name="gst_basis"
                  value={b.value}
                  checked={basis === b.value}
                  onChange={() => {
                    setBasis(b.value);
                    const moved = b.value === 'cash' && cnb === 'ato_adjustment';
                    if (moved) setCnb('net');
                    setCnbMoved(moved);
                  }}
                />
                <span>
                  {b.name}. <span className="admin-note">{b.gloss}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="settings-choices">
            <legend>How often you lodge the BAS</legend>
            {FREQUENCIES.map((f) => (
              <label key={f.value} className="check">
                <input
                  type="radio"
                  name="bas_frequency"
                  value={f.value}
                  checked={freq === f.value}
                  onChange={() => setFreq(f.value)}
                />
                <span>
                  {f.name}. <span className="admin-note">{f.gloss}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <fieldset className="settings-choices" aria-describedby={ids.cnbHint}>
            <legend>How credit notes show on the BAS</legend>
            {creditNoteBasChoices(basis).map((c) => (
              <label key={c.value} className="check">
                <input
                  type="radio"
                  name="credit_note_bas"
                  value={c.value}
                  checked={sendCnb === c.value}
                  disabled={c.disabled}
                  aria-describedby={c.why ? ids.cnbWhy : undefined}
                  onChange={() => {
                    setCnb(c.value);
                    setCnbMoved(false);
                  }}
                />
                <span>
                  {c.name}. <span className="admin-note">{c.gloss}</span>
                </span>
              </label>
            ))}
            {creditNoteBasChoices(basis).some((c) => c.why) ? (
              <p className="admin-note" id={ids.cnbWhy}>
                {creditNoteBasChoices(basis).find((c) => c.why)?.why}
              </p>
            ) : null}
            <p className="admin-note" id={ids.cnbHint}>
              A credit note in the same BAS period as its invoice is netted either way.{' '}
              {basPeriodStartHint(freq)}
            </p>
          </fieldset>
          {cnbMoved ? (
            <p className="done" role="status">
              Credit notes set to “Net against sales”: the ATO adjustment applies only on the
              accruals basis.
            </p>
          ) : null}
          <label htmlFor={ids.from}>Applies from</label>
          <input
            id={ids.from}
            type="month"
            value={from}
            aria-invalid={missing}
            aria-describedby={missing ? ids.err : undefined}
            onChange={(e) => setFrom(e.target.value)}
          />
          {missing ? (
            <p className="refusal" id={ids.err}>
              Choose how you account for GST, how often you lodge the BAS and the month they apply
              from.
            </p>
          ) : null}
          <p className="admin-note">
            A change applies from the first day of that month; earlier months keep their settings.
          </p>
          {preview.data?.change && preview.data.items.length > 0 ? (
            <BasisChangeNotice p={preview.data} />
          ) : null}
          {offPeriod ? (
            <p className="admin-note">
              That month is inside a BAS period, so the new credit-note choice will be refused.
              Choose the month a BAS period starts.
            </p>
          ) : null}
          <button type="submit" className="primary" disabled={save.isPending}>
            Save tax settings
          </button>
          {save.isSuccess ? (
            <p className="done" role="status">
              {save.data.changed
                ? 'Tax settings saved.'
                : 'Nothing changed: these settings were already saved for that month.'}
            </p>
          ) : null}
          {save.isError ? <Said error={save.error} /> : null}
        </form>
      </section>
      <section className="admin-block" aria-labelledby={ids.c}>
        <h2 id={ids.c}>Tax codes</h2>
        <Codes t={t} />
        <div className="admin-form">
          <button
            type="button"
            className="secondary"
            disabled={seed.isPending}
            onClick={() => seed.mutate()}
          >
            Add the standard Australian tax codes
          </button>
          {seed.isSuccess ? (
            <p className="done" role="status">
              {seed.data.inserted > 0
                ? `${String(seed.data.inserted)} tax codes added.`
                : 'The company already has all the standard tax codes.'}
            </p>
          ) : null}
          {seed.isError ? <Refusal error={seed.error} /> : null}
        </div>
      </section>
    </>
  );
}

function ReadOnly({ t }: { t: TaxSettingsView }) {
  return (
    <>
      <section className="admin-block" aria-labelledby="tax-ro-h">
        <h2 id="tax-ro-h">GST and BAS</h2>
        <InForce t={t} />
        <p className="admin-note">Only the Owner or a Finance Admin can change tax settings.</p>
      </section>
      <section className="admin-block" aria-labelledby="tax-ro-c">
        <h2 id="tax-ro-c">Tax codes</h2>
        <Codes t={t} />
      </section>
    </>
  );
}

export function TaxSettingsPage() {
  const access = useAccess();
  const { env } = useServices();
  const client = useMemo(() => createSettingsClient(env), [env]);
  const canRead = access.can('settings.read');
  const canManage = access.can('settings.tax.manage');
  const company = useCompany();
  const companyId = company.company?.id ?? '';
  const tax = useQuery({
    queryKey: ['setup', 'tax', companyId],
    queryFn: () => client.tax(companyId),
    enabled: canRead && !!companyId,
  });
  useFailureRouting(tax.error ?? company.error);

  let body;
  if (access.isPending || (canRead && (company.isPending || (!!companyId && tax.isPending))))
    body = <Loading what="the tax settings" />;
  else if (access.isError)
    body = (
      <Failure
        heading="We could not check what you may do"
        error={access.error}
        onRetry={() => void access.refetch()}
      />
    );
  else if (!canRead)
    body = (
      <Forbidden heading="You can't see the tax settings">
        You do not have access to the company settings. The Owner, Finance Admin and Accountant can
        see them; ask your Owner if you need to.
      </Forbidden>
    );
  else if (company.isError || tax.isError || !tax.data)
    body = (
      <Failure
        heading="We could not load the tax settings"
        error={tax.error ?? company.error}
        onRetry={() => void (tax.isError ? tax.refetch() : company.refetch())}
      />
    );
  else if (canManage) body = <TaxForm key={companyId} t={tax.data} companyId={companyId} />;
  else body = <ReadOnly t={tax.data} />;

  return (
    <>
      <PageHead title={TITLE} gloss={GLOSS} />
      <p className="admin-note">
        <Link to="/settings/setup">Back to Set up your company</Link>
      </p>
      {body}
    </>
  );
}
