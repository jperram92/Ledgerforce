/**
 * What an allowed org change does to each piece of Salesforce state (T-0518, ADR-0151 decision
 * 5b). Every table in `app` named `salesforce_*`, and every column named `salesforce_*` on
 * another table, is classified here; a database test fails for one that is not, so state added
 * later cannot silently survive an org change keyed to the old org.
 *
 * - reset: cleared by `resetOrgKeyedState` on an allowed org change;
 * - evidence: proves data moved (ADR-0151 5a) and is never reset; it blocks an org change;
 * - history: kept as it is (it records what happened, not where to read next);
 * - configuration: kept; the setup screen asks to check it against the new org;
 * - connection: the connection itself (superseded / used as in decision 2).
 */
export type OrgKeyedClass = 'reset' | 'evidence' | 'history' | 'configuration' | 'connection';

export const ORG_KEYED_STATE: Readonly<Record<string, OrgKeyedClass>> = {
  salesforce_replay_cursor: 'reset',
  salesforce_resync_request: 'reset',
  salesforce_sync_object: 'reset',
  salesforce_reconciliation: 'reset',
  salesforce_inbound_change: 'evidence',
  // T-0519: a started first import is evidence that data moved (salesforceDataMoved); its rows
  // exist only once an org change is refused, so they never need a reset.
  salesforce_import: 'evidence',
  salesforce_import_object: 'evidence',
  salesforce_event_inbox: 'evidence',
  salesforce_billing_source: 'evidence',
  salesforce_billing_source_line: 'evidence',
  salesforce_writeback_reconciled: 'evidence',
  salesforce_reconciliation_run: 'history',
  salesforce_billing_settings: 'configuration',
  salesforce_profile_mapping: 'configuration',
  salesforce_connection: 'connection',
  salesforce_key_pair: 'connection',
  'party.salesforce_account_id': 'evidence',
  'party_contact.salesforce_contact_id': 'evidence',
  'sales_invoice.salesforce_opportunity_id': 'evidence',
  'product.salesforce_product2_id': 'evidence',
};
