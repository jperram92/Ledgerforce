---
adr: 0152
title: "The worker runs the Salesforce inbound path per connection under leases; the first import invoices no deal won before a chosen date"
status: Proposed
date: 2026-12-27
author: claude
category: accounting, integration
human_gate: yes (delegated, DL-0263 accounting) — accounting review of decision 5 and independent security review before acceptance
supersedes: none
superseded_by: none
---

# ADR-0152: Salesforce inbound runtime and the first-import cut-off

## Status

Proposed, 2026-12-27 (T-0519). Research: RQ-0272. Plan: the T-0519 card, DL-1831 and DL-1832;
accepted by the coordinator with changes (DL-1833; the first-import rule DL-1834). It is not accepted
until:
- the coordinator accepts the plan;
- decision 5 passes an accounting review, with the comparison of other products that RQ-0272
  leaves open;
- the runtime passes an independent security review (T-0519 AC-5).

## Context and problem statement

The CDC subscriber, mapping, polling, closed-won source and nightly reconciliation exist, but the
worker runs none of them (RQ-0270 G7). Running them needs:
- an owner for each long-lived stream across several workers and tenants;
- an order between the first import and the stream;
- a token path with no open transaction during the call;
- a rule for deals won before the company used LedgerForce. The first import reads every
  Opportunity, and the closed-won source would invoice all of them (RQ-0272 F5).

## Decision (proposed; plan accepted with changes, DL-1833, DL-1834)

1. **Tick and queues.**
   - The owner-role scheduler fans out `salesforce.inbound.tick` per active tenant every minute
     (ADR-0062 pattern). It also fans out the daily certificate check (`raiseCertificateExpiryIssues`,
     ADR-0151).
   - The worker's tick (lf_app) and its start sweep of active connections queue
     `salesforce.import.step`, `salesforce.poll`, `salesforce.resync` and `salesforce.nightly`.
   - Each queue has a per-company singleton key and its own concurrency, apart from the outbox
     queues.
   - The connection events of ADR-0151 (`salesforce.connection.activated`, `.replaced`,
     `.disconnected`) cause an immediate tick for their company.
2. **Polling only in the first release** (DL-1833).
   - All seven objects are polled (900 s, overlap 300 s), plus the nightly run.
   - The CDC stream, with its leases, catch-up and per-process stream cap, is T-0524.
   - Known limit: changes arrive within about 15 minutes.
3. **Order, lock and bounded steps.**
   - The first import reads the seven objects in reference order (Account, Contact, Product2,
     Opportunity, Order, OpportunityLineItem, OrderItem), from ADR-0151's rows with a null watermark.
   - It runs in bounded steps: at most five pages a step, sub-transactions of at most 200 rows,
     each advancing the watermark.
   - Ordinary polls and the nightly run wait until the import is done.
   - Every apply transaction (import, poll, resync, nightly replay) takes one advisory lock per
     company, so the convergence rule (RQ-0103 F7) cannot interleave.
   - Two workers, a crash at any step, or a restore with an old watermark lose nothing and draft
     nothing twice. The database holds a draft's uniqueness (`sales_invoice.source_key` UNIQUE,
     `salesforce_billing_source.invoice_id` set once).
4. **No open transaction during a call to Salesforce.**
   - The token helper without one is built in T-0518 (DL-1833) and used here.
   - Query pages and describes already run outside transactions.
   - The write-back's own call inside a transaction is T-0525.
5. **First-import cut-off (accounting; exact rule DL-1834).**
   - `invoice_from` is required in the billing settings and defaults to the day of the first
     connection.
   - A source already won or activated when the first import reads it, with a won date before
     `invoice_from`, is kept, marked left out, and never drafted automatically, whatever is edited
     later.
   - A source that becomes won after the first import read it is drafted, whatever its close date
     says.
   - Changing `invoice_from` later drafts nothing. A person may draft one left-out source on
     purpose, once.
   - Drafts made during the first import, and hand-drafted left-out sources, are never approved
     automatically.
   - Left-out deals are counted and listed.
   - Reason: those deals were invoiced, and their GST reported, in the system used before; a
     second invoice would double revenue and GST.
6. **Fallback and words.**
   - One Sync issue per connection and kind, in plain words.
   - Logs carry counts, ids and codes, never values.

## Consequences

- Additive migrations:
  - import tables;
  - `invoice_from`;
  - the left-out columns on `salesforce_billing_source`.
  - The lease table moves to T-0524; `org_id` and the token columns are T-0518's.
  - All tenant tables have RLS ENABLE + FORCE.
- No posting rule changes. Decision 5 only prevents drafts; the goldens are unchanged. A test
  proves no draft for a deal won before the date and one draft after it.
- No new runtime dependency (the gRPC and Avro packages are ADR-0032's).
- The write-back's in-transaction HTTP (T-0067) is not changed here; it is card T-0525.
- Polling-only means changes arrive within about 15 minutes until T-0524.

## Alternatives considered

- **Run the CDC stream in the first release.** Deferred to T-0524 (DL-1833): polling covers every
  object without CDC set up in the customer's org, and keeps the first release small.
- **pg-boss jobs for the streams** (for T-0524). Rejected: a stream lives for hours, beyond a job's expiry, and
  a job retry would replay batches.
- **Advisory session locks for the streams.** Rejected: each needs a dedicated pooled connection
  for its whole life, and no table shows who holds what.
- **Invoice every won deal and let people void them (no cut-off).** Rejected: auto-approval
  posts, and voiding hundreds of invoices is error-prone.
- **Default `invoice_from` = start of the first BAS period.** Rejected as the default: deals won
  earlier in that period may already have been invoiced in the old system. It stays a choice a
  person can make.
