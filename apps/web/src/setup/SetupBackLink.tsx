/**
 * "Back to the setup steps" on the everyday screens a wizard step links to (T-0182, DL-1481):
 * Chart of accounts (step 2) and Salesforce sync issues (step 6). Shown only while the company's
 * setup is not complete, to someone who can read it (settings.read); nothing while loading, on an
 * error or once setup is complete. It reads the wizard under the wizard screen's own query key, so
 * a visit from the wizard shows it at once from the cache. Whether setup is complete is the API's
 * answer (`complete`, ADR-0075); nothing is derived here.
 */
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useAccess } from '../admin/common.tsx';
import { useServices } from '../env.tsx';
import { useCompany } from '../sales/InvoicesPage.tsx';

export function SetupBackLink() {
  const access = useAccess();
  const { setup } = useServices();
  const canRead = access.can('settings.read');
  const company = useCompany();
  const companyId = company.company?.id ?? '';
  const wizard = useQuery({
    queryKey: ['setup', 'wizard', companyId] as const,
    queryFn: () => setup.wizard(companyId),
    enabled: canRead && !!companyId,
  });
  if (!canRead || !wizard.data || wizard.data.complete) return null;
  return (
    <p className="admin-note">
      <Link to="/settings/setup">Back to the setup steps</Link>
    </p>
  );
}
