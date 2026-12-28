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
  earlierStartNote,
  isBasPeriodStart,
  percentOf,
  startsLaterText,
  taxRefusal,
  BASIS_CHANGE_NOTE,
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
  // T-0516 accounting re-review 2 M3 (DL-1849): settings that start later are shown, never
  // "Not set yet." while a row exists.
  if (!t.settings && t.starts_later)
    return (
      <>
        <p className="admin-note">{startsLaterText(t.starts_later)}</p>
        <p className="admin-note">{creditNoteBasText(t.starts_later.credit_note_bas)}</p>
      </>
    );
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

function TaxForm({ t, companyId }: { t: TaxSettingsView; companyId: string }) {
  const { env } = useServices();
  const client = useMemo(() => createSettingsClient(env), [env]);
  const queryClient = useQueryClient();
  // M3: the form starts from the settings in force, else from those that start later.
  const shown = t.settings ?? t.starts_later ?? null;
  const [basis, setBasis] = useState<GstBasis | ''>(shown?.gst_basis ?? '');
  const [freq, setFreq] = useState<BasFrequency | ''>(shown?.bas_frequency ?? '');
  const [from, setFrom] = useState(shown?.effective_from.slice(0, 7) ?? '');
  const inForce: CreditNoteBas = shown?.credit_note_bas ?? 'net';
  const [confirmed, setConfirmed] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const earlier = !!t.first_from && /^\d{4}-\d{2}$/.test(from) && `${from}-01` < t.first_from;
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
    basisNote: useId(),
    earlier: useId(),
  };
  const sendCnb = creditNoteBasFor(basis, cnb);
  const offPeriod = sendCnb !== inForce && !isBasPeriodStart(from, freq);
  const taxKey = ['setup', 'tax', companyId] as const;

  const save = useMutation({
    mutationFn: (v: {
      gst_basis: GstBasis;
      bas_frequency: BasFrequency;
      effective_from: string;
      credit_note_bas: CreditNoteBas;
      /** Re-review 3 w1: the day the tick confirms (the API refuses any other value). */
      confirm_earlier_start?: string;
    }) => client.saveTax(companyId, v, key),
    onSettled: async () => {
      setKey(newKey());
      await queryClient.invalidateQueries({ queryKey: taxKey });
    },
    // Re-review 3 w1: a tick confirms one save; the next earlier save asks again.
    onSuccess: () => setConfirmed(false),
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
        <p className="admin-note" id={ids.basisNote}>
          {BASIS_CHANGE_NOTE}
        </p>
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
            if (earlier && !confirmed) {
              setUnconfirmed(true);
              return;
            }
            setUnconfirmed(false);
            save.mutate({
              gst_basis: basis,
              bas_frequency: freq,
              effective_from: `${from}-01`,
              credit_note_bas: creditNoteBasFor(basis, cnb),
              ...(earlier ? { confirm_earlier_start: `${from}-01` } : {}),
            });
          }}
        >
          <fieldset className="settings-choices" aria-describedby={ids.basisNote}>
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
            onChange={(e) => {
              setFrom(e.target.value);
              // Re-review 3 w1: a tick is for the month it was given for.
              setConfirmed(false);
            }}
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
          {earlier ? (
            <div className="settings-earlier">
              <p className="admin-note" id={ids.earlier}>
                {earlierStartNote(`${from}-01`)}
              </p>
              <label className="check">
                <input
                  type="checkbox"
                  checked={confirmed}
                  aria-describedby={ids.earlier}
                  aria-invalid={unconfirmed}
                  onChange={(e) => {
                    setConfirmed(e.target.checked);
                    if (e.target.checked) setUnconfirmed(false);
                  }}
                />
                <span>Every sale and purchase from that day is entered in LedgerForce.</span>
              </label>
              {unconfirmed ? (
                <p className="refusal" role="alert">
                  Tick the box to confirm, or choose a later month.
                </p>
              ) : null}
            </div>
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
