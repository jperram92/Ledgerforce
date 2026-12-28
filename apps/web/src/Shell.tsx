/**
 * The authenticated shell (SS-PLAT-53): who is signed in (`GET /auth/me`), the section navigation
 * in the Timeline direction's top bar (no icon sidebar, no search/bell/avatar: genericness G5),
 * the user menu with sign-out, and the loading / error / signed-out paths (SS-PLAT-52, DL-0110).
 * SS-PLAT-245 (T-0220, ADR-0127): when security notices are failing, a one-line alert in words
 * under the top bar on every page but their list, from the `attention` count on /auth/me (no
 * extra request; the API sends it only to holders of security_notices.read).
 * SS-PLAT-250 (T-0289, ADR-0129): the same alert also says how many notices had nobody to go to
 * and are not yet confirmed, in its own sentence.
 * SS-PLAT-576 (T-0516, ADR-0150): before the tenant's first company every page shows "Set up your
 * company" (or, without settings.company.create, that the owner has not set it up yet).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { ApiError } from './api.ts';
import { useServices } from './env.tsx';
import { CompanyGate } from './setup/FirstCompanyPage.tsx';
import { attentionSentences } from './notices/logic.ts';
import { SECTIONS } from './sections.ts';
import { UserMenu } from './UserMenu.tsx';

export const ME_KEY = ['auth', 'me'] as const;

export function Shell() {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const me = useQuery({ queryKey: ME_KEY, queryFn: () => api.me() });
  const signOut = useMutation({
    mutationFn: () => api.logout(),
    onSuccess: async () => {
      await navigate({ to: '/sign-in', search: { reason: 'signed-out' } });
      // The shell is gone now: drop who was signed in so Back cannot show it again.
      queryClient.removeQueries({ queryKey: ME_KEY });
    },
  });

  // A 401 at any point (first check or a later refetch) means there is no session.
  if (me.error instanceof ApiError && me.error.status === 401) {
    return <Navigate to="/sign-in" search={{ reason: 'expired' }} replace />;
  }
  if (me.isPending) {
    return (
      <main id="main" className="state">
        <p role="status">Checking your sign-in&hellip;</p>
      </main>
    );
  }
  if (me.isError) {
    return (
      <main id="main" className="state">
        <div role="alert">
          <h1>We could not check your sign-in</h1>
          <p>LedgerForce did not answer. Check your connection, then try again.</p>
          <button
            type="button"
            className="primary"
            onClick={() => {
              void me.refetch();
            }}
          >
            Try again
          </button>
        </div>
      </main>
    );
  }

  return (
    <>
      <a className="skip" href="#main">
        Skip to main content
      </a>
      <header className="top">
        <div className="org">LedgerForce</div>
        <nav aria-label="Sections">
          <ul>
            {SECTIONS.map((s) => (
              <li key={s.path}>
                {/* TanStack Link marks the current section with aria-current="page"; "/" is only
                    current at "/" (its path match requires a "/" boundary). shell.css styles it. */}
                <Link to={s.path}>{s.name}</Link>
              </li>
            ))}
          </ul>
        </nav>
        <UserMenu
          name={me.data.display_name}
          busy={signOut.isPending}
          onSignOut={() => {
            signOut.mutate();
          }}
        />
      </header>
      <AttentionAlert
        failing={me.data.attention?.failed_security_notices ?? 0}
        unacknowledged={me.data.attention?.unacknowledged_no_recipient_security_notices ?? 0}
      />
      {signOut.isError ? (
        <p className="banner" role="alert">
          Sign-out did not finish. You are still signed in; try again in a moment.
        </p>
      ) : null}
      <main id="main" tabIndex={-1}>
        <FocusOnNavigate />
        <CompanyGate>
          <Outlet />
        </CompanyGate>
      </main>
    </>
  );
}

const NOTICES_PATH = '/settings/security-notices';

/**
 * Security notices that need a person, said in words with who acts (P13) and where (no bell or
 * dot, G5): failing ones, and no-recipient ones nobody has confirmed yet (T-0289).
 */
function AttentionAlert({ failing, unacknowledged }: { failing: number; unacknowledged: number }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const sentences = attentionSentences(failing, unacknowledged);
  if (sentences.length === 0 || path === NOTICES_PATH) return null;
  return (
    <aside className="attention" aria-label="Needs your attention">
      <p>
        {sentences.join(' ')} <Link to={NOTICES_PATH}>Review failed security notices</Link>
      </p>
    </aside>
  );
}

/**
 * After a client-side navigation, move focus to the new page's heading (not on first load).
 * The guard compares with the path focus was last settled for, not a "first run" flag: React
 * runs effects twice on mount under <StrictMode> (main.tsx) and can re-run them on reconnect, and
 * a flag let the second run steal focus from the skip link on first load (T-0401, DL-1510).
 */
function FocusOnNavigate() {
  const path = useRouterState({ select: (s) => s.resolvedLocation?.pathname });
  const settled = useRef<string | undefined>(undefined);
  useEffect(() => {
    const previous = settled.current;
    settled.current = path;
    if (previous === undefined || previous === path) return;
    document.querySelector<HTMLElement>('main h1')?.focus();
  }, [path]);
  return null;
}
