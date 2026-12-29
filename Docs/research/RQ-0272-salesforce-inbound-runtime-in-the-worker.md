---
id: RQ-0272
title: Running the Salesforce inbound path in the worker — first import, CDC handover, polling fallback, nightly run, won deals, leases, limits, stop
status: answered
opened: 2026-12-27
resolved: 2026-12-27
opened_by: claude
linked_tasks: [T-0519, T-0518, T-0520, T-0064, T-0065, T-0066, T-0069, T-0070, T-0071, T-0110]
linked_adrs: [ADR-0006, ADR-0007, ADR-0008, ADR-0032, ADR-0062, ADR-0152]
superseded_by:
---

# RQ-0272 — Running the Salesforce inbound path in the worker

## Question

RQ-0270 G7 found that `apps/worker/src/main.ts` starts only the write-back. The CDC subscriber
(T-0064), the inbound mapping (T-0065), polling (T-0066), the closed-won source (T-0069) and the
nightly reconciliation (T-0070) are built and tested, but nothing calls them. T-0519 must run them
for every active connection. This record answers:

- **Q1** What each module needs to run, and what is missing between them.
- **Q2** How the first import runs: order of objects, size, restart.
- **Q3** How the import hands over to changes without a gap or a double.
- **Q4** Lost replay position, polling fallback, nightly run, purges.
- **Q5** Won deals to draft invoices during and after the first import.
- **Q6** The process: jobs, workers, tenants, locks, back-off, limits, disconnect, replaced key,
  clean stop, no open transaction during a call to Salesforce.
- **Q7** What people see: Sync issues, import progress, start line, logs.
- **Q8** What T-0518 (the connection API) must provide.
- **Q9** What only a real Salesforce org can show.

## Sources consulted

- **S1** The code at d3e498c5 (read 2026-12-27), cited by path in each finding:
  `packages/connectors/salesforce/src/{pubsub,inbound,polling,reconcile,billing}/`,
  `connection-store.ts`, `writeback/writeback.ts`, `writeback/collections.ts`,
  `apps/worker/src/{main,consumers,inbox-poll-jobs}.ts`, `apps/worker/src/cli/scheduler.ts`,
  migrations 0017, 0026, 0050–0053.
- **S2** The cards and their open points: T-0064 ("Not proven / follow-ups": the resync consumer,
  the supervisor, inbox retention), T-0065 (the issue handler is not registered), T-0066 and T-0070
  (worker wiring left as follow-ups), T-0069, T-0518, T-0520; RQ-0270 G6, G7, C1–C3 (branch
  `origin/feat/T-0516-first-company`).
- **S3** Earlier research, used as sources and not repeated:
  - RQ-0036: Pub/Sub proto; keepalive with `latest_replay_id` within 270 s; `num_requested` ≤ 100;
    72-hour retention; an invalid replay id; "an initial load is a reconcile job, not a 72 h
    replay".
  - RQ-0103: SystemModstamp delta; queryAll pages ≤ 2,000 records, one API call each; overlap window.
  - RQ-0110: Get Deleted ≤ 15 days; full id comparison on a delete-log gap.
  - RQ-0106: won/activated rules.
  - RQ-0024: the JWT bearer flow issues no refresh token; a new assertion gives a new token.
- **S4** Design §5.1–§5.6 (connector per org, CDC objects, allocation, polling fallback, nightly run,
  reliability rules 1–5) and `apps/worker/AGENTS.md` (back-off 1 min–6 h then Sync issues; the
  `/limits` share, default 25 %; an outage never blocks accounting).
- **S5** Salesforce, Pub/Sub API allocations (via WebSearch, 2026-12-27;
  developer.salesforce.com does not resolve from this session, so pages were not fetched):
  - a gRPC channel carries at most 1,000 concurrent streams;
  - delivery to Pub/Sub subscribers counts against the 24-hour event delivery allocation shared by
    all subscribers.
  - https://developer.salesforce.com/docs/platform/pub-sub-api/guide/allocations.html
- **S6** Salesforce, Change Data Capture allocations (via WebSearch, 2026-12-27):
  - delivery is a rolling 24-hour allocation shared by all subscribers; one table gives
    Performance/Unlimited 50,000, Enterprise 25,000, Developer 10,000;
  - without the add-on the default cannot be exceeded: an error is returned and the subscription
    is disconnected;
  - the number of entities selectable for CDC is capped without the add-on (the value was not in
    the extract);
  - the add-on adds 100,000 deliveries a day and removes the entity cap.
  - https://developer.salesforce.com/docs/atlas.en-us.change_data_capture.meta/change_data_capture/cdc_allocations.htm
- **S7** Salesforce, Pub/Sub API "Handle Errors", "Retry Long-Lived RPC Calls" and "Supported
  Authentication" (via WebSearch, 2026-12-27):
  - after an error the service closes the stream, and the client must start a new Subscribe call;
  - UNAUTHENTICATED `sfdc.platform.eventbus.grpc.service.auth.error` can be intermittent, caused by
    "Lock sessions to the IP address", or caused by a major release invalidating the session:
    fetch a new token and retry;
  - an open Subscribe stream is kept alive by keepalives whatever the session timeout.
  - https://developer.salesforce.com/docs/platform/pub-sub-api/guide/handling-errors.html
  - https://developer.salesforce.com/docs/platform/pub-sub-api/guide/supported-auth.html

## Findings

### F1. What each module needs, and the gaps between them (Q1)

| Module | Needs to run | Has today | Missing |
|---|---|---|---|
| `runSubscription` (T-0064) | db, tenant, company, channel, a Pub/Sub client, `auth()` returning token + instance URL + **org id**, the handler | Cursor compare-and-set, per-key dedupe, gap/overflow → resync request, keepalive cursor, replay reset | A supervisor: one stream per connection, restart with back-off, token refresh on `auth`, stop on disconnect. **The org id**: `PubSubAuth.tenantId` is the 18-character org id, which no table stores (migration 0017 has none). |
| `inboundCdcHandlers` / `applyInboundChange` (T-0065) | The inbound context, with `billing` for won deals | Idempotent mapping, convergence by timestamp (`staleBy`), issues as outbox events | Registration of `salesforceInboundIssueHandler` in the worker (not registered: no caller in `apps/`). A **per-company lock**: `staleBy` reads, then writes. Two transactions on the same record (an import page and a CDC batch) can both read "not stale" and commit in the wrong order. |
| `pollObject` / `runPollingCycle` (T-0066) | A `QuerySession` (token, instance URL, gate, budget share), issue sink | Page-by-page commit with the watermark; ordered `SystemModstamp, Id`; no HTTP inside a transaction | A schedule; a page cap per job (the first import of a big object is one call today); a describe per run, not per poll (each poll spends one describe call). |
| `listResyncRequests` (T-0064) | — | Rows written by the subscriber | **No consumer.** T-0064 noted it; no card owns it. |
| `runNightlyReconciliation` (T-0070) | Query and REST sessions | Claim by one UPDATE (two workers never run one company), run log, retry within the hour | A tick that calls it per company. |
| `evaluateBillingSource` (T-0069) | `billing` deps (document outbox, posting) | Drafts once per source, lock-date policy, issues | **No cut-off date**: see F5. |
| `getAccessToken` | A transaction, the KMS, token HTTP | Row lock so callers share one exchange | **The HTTP exchange runs inside the caller's transaction under `FOR UPDATE`**, which breaks the T-0519 rule "no open transaction during a call to Salesforce". The write-back (T-0067) also sends its sObject Collections request inside the outbox transaction. That is existing behaviour outside T-0519, and is reported for a card of its own. |

### F2. First import (Q2)

- The first import is `pollObject` from a null watermark (`since` = epoch), as RQ-0036 planned
  ("an initial load is a reconcile job"). It reads queryAll ordered by `SystemModstamp, Id`. Each
  page commits its rows and the watermark together, so a restart resumes from the last committed
  page minus the overlap window. Rows read twice are logged duplicates.
- **Order** follows the references the mapping resolves:
  1. Account;
  2. Contact (needs its Account);
  3. Product2;
  4. Opportunity, then Order (need Accounts);
  5. OpportunityLineItem, then OrderItem (need the header and the Product2).
  - Out of order nothing is lost: a Contact before its Account becomes an issue that "Retry"
    re-maps. But it would fill the Sync issues inbox during the import, so order matters.
- **Size and cost** (S3 RQ-0103): one API call per 2,000 records plus one describe per object. A
  small business with 20,000 Accounts, 40,000 Contacts, 2,000 products, 30,000 Opportunities and
  60,000 lines spends about 80 calls. That is far below any edition's daily allocation, so the
  import is limited by the database work, not by Salesforce.
- **Bounded steps.** One job imports at most N pages (proposal: 5 pages = 10,000 records), then
  queues the next step. A step never holds one long transaction. A page's rows are applied in
  sub-transactions of at most 200 rows, each advancing the watermark to its highest stamp.
  - This is safe because rows are ordered by stamp and the next read starts at the watermark minus
    the overlap. So postings, emails and refunds are never queued behind a long lock (AC-4).
- **Restart.** The import's state is the object list with a per-object watermark and "done".
  - A crash loses at most the sub-batch in flight.
  - A replaced key continues the same import (same org, Q8).
  - A disconnect pauses it.
  - A reconnect to the same org resumes it.
- **Purges after the import.** `deletes_checked_until` is null after an import, so the first
  nightly run would do a full id comparison of every object. The import sets it to the Salesforce
  time the import started, so the next night's Get Deleted covers from there. Records purged
  before the import were never imported.

### F3. Handover from import to changes (Q3)

- The order that leaves no gap:
  1. open the CDC stream at LATEST;
  2. wait for its first server answer (an event, or a keepalive within 270 s, S3 RQ-0036). The
     cursor is then stored and the stream is positioned;
  3. only then read the import pages.
- Any change committed after the stream was positioned arrives by CDC. Any change before it is in
  the import, because the import reads the current state.
- A change in both is applied once: the idempotency keys of CDC and snapshots differ, and the
  convergence rule (`staleBy`, RQ-0103 F7) drops the older state.
- **Required for this:** the per-company inbound lock (F1). The CDC batch and the import
  sub-transaction take the same advisory transaction lock (`lf.salesforce.inbound:<company>`), so
  `staleBy`'s read and the write are never interleaved.
- If the worker stops before the first answer, there is no cursor. The next start opens at LATEST
  again and repeats step 2. The import is not marked done until its stream had a cursor, so the
  gap is covered by the next catch-up poll (F4).

### F4. Lost replay position, polling, nightly, purges (Q4)

- **Catch-up rule:** whenever a stream starts at LATEST (no cursor, a reset cursor, or more than
  72 h away), it polls every CDC-mode object from its watermark once its first answer has arrived.
  - A CDC-mode object's watermark moves only by polls (the import, nightly runs, catch-ups), so a
    poll from it covers everything the stream may have missed.
- **Replay id rejected** (`replay_reset`): the subscriber already clears the cursor and records a
  resync request. The runtime then restarts at LATEST with the catch-up rule. The new **resync
  consumer** marks a request resolved when its entity's watermark has passed the request's commit
  timestamp.
- **Polling fallback:**
  - objects in `polling` mode are polled when due (`next_poll_at`, default every 900 s);
  - when the stream cannot run (allocation used up, CDC not enabled, a fatal error), every object
    is polled until it runs again;
  - the fallback is raised once as a Sync issue in plain words (F7).
- **Nightly run:** `runNightlyReconciliation` per company, from the tick; its claim already
  serialises workers.
- **Purges:** part of the nightly run (RQ-0110); see F2 for the first run.

### F5. Won deals during the first import (Q5) — an accounting risk

- The first import reads **every** Opportunity. `evaluateBillingSource` drafts an invoice for any
  won source with complete lines and no invoice, whatever its close date (`source_date` becomes
  the issue date, moved to the first open date by the lock policy). A company with three years of
  won deals would get one draft invoice per deal. With auto-approval they would post revenue and
  GST that were invoiced and reported in its old system.
- No setting stops this today (`salesforce_billing_settings`: trigger, won stages, format only).
- **Proposal (ADR-0152, accounting):** a required `invoice_from` date in the billing settings.
  - Sources whose won or activated date is before it are mirrored but never invoiced
    automatically.
  - The default is the day the connection is first saved (report time zone).
  - A person may choose an earlier day, not before the first tax settings row, and the page warns
    that deals won from that day on will be invoiced by LedgerForce.
  - The import counts the sources left out and shows that count.
  - This prevents invoicing a deal twice, once in the old system and once here.
- How comparable products handle a first sync was not researched here: no source was reachable
  from this session. ADR-0152's research must compare them before acceptance. The proposal rests
  on the double-invoicing risk above, which the code shows.

### F6. The process (Q6)

- **Jobs and workers.**
  - The owner-role scheduler fans out `salesforce.inbound.tick` per active tenant every minute,
    as the bills inbox does (ADR-0062; it reads no tenant data).
  - The worker's tick (lf_app, one tenant) lists the tenant's active connections and for each:
    1. makes sure a stream is held;
    2. queues the due work on separate queues, each with a singleton key per company:
       `salesforce.import.step`, `salesforce.poll`, `salesforce.resync`, `salesforce.nightly`.
    - The tick itself takes milliseconds.
  - These queues have their own concurrency, so they never take the outbox's worker slots
    (AC-4).
- **Streams across workers and tenants.**
  - A stream lives in one worker process, long-lived and not a job.
  - Ownership is a lease row per (company, channel): holder = the process id, expires 60 s,
    renewed every 20 s by the holder.
  - A tick on another worker sees an unexpired lease and does nothing. A dead holder's lease
    expires and the next tick takes it.
  - The cursor's compare-and-set (`ReplayCursorConflict`) is the second guard: two streams can
    never both commit.
  - Each process holds at most `LF_SALESFORCE_MAX_STREAMS` streams (proposal 50).
  - One channel (`/data/ChangeEvents`) per connection, so a process with 50 streams is far below
    the 1,000 streams of one gRPC channel (S5).
- **Back-off.**
  - Stream transient errors: reconnect after 1 s, doubling to 5 min, with jitter.
  - `auth`: forget the token and sign again once, immediately (S7). A second refusal raises one
    Sync issue and backs off up to 6 h.
  - Jobs: pg-boss retry 1 min to 6 h, then the Sync issues inbox (AGENTS.md).
  - `throttled` (the budget share is reached) is not a failure: the job is rescheduled after the
    gate's reading goes stale (5 min).
- **Salesforce limits.**
  - REST calls (import, polls, nightly, describe) go through the existing `ApiUsageGate`, which
    reads org-wide usage from `Sforce-Limit-Info`. So workers in different processes see the same
    reading.
  - Proposal: inbound stops at 80 % of the connection's share, leaving room for the write-back,
    which accounting needs more.
  - CDC delivery counts against the event allocation (S6), not REST. When it is used up, the
    stream is disconnected (S6), and the runtime falls back to polling until the next day.
  - Describe once per object per hour, not once per poll.
- **Disconnect or replaced key while running.**
  - The holder re-reads its connection on every lease renewal (20 s).
  - Status no longer active, or a different connection id: the stream is aborted (`signal`) and
    the lease released. Jobs read the connection at their start and stop between pages.
  - A replaced key (same org, enforced by T-0518) restarts the stream with the new token from
    the stored cursor.
  - A disconnect leaves cursors and watermarks in place: a later reconnect to the same org resumes
    them, and nothing is deleted (directive 6).
- **Clean stop (SIGTERM).**
  1. Abort every stream: a batch in its database transaction finishes or rolls back whole, then
     the loop ends.
  2. Release the leases.
  3. `boss.stop({graceful})`, then destroy the pool.
  - All within the existing 10 s. A batch cut off mid-way rolls back and is replayed from the
    cursor.
- **No open transaction during a call to Salesforce.**
  - Pub/Sub reads, query pages and describes run outside transactions already (`runSubscription`,
    `pollObject`).
  - The token exchange does not (F1). Proposal: a token lease.
    1. A short transaction claims the refresh (`token_refresh_until = now() + 30 s` where it is
       null or past, returning whether this caller won). The winner signs and exchanges outside
       any transaction, then stores the token in a second short transaction.
    2. Others wait, reading the cache every 250 ms up to the lease.
    3. The cached-token read is its own short transaction.
  - This needs an additive column and an lf_app column grant. It is shared with T-0518's "test
    connection".
  - The write-back's in-transaction HTTP is reported for its own card (F1).

### F7. What people see (Q7)

- **Sync issues**, in plain words, one open issue per connection and kind, updated rather than
  repeated:
  - sign-in refused: "Salesforce refused LedgerForce's sign-in, so no changes arrive. Check the
    connection in Settings, Salesforce: the key, the integration user or its permission may have
    changed."
  - stream fallback: "Salesforce stopped sending changes as they happen (its daily allowance may be
    used up, or change data capture is not switched on for these objects). LedgerForce checks for
    changes every 15 minutes instead, until it works again."
  - import step failed after retries: "The first import from Salesforce stopped at <object>.
    LedgerForce retries; nothing imported so far is lost."
  - The record-level issues (unknown Account, unknown Product2, locked period) keep their T-0065
    and T-0069 messages. Internal numbers in them are card T-0517.
- **Import progress for T-0520:** a read function giving, per object, the state (waiting, running,
  done), records read, applied, issues, the last update, and the count of won deals left out by
  `invoice_from`. It is backed by an import table (F9).
- **Start line:** "salesforce inbound (KMS set)", or "salesforce inbound not run:
  LF_KMS_PROVIDER not set (the Salesforce key is sealed)", as the write-back says today.
- **Logs:** tenant, company, connection id, object name, counts, error codes. Never record
  values, names, e-mail addresses, tokens, the instance URL (a customer's My Domain) or Salesforce
  error bodies. A test captures the logs of a full import and asserts that no fixture value
  appears.

### F8. What T-0518 must provide (Q8)

1. **The org id**, from the token response's `id` URL (`…/id/<orgId>/<userId>`, RQ-0024), stored
   on the connection at save, and checked at every token exchange.
   - Replacing the key must keep the same org; a different org is refused in plain words.
   - Mixing two orgs' records under one company would corrupt parties and cursors.
2. Status: `active` (one per company), `superseded` (a replaced key) and `disabled` (a
   disconnect), with no deletion. A disconnect forgets the cached token, and the runtime stops
   within one renewal (≤ 20 s).
3. The token lease of F6, or no in-transaction exchange in the save and test routes. Both
   builders use one helper in `connection-store.ts`.
4. Billing settings with the required **`invoice_from`** date (F5, ADR-0152), plus trigger and
   won stages, saved before the import may start.
5. The CDC choice per object (`configureSyncObject`). Superseded by F10: ADR-0151 seeds all seven
   objects in polling mode, and the switch to CDC is a later screen.
   - The default must respect the CDC entity cap (S6): CDC for Account, Contact, Product2,
     Opportunity and OpportunityLineItem; polling for Order and OrderItem. The screens tell the
     user to select the same objects in Salesforce Setup.
   - Until Q9 confirms how to detect a missing selection, F4's fallback covers it.
6. Saving the first active connection creates the import request (pending); replacing the key
   does not restart the import.
7. Audit without secrets of connect, replace and disconnect (already in its ACs).

### F10. Checked against what T-0518 provides (ADR-0151 at 8a10e597, RQ-0271 F2; read 2026-12-27)

- **Provided:**
  - F8 items 1, 2 and 7 (org id, one org per company, statuses, audit);
  - item 6 differently: no import request row, but the seven sync rows with a null watermark plus
    the activation event, which T-0519 turns into its import;
  - item 5 differently: every object defaults to **polling**, not CDC.
- **Polling by default changes the plan:**
  - the first import needs no stream;
  - the handover of F3 applies only when an object is later switched to CDC: the stream opens,
    then a catch-up poll runs from the watermark;
  - the supervisor (part 6) is needed only once some object is in `cdc` mode, so it can merge after
    the import parts.
- **Still missing** (sent to the coordinator; T-0519 card section 4):
  1. a required `invoice_from` (F5, ADR-0152);
  2. a token path with no transaction open during the exchange (ADR-0151 decision 8 keeps the
     exchange under the row lock);
  3. the org-change reset must also clear `deletes_checked_until` and open resync requests, and
     must take the per-company inbound lock;
  4. "nothing has moved" must count an import that has started.
- **The order and size of the first import** need nothing from T-0518: T-0519 orders the seven
  objects itself and caps each step (F2). The due-now reconciliation row is held by T-0519 until
  the import is done, so the first nightly run does not repeat the import or compare every id.

### F9. Data the runtime adds (additive migrations)

- `app.salesforce_inbound_lease`: (tenant, company, channel, holder, expires_at, started_at).
- `app.salesforce_import` and `app.salesforce_import_object`:
  - the import request and per-object state for F2 and F7;
  - counts only, no record values.
- All three have RLS ENABLE + FORCE and the cross-tenant suite.
- `app.salesforce_connection.token_refresh_until` (F6) and `org_id` (F8, T-0518).
- `app.salesforce_billing_settings.invoice_from` (F5, ADR-0152; required by T-0518's route).

## Q9 — only a real org can show (for T-0110 or its own scratch-org card)

- The CDC entity cap for the edition and what Pub/Sub returns for an entity not selected (nothing,
  or an error?).
- The error code when the delivery allocation is used up, and whether a keepalive still arrives.
- A token expiring or a session invalidated under an open stream (S7) in practice, and IP locking.
- queryAll ordered by SystemModstamp on a large object: time per page, and whether the query times
  out before the first page.
- Get Deleted windows after a long outage.
- The real `id` URL shape and org id length in the token response.
- These are the scenarios for a scratch-org run. The fake servers stand in for all of them in CI
  (the AGENTS.md rule: CI never calls live Salesforce).

## Conclusion

- The modules compose into a runtime with five additions:
  1. a supervisor with leases;
  2. a per-company inbound lock;
  3. a page cap on polls;
  4. a resync consumer;
  5. the token lease.
- They also need two inputs from T-0518 (org id, `invoice_from`) and one accounting decision
  (ADR-0152: no automatic invoice for deals won before `invoice_from`).
- The handover leaves no gap because the stream is positioned before the import reads, and no
  double because of the convergence rule under one lock.
- Plan and parts: the T-0519 card.

## Confidence

- High for F1–F4 and F6 (read in the code; each cited function was opened).
- Medium for the Salesforce allocations (S5–S7 are search extracts, not fetched pages).
- Low for the edition-specific numbers, which Q9 must confirm.
- F5 compares with no other product yet (ADR-0152's research).

## Addendum 1 (2026-12-29, T-0519 part 5): the won date of an Order, and Opportunity.LastStageChangeDate (DL-1834 (c))

Sources:
- S-A1: Object Reference for the Salesforce Platform, Order. Search extract only, because
  developer.salesforce.com is not on this session's network list (2026-12-29):
  `ActivatedDate`, type `dateTime`, Filter, Nillable, Sort, Update, "Date and time when the order
  was activated." `ActivatedById` is the User who activated it.
- S-A2: RQ-0106 S5 (official Order reference read 2026-11-02): `StatusCode` is Draft or Activated;
  orders are created Draft; `EffectiveDate` is the Order Start Date; `ActivatedDate` exists.
- S-A3: Field Reference, OrderChangeEvent (search extract): `ActivatedDate` is a `datetime` in the
  change event as well.
- S-A4: a search for `Opportunity.LastStageChangeDate` (2026-12-29) found no reference page that
  gives its type or whether it is read-only.

Findings:
- **A1. Order.** `ActivatedDate` is a date and time, empty until the order is activated (Nillable).
  The extract lists it as updatable, so it may be set or edited by integrations. That does not
  matter here, because DL-1834 takes the decision once, at the first import read, and stores the
  date it saw.
  - The won date of an Order is `ActivatedDate`, taken as a calendar day in the company's report
    time zone, the same day the people using the org see.
  - When the field is empty, or is not in the queryable fields (field-level security; the describe
    cache leaves it out), it is `EffectiveDate` (S-A2), as DL-1834 says.
- **A2. Opportunity.** Not answered: no source confirms `LastStageChangeDate`. `CloseDate` stays,
  as DL-1834 (c) decided until this was answered. Q9's scratch-org run can check
  `LastStageChangeDate` with describe. Changing to it later would be a decision of its own: it
  would not change sources already decided.

Confidence: medium for A1 (search extracts that agree with RQ-0106's fetched page); A2 open, with
`CloseDate` as the safe choice (the field people edit, read once, stored).
