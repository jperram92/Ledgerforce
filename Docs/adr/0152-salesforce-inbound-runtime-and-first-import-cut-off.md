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

Proposed, 2026-12-27 (T-0519). Research: RQ-0272. Plan: the T-0519 card and DL-1831. It is not
accepted until:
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

## Decision (proposed)

1. **Tick and queues.** The owner-role scheduler fans out `salesforce.inbound.tick` per active
   tenant every minute (ADR-0062 pattern). The worker's tick (lf_app) holds the streams and queues
   `salesforce.import.step`, `salesforce.poll`, `salesforce.resync` and `salesforce.nightly`, each
   with a per-company singleton key and its own concurrency, apart from the outbox queues.
2. **Streams under leases.**
   - One `/data/ChangeEvents` stream per active connection, in one worker process, owned through a
     lease row (60 s, renewed every 20 s).
   - The cursor's compare-and-set remains the second guard.
   - At most `LF_SALESFORCE_MAX_STREAMS` per process.
   - On every renewal the holder re-reads its connection and stops on a disconnect or a replaced
     key.
3. **Order without gap or double.**
   - A stream starting at LATEST polls its CDC objects from their watermarks only after its first
     server answer.
   - The first import reads only after the stream has its cursor.
   - CDC batches and import or poll sub-transactions take one advisory lock per company, so the
     convergence rule (RQ-0103 F7) cannot interleave.
   - The first import goes in reference order (Account, Contact, Product2, Opportunity, Order,
     their lines), in bounded steps of sub-transactions of at most 200 rows.
4. **No open transaction during a call to Salesforce.** Token refresh uses a lease column: claim
   in a short transaction, exchange outside, store in a short transaction. Pages and describes are
   already outside transactions.
5. **First-import cut-off (accounting).**
   - The billing settings gain a required `invoice_from` date.
   - An Opportunity or Order won or activated before it is mirrored but never invoiced
     automatically.
   - The default is the day the connection is first saved (report time zone). A person may choose
     an earlier day, not before the first tax settings row.
   - The import shows how many sources were left out.
   - Reason: those deals were invoiced, and their GST reported, in the system used before; a
     second invoice would double revenue and GST.
6. **Fallback and words.**
   - When the stream cannot run, every object is polled until it runs again.
   - One Sync issue per connection and kind, in plain words.
   - Logs carry counts, ids and codes, never values.

## Consequences

- Additive migrations: a lease table, import tables, `token_refresh_until`, `org_id` (T-0518) and
  `invoice_from`. All tenant tables have RLS ENABLE + FORCE.
- No posting rule changes. Decision 5 only prevents drafts; the goldens are unchanged. A test
  proves no draft for a deal won before the date and one draft after it.
- No new runtime dependency (the gRPC and Avro packages are ADR-0032's).
- The write-back's in-transaction HTTP (T-0067) is not changed here; it is reported for its own
  card.

## Alternatives considered

- **pg-boss jobs for the streams.** Rejected: a stream lives for hours, beyond a job's expiry, and
  a job retry would replay batches.
- **Advisory session locks for the streams.** Rejected: each needs a dedicated pooled connection
  for its whole life, and no table shows who holds what.
- **Invoice every won deal and let people void them (no cut-off).** Rejected: auto-approval
  posts, and voiding hundreds of invoices is error-prone.
- **Default `invoice_from` = start of the first BAS period.** Rejected as the default: deals won
  earlier in that period may already have been invoiced in the old system. It stays a choice a
  person can make.
