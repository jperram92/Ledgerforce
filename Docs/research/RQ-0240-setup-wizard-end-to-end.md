---
id: RQ-0240
title: How to prove that a fresh tenant completes setup through the UI, and what the wizard still lacks for it
status: answered
opened: 2026-12-13
resolved: 2026-12-13
opened_by: claude
linked_tasks: [T-0182, T-0091, T-0400]
linked_adrs: [ADR-0067, ADR-0075, ADR-0080]
superseded_by:
---

# RQ-0240 — Setup wizard end to end through the UI

## Questions

Q1. T-0182 AC-1 says "against the real API and database"; the round brief says "use the existing
API-faking pattern in tests/e2e/web". No Playwright spec in the repository starts the NestJS API or
PostgreSQL. What can this card prove honestly, and what moves to another card?

Q2. Steps 5 (Connect Salesforce) and 6 (Import from Salesforce) have no LedgerForce screen
(DL-0601). How does a fresh tenant complete them "through the UI"?

Q3. Which gaps in step wiring, navigation and completion state block a person walking the ten
steps by entering each setting on its own screen?

## Sources consulted

| # | Source | Retrieved | Fact used |
|---|---|---|---|
| S1 | `packages/modules/setup/src/wizard-validators.ts` | 2026-12-13 | The exact missing-list wording of every step; step 2 is satisfied by a chart with every core system role bound; steps 5 and 6 read `app.salesforce_connection`, `app.salesforce_billing_settings` and imported parties/products; step 8 needs an approved remittance account when bank transfer is accepted; step 10 needs an active Owner/Finance Admin and saved SoD settings. |
| S2 | `packages/modules/gl/templates/au-services-smb.json` | 2026-12-13 | The AU template: 53 accounts with system roles, 3 party profiles, 5 product profiles; every product has a revenue account and an expense or COGS account, so with the AU tax codes in force the matrix has no gaps. |
| S3 | `apps/api/src/setup/wizard.db.test.ts`, `apps/api/src/app.ts` (`createApi`) | 2026-12-13 | The API half of the wizard is proven against PostgreSQL as lf_app (SS-PLAT-120); `createApi` boots Nest with decorators compiled by SWC in the `api-db` vitest project; sessions are cookies seeded by the test. |
| S4 | `packages/db/src/testing/start-test-database.ts`, `global-setup.ts` | 2026-12-13 | The DB harness starts a throw-away cluster (Testcontainers, local initdb or `LF_TEST_DATABASE_URL`) for vitest globalSetup only; Playwright has no equivalent. No PostgreSQL is running in this sandbox. |
| S5 | `playwright.config.ts`; `node_modules/.pnpm/playwright-core@1.63.0/.../types.d.ts` (`page.route`) | 2026-12-13 | Playwright transforms specs itself (no SWC decorator metadata), and `page.route` fulfils requests per page; every tests/e2e/web spec fakes the API this way. |
| S6 | `tests/e2e/web/setup-wizard.spec.ts`, `settings-*.spec.ts`, `posting-profiles.spec.ts`, `opening-balances.spec.ts` | 2026-12-13 | Each screen is proven alone against its own fake; the wizard spec's fake holds static missing lists; no spec walks the screens in sequence with one shared state. |
| S7 | `apps/web/src/setup/wizard-logic.ts` (`STEP_WHERE`), `apps/web/src/gl/ChartPage.tsx`, `apps/web/src/sync/SyncIssuesPage.tsx`, settings pages | 2026-12-13 | Steps 1, 3, 4, 8, 10 link to settings screens that have "Back to Set up your company"; steps 7 and 9 have "Back to the setup steps"; step 2 (Chart of accounts) and step 6 (Salesforce sync issues) link to everyday screens with no way back. |
| S8 | Design §4.1, DL-0567, DL-0601, ADR-0075 | 2026-12-13 | Ten ordered steps; the wizard explains and links, it builds no settings forms; the API derives state. |
| S9 | Comparable products (prior knowledge; the sandbox blocks their sites, so not re-read today) | — | Shopify's admin "setup guide", Xero's and QuickBooks Online's onboarding checklists and Odoo's accounting onboarding panel keep a checklist that links out to the real settings screens, mark an item done when its data exists, and stop showing the checklist prompts once setup is finished. External connections (bank feeds, connected apps) are done in the other system and the checklist re-checks. Treated as supporting context only, not as a cited fact. |

## Findings

F1. A real-stack Playwright run needs three things the repository does not have: a Playwright
global setup that starts a test cluster and migrates it (S4), a way to boot `createApi` outside
vitest's SWC transform (S3, S5: a built `dist` or a child process with SWC), and a session cookie
for a provisioned Owner in a new tenant with the AU template loaded. That is a harness of its own,
larger than this card's estimate (150 lines).

F2. What the UI half needs proving is that the screens, in sequence, produce exactly the state the
validators read. A single stateful fake that (a) records every write the screens send and (b)
derives each step's missing list from that state with the validators' wording (S1), seeded with the
real AU template (S2), proves that without duplicating any rule in the browser. The API half is
already proven against PostgreSQL (S3, SS-PLAT-118..121).

F3. Steps 5 and 6 are done in Salesforce by design (DL-0601). The wizard already says so and offers
"Check again" (S7); comparable checklists behave the same way (S9). No new screen is needed; the
journey models the Salesforce side as a change of state between two reads.

F4. Walking the steps exposes one navigation gap: after following step 2's link (Chart of
accounts) or step 6's link (Salesforce sync issues) there is no link back to the steps (S7). These
are everyday screens, so a permanent "back to setup" link would be noise once setup is complete.

## Conclusion

1. T-0182 proves AC-1's UI half: one Playwright journey per width (1440 and 390) in which the Owner
   of a fresh AU company enters every setting on its own screen and completes all ten steps; the
   gap check shows no gaps; every page passes axe; screenshots at every step at 1440 and the key
   steps at 390. The fake follows F2 (DL-1480).
2. The real-stack run (Playwright against `createApi` and a migrated PostgreSQL) is carded as
   T-0400 (F1).
3. Steps 5 and 6 stay as they are (F3).
4. Chart of accounts and Salesforce sync issues show "Back to the setup steps" while the company's
   setup is not complete, and not afterwards (F4, S9; DL-1481). The link reads the wizard the
   wizard screen already caches, only for people with settings.read.
