/**
 * Client for the Salesforce connection routes (T-0518, ADR-0151 decision 9). The API never sends
 * a private key or a token; the consumer key comes masked to its last 4.
 */
import type { AppEnv } from '../env.tsx';
import { AdminApiError } from '../admin/client.ts';

export interface SalesforceConnection {
  connection_id: string;
  status: 'active';
  org_id: string | null;
  is_sandbox: boolean | null;
  login_url: string;
  username: string;
  consumer_key: string;
  instance_origin: string | null;
  certificate: {
    sha256_fingerprint: string | null;
    not_after: string;
    days_left: number;
    status: 'ok' | 'expiring_soon' | 'expired';
  } | null;
  last_checked_at: string | null;
  last_check_result: string | null;
  connected_at: string;
}

export interface PendingKeyPair {
  key_pair_id: string;
  sha256_fingerprint: string;
  not_after: string;
  created_at: string;
}

export interface SalesforceView {
  connection: SalesforceConnection | null;
  pending_key_pair: PendingKeyPair | null;
}

export interface PreparedKeyPair {
  key_pair_id: string;
  certificate_pem: string;
  sha256_fingerprint: string;
  not_before: string;
  not_after: string;
}

export interface ConnectResult {
  connection_id: string;
  org_id: string;
  is_sandbox: boolean;
  event?: 'activated' | 'replaced';
  org_changed?: boolean;
  replayed: boolean;
}

export interface CheckResult {
  connection_id: string;
  result: string;
  checked_at: string;
  org_id: string | null;
}

export interface BillingSetup {
  invoice_trigger: 'opportunity' | 'order';
  won_stages: string[];
  invoice_from: string | null;
  invoice_from_default: string | null;
}

export interface ConnectInput {
  key_pair_id: string;
  consumer_key: string;
  username: string;
  environment: 'production' | 'sandbox';
}

export interface SalesforceClient {
  view(companyId: string): Promise<SalesforceView>;
  prepare(companyId: string, key: string): Promise<PreparedKeyPair>;
  /** Where the browser downloads the certificate (public; a same-origin link). */
  certificateUrl(keyPairId: string): string;
  connect(companyId: string, input: ConnectInput, key: string): Promise<ConnectResult>;
  check(companyId: string, key: string): Promise<CheckResult>;
  disconnect(companyId: string, key: string): Promise<{ connection_id: string }>;
  billing(companyId: string): Promise<BillingSetup>;
  saveBilling(
    companyId: string,
    input: {
      invoice_trigger: string;
      won_stages: string[];
      invoice_from: string;
      /** The day again, when it is earlier than the one in force (security review 1 L3). */
      confirm_invoice_from?: string;
    },
    key: string,
  ): Promise<BillingSetup>;
}

export function createSalesforceClient(env: Pick<AppEnv, 'apiBase' | 'fetch'>): SalesforceClient {
  async function send<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<T> {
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
  }
  const q = (companyId: string) => `?company_id=${encodeURIComponent(companyId)}`;
  const BASE = '/setup/salesforce/connection';
  return {
    view: (companyId) => send('GET', `${BASE}${q(companyId)}`),
    prepare: (companyId, key) => send('POST', `${BASE}/key-pairs`, { company_id: companyId }, key),
    certificateUrl: (id) => `${env.apiBase}${BASE}/key-pairs/${encodeURIComponent(id)}/certificate`,
    connect: (companyId, input, key) =>
      send('POST', BASE, { company_id: companyId, ...input }, key),
    check: (companyId, key) => send('POST', `${BASE}/check`, { company_id: companyId }, key),
    disconnect: (companyId, key) =>
      send('POST', `${BASE}/disconnect`, { company_id: companyId }, key),
    billing: (companyId) => send('GET', `/setup/salesforce/billing${q(companyId)}`),
    saveBilling: (companyId, input, key) =>
      send('PUT', '/setup/salesforce/billing', { company_id: companyId, ...input }, key),
  };
}
