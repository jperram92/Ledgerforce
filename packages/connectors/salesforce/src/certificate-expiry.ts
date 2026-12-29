/**
 * Certificate expiry warning (T-0518, ADR-0151 decision 6, DL-1829).
 *
 * From EXPIRY_ALERT_DAYS (60) days before the active connection's certificate expires,
 * `raiseCertificateExpiryIssues` publishes one outbox event per connection (marked by
 * `expiry_notified_at`, so never twice). Its handler `salesforce.certificate` throws a permanent
 * error while that connection is still active and its certificate still within the window, so
 * the outbox dead-letters it into the Sync issues inbox with the plain-words message, as inbound
 * issues are (DL-0295). "Retry" there re-checks: once the key was replaced or the connection
 * disconnected, the delivery succeeds and the issue settles.
 *
 * The worker registers the handler and calls `raiseCertificateExpiryIssues` from its daily
 * schedule (T-0519).
 */
import type { Database } from '@ledgerforce/db';
import { sql, type Transaction } from 'kysely';
import { EXPIRY_ALERT_DAYS } from './certificate.ts';

type Trx = Transaction<Database>;

export const CERTIFICATE_EXPIRING_TOPIC = 'salesforce.certificate.expiring';
export const SALESFORCE_CERTIFICATE_HANDLER = 'salesforce.certificate';
export const CERTIFICATE_EXPIRING_CODE = 'salesforce_certificate_expiring';

export interface ExpiryEvent {
  topic: typeof CERTIFICATE_EXPIRING_TOPIC;
  companyId: string;
  aggregateType: 'salesforce_connection';
  aggregateId: string;
  payload: { companyId: string; connectionId: string; notAfter: string };
}

/** Writes the event in the caller's transaction (the worker wires the outbox `enqueue`). */
export interface ExpiryEvents {
  publish(trx: Trx, event: ExpiryEvent): Promise<void>;
}

/** A permanent delivery failure: the outbox dead-letters it into the Sync issues inbox at once. */
export class CertificateExpiringError extends Error {
  readonly retryable = false;
  readonly kind = 'certificate';
  readonly errorCode = CERTIFICATE_EXPIRING_CODE;
  constructor(message: string) {
    super(message);
    this.name = 'SalesforceCertificateExpiring';
  }
}

/**
 * Publish one event for each active connection of the tenant whose certificate expires within
 * EXPIRY_ALERT_DAYS of `asOf` and that has not been notified. Returns how many were published.
 */
export async function raiseCertificateExpiryIssues(
  trx: Trx,
  asOf: Date,
  events: ExpiryEvents,
): Promise<number> {
  const { rows } = await sql<{ id: string; company_id: string; cert_not_after: Date }>`
    UPDATE app.salesforce_connection
       SET expiry_notified_at = ${asOf}
     WHERE status = 'active'
       AND expiry_notified_at IS NULL
       AND cert_not_after IS NOT NULL
       AND cert_not_after <= ${asOf}::timestamptz + make_interval(days => ${EXPIRY_ALERT_DAYS})
    RETURNING id, company_id, cert_not_after`.execute(trx);
  for (const r of rows) {
    await events.publish(trx, {
      topic: CERTIFICATE_EXPIRING_TOPIC,
      companyId: r.company_id,
      aggregateType: 'salesforce_connection',
      aggregateId: r.id,
      payload: {
        companyId: r.company_id,
        connectionId: r.id,
        notAfter: r.cert_not_after.toISOString(),
      },
    });
  }
  return rows.length;
}

/** Outbox handler (`HandlerRegistry.register`) that keeps the Sync issue open while it holds. */
export function salesforceCertificateHandler(opts: { now?: () => Date } = {}): {
  name: string;
  topics: readonly string[];
  handle(
    trx: Trx,
    event: { companyId: string | null; aggregateId: string; payload: Record<string, unknown> },
  ): Promise<void>;
} {
  const now = opts.now ?? (() => new Date());
  return {
    name: SALESFORCE_CERTIFICATE_HANDLER,
    topics: [CERTIFICATE_EXPIRING_TOPIC],
    async handle(trx, event) {
      const asOf = now();
      const { rows } = await sql<{ expires: string; expired: boolean }>`
        SELECT to_char(c.cert_not_after AT TIME ZONE coalesce(
                 (SELECT report_timezone FROM app.sod_settings LIMIT 1), 'Australia/Sydney'),
               'FMDD Mon YYYY') AS expires,
               c.cert_not_after <= ${asOf} AS expired
          FROM app.salesforce_connection c
         WHERE c.id = ${event.aggregateId}
           AND c.status = 'active'
           AND c.cert_not_after <= ${asOf}::timestamptz + make_interval(days => ${EXPIRY_ALERT_DAYS})`.execute(
        trx,
      );
      const r = rows[0];
      // Replaced, disconnected, or no longer within the window: nothing to report.
      if (!r) return;
      throw new CertificateExpiringError(
        r.expired
          ? `The certificate of the Salesforce connection expired on ${r.expires}; Salesforce now refuses it. ` +
              'Prepare a new certificate in Settings → Salesforce, upload it to the External Client App, then check and connect.'
          : `The certificate of the Salesforce connection expires on ${r.expires}. ` +
              'Prepare a new certificate in Settings → Salesforce, upload it to the External Client App, then check and connect, before that day.',
      );
    },
  };
}
