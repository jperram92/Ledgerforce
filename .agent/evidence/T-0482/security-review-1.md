# Security review T-0482: role re-binds and report time zone changes wait for a BAS recording

- Reviewed: 920510d1 against dbf56a3d. Independent reviewer (claude), not the builder.
- **Verdict: PASS.** The fence works for both writers and I found no deadlock. Three Low findings; L1 and L2 are small fixes worth making before merge.

## Findings

### L1 (Low): a re-bind takes another tenant's fence before checking the company
`packages/modules/gl/src/rebind.ts:54`; the route (`apps/api/src/gl/accounts.controller.ts:68`) does not check the company first. The lock key holds only the company id. With tenant B recording a BAS, an Owner of tenant A sent a re-bind naming B's company: the request **waited** until B finished, then returned 404. A random id returned 404 at once.
Effect: someone who already knows B's company id can see when B is recording, and briefly holds a shared lock B's recorder would wait for. No data is read or changed. It needs `settings.chart.manage` and a UUID that is not easy to guess, hence Low. The other BAS routes check the company first.
Fix: call `companyOf` in the route, or look the company up under RLS in `rebindSystemRole` before the fence. The "holds no lock at all" test must then allow a read lock on `app.company`.

### L2 (Low): settings changes that wait together overwrite each other
`apps/api/src/sod/sod.controller.ts:135-160`. The route reads the current settings, merges the request and inserts a full row. Shared fences do not serialise two changes, so both waiting requests are released together and read the same old row. I sent `small_team_mode: true` and then a time zone change:

| Situation | Lost changes |
|---|---|
| One after the other | 0 of 12 |
| Overlapping, no recorder | 1 of 12 in one run, 12 of 12 in another under heavier load |
| Both sent during a recording | 12 of 12 |

The race existed before, but the fence makes it near certain during a recording. These are segregation-of-duties controls, so one change can be silently undone; both rows stay in the audit log. Owner only.
Fix: after the fence, take an exclusive per-tenant advisory lock before `loadSodSettings`. Take it after the fence, never before.

### L3 (Low): the settings route waits more often, and blocks more, than it needs to
- A change that does not touch the time zone waited, and so did an invalid body (400 only after the recording ended). An Owner tightening approval limits is delayed by an unrelated BAS.
- While it waits for company 2, it holds company 1's shared fence. If someone then starts recording company 1, that recorder queues, and company 1's postings queue behind it. I reproduced this: a company 1 writer waited although only company 2 was being recorded.
- When the session's `last_seen_at` is due for its once-a-minute update, the request holds that session row while it waits. Another request by the same user then also waited. This contradicts DL-1746 and the test header ("only read locks"); the test uses a fresh session, so it cannot see it.

Fix: validate the body first, and take the fence only when the time zone really changes, then re-read the settings.

### Info
- **No timeout.** I found no lock or statement timeout, and no client timeout in the settings code I searched. The user sees a disabled Save button and no explanation until the recording ends (about 4 s with 2,000 contracts in the T-0457 review). T-0476 covers the duration.
- **A company created while the request waits is not fenced.** I confirmed the change commits while the new company's fence is closed. A real recording there would need its settings and lodgement created within that wait.
- **Documentation.** The rules in `packages/ledger/src/bas-recording-fence.ts` mention re-binds but not the time zone writer, `holdBasRecordingFenceForTenant` or the chart load.

## 1. Writers
- **Roles:** `rebindSystemRole` and `loadChartTemplate` are the only product code that writes either role table. No migration, SQL function, trigger, import or wizard step writes them; the triggers only check. `loadChartTemplate` is called only by test fixtures.
- **Time zone:** `POST /sod/settings` is the only writer of `sod_settings`. The setup wizard only reads it.
- **Direct SQL as `lf_app`** can still write both without the fence. This is a documented module rule.

## 2. Other inputs
| Input | Result |
|---|---|
| `tax_settings` | Not fenced. The basis is read once and used for all labels. It is read a second time only for the warnings, which are returned and not stored |
| `credit_note_bas` | Not read by the recorder; it is applied when a document posts |
| Tax codes | Labels and kind are not updatable by `lf_app`, and no product code updates tax codes |
| Accounts | The label query reads the account type. No product code updates `app.account`; direct SQL could |
| Company | `tax_rounding` is read once, for the drift list, which is not stored |
| Fiscal periods | Not read by the recorder |

I found no remaining input that could make a stored snapshot inconsistent through product code.

## 3. Lock order
A recorder takes only its own company's fence and then waits for nothing these writers hold. Shared fences do not conflict with each other. Neither new writer takes a period lock. A mixed run of 124 operations (80 postings, 20 stand-in recorders, 16 re-binds, 8 settings changes over two companies) all succeeded with 0 deadlocks. See L3 and Info for long waits.

## 4. Move to @ledgerforce/db
Same key and same SQL. The ledger package re-exports the very same function objects (checked at run time). The move adds no new power: any module with a transaction could already take an advisory lock. The lint rule against ledger writes outside `packages/ledger` is unchanged.

## 5. Users without permission
An AP clerk got 403 at once on both routes during a recording, so cannot make others wait. Another tenant's settings change was not delayed. L1 is the only cross-tenant effect I found, and it needs `settings.chart.manage`.

## 6. DL-1746
**Can be accepted**, with a follow-up entry that corrects two statements: a waiting settings change can also hold its session row, and a re-bind must check the company before the fence (L1). The rejected alternatives are sound, except that "the fence costs nothing" does not hold for the settings route (L3).

## What I ran (local initdb Postgres harness)
- Re-bind, fence, allocation, BAS review and lodgement suites: 61 passed. API SoD, re-bind and BAS suites: 46 passed.
- With the settings fence removed, the SS-PLAT-537 API test failed, so it does test the fence.
- Probes record outcomes rather than assert them: `probe.db.test.ts.txt`, `probe.txt`, `probe-lost.txt` in `/tmp/claude-0/s/154804194945/scratchpad/secrev-t0482/`. Recorders in the probes hold the fence only; they are not full `recordLodgedBas` runs.

## Not checked
Full verify.sh, Playwright, the settings page in a browser, connection-pool exhaustion, reverse-proxy timeouts, `pnpm audit` (no package manifest changed).
