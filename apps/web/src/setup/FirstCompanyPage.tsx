/**
 * Before the first company (T-0516, SS-PLAT-576, ADR-0150 decision 8, DL-1809). The shell asks
 * `GET /companies`; when it answers an empty list, every page is replaced by this one:
 * - someone holding settings.company.create (the Owner) gets "Set up your company": legal and
 *   trading name, ABN, financial year start, GST basis (required, no default, with when it can
 *   still be corrected), BAS frequency and the first BAS period that will be complete in
 *   LedgerForce: the period in progress or the next one, neither preselected (accounting review 1
 *   M1, DL-1844). It posts `POST /companies` with an idempotency key; a step-up answer shows
 *   the step-up prompt; a refusal is said in place;
 * - everyone else is told the owner has not set it up yet.
 * Any other answer (a company, an error, an unknown body) shows the page asked for as before.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { AdminApiError } from '../admin/client.ts';
import { Failure, PageHead, Refusal, useFailureRouting } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import { isStepUp, StepUpPrompt, useMutationFailureRouting } from '../purchases/StepUpPrompt.tsx';
import {
  BASIS_CHOICES,
  BASIS_NOTE,
  blankAnswers,
  FIRST_PERIOD_QUESTION,
  firstPeriodNote,
  FREQUENCY_CHOICES,
  isNoCompany,
  monthName,
  periodLabel,
  problemsOf,
  requestOf,
  type Answers,
  type BasFrequency,
  type SetupOptions,
} from './first-company-logic.ts';

const COMPANIES_KEY = ['companies'] as const;
const newKey = () => `first-company-${crypto.randomUUID()}`;
const STEP_UP_WHY =
  'Creating the company sets up its books, tax settings and number series, so LedgerForce asks you to confirm your sign-in first.';

function useClient() {
  const { env } = useServices();
  return useMemo(() => {
    const call = async <T,>(method: 'GET' | 'POST', path: string, body?: unknown, key?: string) => {
      const headers: Record<string, string> = { accept: 'application/json' };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (key !== undefined) headers['idempotency-key'] = key;
      const res = await env.fetch(`${env.apiBase}${path}`, {
        method,
        credentials: 'same-origin',
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const data: unknown = await res.json().catch(() => null);
      if (!res.ok) throw new AdminApiError(res.status, data);
      return data as T;
    };
    return {
      companies: () => call<unknown>('GET', '/companies'),
      options: (month: number, frequency: BasFrequency) =>
        call<SetupOptions>(
          'GET',
          `/companies/setup-options?fiscal_year_start_month=${String(month)}&bas_frequency=${frequency}`,
        ),
      create: (body: unknown, key: string) =>
        call<{ company_id: string }>('POST', '/companies', body, key),
    };
  }, [env]);
}

/** Shows `children` unless the tenant has no company yet. */
export function CompanyGate({ children }: { children: ReactNode }) {
  const client = useClient();
  const companies = useQuery({ queryKey: COMPANIES_KEY, queryFn: () => client.companies() });
  if (!companies.isSuccess || !isNoCompany(companies.data)) return <>{children}</>;
  return <FirstCompanyPage />;
}

function FirstCompanyPage() {
  const client = useClient();
  const options = useQuery({
    queryKey: ['companies', 'setup-options', 7, 'quarterly'],
    queryFn: () => client.options(7, 'quarterly'),
  });
  useFailureRouting(options.error);
  if (options.isPending)
    return (
      <p className="admin-state" role="status">
        Loading&hellip;
      </p>
    );
  if (options.isError)
    return (
      <Failure
        heading="We could not load the company setup"
        error={options.error}
        onRetry={() => void options.refetch()}
      />
    );
  if (!options.data.can_create)
    return (
      <>
        <PageHead
          title="Your company is not set up yet"
          gloss="LedgerForce keeps the books of one company. It has not been created yet."
        />
        <section className="admin-block" aria-label="What happens next">
          <p>
            Your owner has not set up the company yet. When they have, LedgerForce opens here;
            reload the page then.
          </p>
        </section>
      </>
    );
  return <FirstCompanyForm initial={options.data} />;
}

function FirstCompanyForm({ initial }: { initial: SetupOptions }) {
  const client = useClient();
  const queryClient = useQueryClient();
  // Accounting review 1 M1: no period is chosen for the owner.
  const [a, setA] = useState<Answers>(blankAnswers);
  // After the first press, what is still missing follows the answers as they change.
  const [tried, setTried] = useState(false);
  const shown = tried ? problemsOf(a) : [];
  const [key, setKey] = useState(newKey);
  const [prompting, setPrompting] = useState(false);
  const ids = {
    legal: useId(),
    trading: useId(),
    abn: useId(),
    month: useId(),
    basisNote: useId(),
    periodNote: useId(),
    problems: useId(),
    h: useId(),
  };
  const set = (p: Partial<Answers>) => {
    setA((x) => ({ ...x, ...p }));
  };

  const options = useQuery({
    queryKey: ['companies', 'setup-options', a.fiscalYearStartMonth, a.basFrequency],
    queryFn: () => client.options(a.fiscalYearStartMonth, a.basFrequency),
    initialData:
      a.fiscalYearStartMonth === 7 && a.basFrequency === 'quarterly' ? initial : undefined,
  });
  const periods = options.data?.first_bas_periods ?? [];
  // A new frequency or year start gives other periods: a choice that is no longer offered is
  // cleared, never replaced by one the owner did not pick (M1).
  useEffect(() => {
    if (
      options.data &&
      a.firstBasPeriodFrom !== '' &&
      !periods.some((p) => p.from === a.firstBasPeriodFrom)
    )
      setA((x) => ({ ...x, firstBasPeriodFrom: '' }));
  }, [options.data, periods, a.firstBasPeriodFrom]);

  const create = useMutation({
    mutationFn: () => client.create(requestOf(a), key),
    onError: (e) => {
      setPrompting(isStepUp(e));
    },
    onSuccess: async () => {
      setKey(newKey());
      await queryClient.invalidateQueries({ queryKey: COMPANIES_KEY });
    },
  });
  useMutationFailureRouting(create.error);

  if (prompting && isStepUp(create.error))
    return (
      <StepUpPrompt
        error={create.error}
        why={STEP_UP_WHY}
        onCancel={() => {
          setPrompting(false);
          create.reset();
        }}
      />
    );

  return (
    <>
      <PageHead
        title="Set up your company"
        gloss="LedgerForce keeps the books of one company. Tell it who the company is and how it reports GST; you can set up the rest in the setup steps afterwards."
      />
      <section className="admin-block" aria-labelledby={ids.h}>
        <h2 id={ids.h}>The company</h2>
        <form
          className="admin-form"
          noValidate
          aria-describedby={shown.length > 0 ? ids.problems : undefined}
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (problemsOf(a).length === 0) create.mutate();
          }}
        >
          {shown.length > 0 ? (
            <div className="refusal" role="alert" id={ids.problems}>
              <p>Before the company can be created:</p>
              <ul>
                {shown.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <label htmlFor={ids.legal}>Legal name (as on the ABN register)</label>
          <input
            id={ids.legal}
            type="text"
            autoComplete="organization"
            value={a.legalName}
            onChange={(e) => {
              set({ legalName: e.target.value });
            }}
          />
          <label htmlFor={ids.trading}>Name customers see (optional)</label>
          <input
            id={ids.trading}
            type="text"
            value={a.tradingName}
            onChange={(e) => {
              set({ tradingName: e.target.value });
            }}
          />
          <label htmlFor={ids.abn}>ABN (11 digits)</label>
          <input
            id={ids.abn}
            type="text"
            inputMode="numeric"
            value={a.abn}
            onChange={(e) => {
              set({ abn: e.target.value });
            }}
          />
          <label htmlFor={ids.month}>Your financial year starts on 1</label>
          <select
            id={ids.month}
            value={a.fiscalYearStartMonth}
            onChange={(e) => {
              set({ fiscalYearStartMonth: Number.parseInt(e.target.value, 10) });
            }}
          >
            {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
              <option key={m} value={m}>
                {monthName(m)}
              </option>
            ))}
          </select>
          <fieldset className="settings-choices">
            <legend>Is the business registered for GST?</legend>
            <label className="check">
              <input
                type="radio"
                name="gst_registered"
                checked={a.gstRegistered}
                onChange={() => {
                  set({ gstRegistered: true });
                }}
              />
              <span>Yes</span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="gst_registered"
                checked={!a.gstRegistered}
                onChange={() => {
                  set({ gstRegistered: false });
                }}
              />
              <span>
                No.{' '}
                <span className="admin-note">
                  LedgerForce currently needs a GST-registered business.
                </span>
              </span>
            </label>
          </fieldset>
          <fieldset className="settings-choices" aria-describedby={ids.basisNote}>
            <legend>How do you report GST?</legend>
            {BASIS_CHOICES.map((b) => (
              <label key={b.value} className="check">
                <input
                  type="radio"
                  name="gst_basis"
                  checked={a.gstBasis === b.value}
                  onChange={() => {
                    set({ gstBasis: b.value });
                  }}
                />
                <span>
                  {b.name}. <span className="admin-note">{b.gloss}</span>
                </span>
              </label>
            ))}
            <p className="admin-note" id={ids.basisNote}>
              {BASIS_NOTE}
            </p>
          </fieldset>
          <fieldset className="settings-choices">
            <legend>How often do you lodge a BAS?</legend>
            {FREQUENCY_CHOICES.map((f) => (
              <label key={f.value} className="check">
                <input
                  type="radio"
                  name="bas_frequency"
                  checked={a.basFrequency === f.value}
                  onChange={() => {
                    set({ basFrequency: f.value });
                  }}
                />
                <span>{f.name}</span>
              </label>
            ))}
          </fieldset>
          <fieldset className="settings-choices" aria-describedby={ids.periodNote}>
            <legend>{FIRST_PERIOD_QUESTION}</legend>
            {periods.map((p, i) => (
              <label key={p.from} className="check">
                <input
                  type="radio"
                  name="first_bas_period"
                  checked={a.firstBasPeriodFrom === p.from}
                  onChange={() => {
                    set({ firstBasPeriodFrom: p.from });
                  }}
                />
                <span>{periodLabel(p, a.basFrequency, i === 0)}</span>
              </label>
            ))}
            <p className="admin-note" id={ids.periodNote}>
              {firstPeriodNote(a.basFrequency)}
            </p>
          </fieldset>
          <p className="admin-note">
            Amounts are in Australian dollars (AUD). LedgerForce starts you with the Australian
            services chart of accounts; you can add and rename accounts later.
          </p>
          <Refusal error={create.isError && !isStepUp(create.error) ? create.error : null} />
          <div className="gl-actions">
            <button type="submit" className="primary" disabled={create.isPending}>
              {create.isPending ? 'Creating the company…' : 'Create the company'}
            </button>
          </div>
        </form>
      </section>
    </>
  );
}
