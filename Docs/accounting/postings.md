# Golden postings — LedgerForce

> **Status: APPROVED 2026-11-01** — the product owner delegated approval to the building agent (DL-0256):
> entries are approved on the basis of the AASB/GST research (RQ-0095, RQ-0096); errors surface in the golden tests.
> Superseded entries are kept with a forward link. Approved entries are changed only by superseding.
>
> Drafted by: claude (scribe) · Date: 2026-10-24 · Task: T-0007 · Research: [RQ-0090](../research/RQ-0090-golden-posting-tax-treatments.md)
> Approval: 2026-11-01 — the product owner approved all entries by instruction, delegating the review to the building agent (DL-0256); each entry records its basis (RQ-0095, RQ-0096).
> After approval this file is human-owned (AGENTS.md §5): agents propose changes in a PR comment or a new
> `Draft` entry that supersedes the old one; they never edit an Approved entry.

## How to read this file

- Every entry is a **golden posting**: the exact journal the posting engine must produce for a standard
  event in design §3.8 (plus the §4.5 deposit rule and the §3.4 rounding rule). The golden-posting runner
  (backlog card "Golden-posting test runner") parses the tables below and asserts the engine output line-for-line.
- Accounts are named by **system role** (`system:AR_CONTROL`), **posting-profile slot**
  (`product:PROFESSIONAL_SERVICES.revenue`), **tax-code account** (`tax:GST.collected`), **bank account binding**
  (`bank:OPERATING`) or **connector/setting binding** (`setting:ar.bad_debt_account`). The engine resolves these;
  tests must never hard-code account codes. Reference codes come from the AU services SMB template (below) and are
  illustrative only.
- All amounts AUD, company base currency AUD, `NUMERIC(19,4)` stored, shown to cents. GST 10%,
  **per-line, half-up to cents** (AU default, design §3.4) unless the entry says otherwise.
- GST basis for BAS columns: **accruals** unless stated; the cash-basis effect is noted where it differs.
- The fixed fictional parties: customer **Acme Pty Ltd** (party profile `DOMESTIC_CUSTOMER`), supplier
  **Officeworks-like Supplies Pty Ltd** (`DOMESTIC_SUPPLIER`), employees of the tenant **Demo Co Pty Ltd**.
- Every table ends with a **Total** row; the self-check script verifies Σdebit = Σcredit for every journal.

### Reference chart (AU services SMB template — illustrative codes)

| Code | Account | Binding |
|---|---|---|
| 1100 | Bank — Operating | `bank:OPERATING` (bank account record → GL account) |
| 1110 | Undeposited funds | `system:UNDEPOSITED_FUNDS` |
| 1120 | Stripe clearing | `setting:stripe.clearing_account` (see Q2) |
| 1200 | Accounts receivable | `system:AR_CONTROL` (control account) |
| 1510 | Computer equipment (asset) | chosen on bill line / product `HARDWARE.asset` |
| 2100 | Accounts payable | `system:AP_CONTROL` (control account) |
| 2200 | GST collected | `system:GST_COLLECTED` = `tax:GST.collected` |
| 2210 | GST paid | `system:GST_PAID` = `tax:GST.paid` |
| 2300 | Wages payable | `system:WAGES_PAYABLE` |
| 2310 | PAYG withholding payable | `system:PAYG_WITHHOLDING` |
| 2320 | Superannuation payable | `system:SUPER_PAYABLE` |
| 2400 | Customer prepayments (liability) | `system:CUSTOMER_PREPAYMENTS` |
| 2410 | Deferred revenue (liability) | `system:DEFERRED_REVENUE` |
| 4000 | Revenue — Professional services | `product:PROFESSIONAL_SERVICES.revenue` |
| 4100 | Revenue — Subscriptions | `product:SUBSCRIPTION.revenue` |
| 6100 | Office expenses | chosen on bill line |
| 6200 | Merchant fees | `setting:stripe.fee_account` (see Q2) |
| 6300 | Bad debts | `setting:ar.bad_debt_account` (see Q3) |
| 6400 | Wages and salaries | `setting:payroll.wages_expense` |
| 6410 | Superannuation expense | `setting:payroll.super_expense` |
| 8900 | Rounding | `system:ROUNDING` |

### BAS labels used

G1 total sales (GST-inclusive) · 1A GST on sales (and increasing adjustments) · G10 capital purchases ·
G11 non-capital purchases · 1B GST on purchases (and decreasing adjustments) · W1 total salary and wages ·
W2 amounts withheld. Businesses on Simpler BAS report only G1, 1A and 1B; G10/G11 are still captured on lines.

---

## Index

| Id | Event (design ref) | Phase | Use cases | Status |
|---|---|---|---|---|
| GP-001 | Sales invoice (§3.8) | MVP | UC-01, UC-02 | Approved |
| GP-002 | Customer receipt — bank transfer (§3.8) | MVP | UC-03 | Approved |
| GP-003 | Card receipt via Stripe — payment into clearing (§3.8) | MVP | UC-03 | Approved |
| GP-004 | Stripe payout — net settlement (§3.8) | MVP | UC-03, UC-08 | Superseded by GP-027 |
| GP-005 | Customer credit note — partial, on a paid invoice (§3.8) | MVP | UC-11 | Approved |
| GP-006 | Customer refund — bank / payment batch (§3.8, UC-11) | MVP | UC-11 | Approved |
| GP-007 | Bad debt write-off incl. GST decreasing adjustment (§3.8) | MVP | — | Superseded by GP-024 |
| GP-008 | Supplier bill (§3.8) | MVP | UC-05 | Approved |
| GP-009 | Supplier payment (§3.8) | MVP | UC-06 | Approved |
| GP-010 | Payroll journal from payroll provider (§3.8) | Phase 1 | UC-07 | Approved |
| GP-011 | Net pay batch (§3.8) | Phase 1 | UC-07 | Approved |
| GP-012 | Customer prepayment received (§3.8) | MVP | — | Superseded by GP-020 |
| GP-013 | Prepayment applied to the final invoice (§3.8, §4.3) | MVP | — | Superseded by GP-022 |
| GP-014 | Deposit invoice — §4.5 rule `deposit-on-closed-won` | MVP (format) / Phase 1 (rule) | UC-09 | Approved |
| GP-015 | Final invoice net of deposit (§4.3) | MVP | UC-09 | Approved |
| GP-016 | Annual subscription invoiced to deferred revenue (§3.8) | Phase 2 | — | Approved |
| GP-017 | Deferred revenue release (§3.8) | Phase 2 | — | Approved |
| GP-018 | Rounding — per-line vs per-document GST (§3.4) | MVP | UC-01 | Superseded by GP-023 |
| GP-019 | Reversal (void) of a posted sales invoice (§3.3, principle 2) | MVP | UC-10 | Approved |
| GP-020 | Prepayment, progressive/periodic or total unknown — GST at receipt (proposes to supersede GP-012) | MVP | — | Approved |
| GP-021 | Single supply: full tax invoice at first part-payment | MVP | — | Approved |
| GP-022 | Prepayment applied after GP-020 (proposes to supersede GP-013) | MVP | — | Approved |
| GP-023 | Rounding: total invoice rule default, per-line opt-in (proposes to supersede GP-018) | MVP | UC-01 | Approved |
| GP-024 | Bad-debt write-off via ECL allowance (proposes to supersede GP-007) | MVP | — | Approved |
| GP-025 | Period-end ECL allowance adjustment | MVP / Phase 1 | — | Approved |
| GP-026 | Bad-debt recovery | MVP | — | Approved |
| GP-027 | Stripe payout, fee GST pending tax invoice (proposes to supersede GP-004) | MVP | UC-03 | Approved |
| GP-028 | Monthly Stripe tax-invoice reconciliation | MVP | UC-03 | Approved |
| GP-029 | Credit note in a later BAS period, both presentations, reason code (varies GP-005, GP-019) | MVP | UC-11 | Approved |
| GP-030 | Monthly depreciation | MVP | — | Approved |
| GP-031 | Accrued expense with auto-reversal | MVP | UC-10 | Approved |
| GP-032 | Prepaid expense with monthly release | MVP | — | Approved |
| GP-033 | Super payment under Payday Super | Phase 1 | UC-07 | Approved |
| GP-034 | Super guarantee charge assessment | Phase 1 | UC-07 | Approved |
| GP-035 | Prior-period adjustment (AASB 108) | Phase 1 | — | Superseded by GP-036 |
| GP-036 | Prior-period error: late bill through AP (supersedes GP-035) | Phase 1 | — | Approved |
| GP-037 | Opening balances at conversion: trial balance plus open AR/AP items (§4.1 step 9) | MVP | — | Approved |
| GP-043 | Opening balances with foreign-currency open items (variant of GP-037; §4.1 step 9, §3.7) | MVP | — | Approved |

---

## GP-001 — Sales invoice, two lines, GST exclusive

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ar.invoice` · Use cases: UC-01, UC-02 · Design: §3.8 row 1, §3.4
- **Scenario:** INV-000123 to Acme Pty Ltd dated 2026-11-05, terms 14 days.
  Line 1 Professional services, $1,000.00 ex GST, tax code GST → GST 100.00.
  Line 2 Subscription, $250.00 ex GST, tax code GST → GST 25.00. Invoice total $1,375.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 1,375.00 | | — | Acme |
| 2 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 1,000.00 | GST (tax 100.00) | Acme |
| 3 | product:SUBSCRIPTION.revenue | 4100 | | 250.00 | GST (tax 25.00) | Acme |
| 4 | tax:GST.collected | 2200 | | 125.00 | GST | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** Σdebit 1,375.00 = Σcredit 1,000.00 + 250.00 + 125.00 = 1,375.00 ✓
- **Subledger:** AR open item INV-000123, original 1,375.00, open 1,375.00, due 2026-11-19.
- **Tax/BAS (accruals):** G1 +1,375.00; 1A +125.00 in the period of 2026-11-05. Cash basis: nothing until paid (see GP-002).
- **Salesforce:** LF_Invoice__c upserted (status Posted/Sent, total 1,375.00, amount due 1,375.00); Opportunity LF_Amount_Invoiced__c +1,375.00; Account LF_Balance_Due__c +1,375.00.

## GP-002 — Customer receipt by bank transfer (full)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ar.receipt` · Use cases: UC-03, UC-08 · Design: §3.8 row 2
- **Scenario:** 2026-11-15 Acme pays INV-000123 in full, $1,375.00, by EFT into the operating account; receipt allocated to INV-000123.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 1,375.00 | | — | — |
| 2 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,375.00 = 1,375.00 ✓
- **Variant:** if the receipt is recorded before banking (cheque/cash), line 1 is `system:UNDEPOSITED_FUNDS` (1110); the later deposit moves it to the bank account (Dr bank / Cr undeposited funds).
- **Subledger:** receipt open item −1,375.00; allocation receipt→INV-000123 1,375.00, fx_difference 0.00; both open amounts 0.00 → invoice status Paid.
- **Tax/BAS:** accruals none. Cash basis: G1 +1,375.00, 1A +125.00 in the period of 2026-11-15 (proportional to the amount received).
- **Salesforce:** LF_Invoice__c status Paid, amount due 0.00; LF_Payment__c created; Account LF_Balance_Due__c −1,375.00, LF_Last_Payment_Date__c 2026-11-15; Opportunity LF_Amount_Paid__c +1,375.00.

## GP-003 — Card payment via Stripe: payment received into Stripe clearing

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `payments.stripe.charge` · Use cases: UC-03 · Design: §3.8 row 3, §5.7
- **Scenario:** 2026-11-15 Acme pays INV-000123 ($1,375.00) through the invoice's Stripe payment link (webhook `payment_intent.succeeded` / `charge.succeeded`).
  The customer receipt is recognised at charge time, gross, into Stripe clearing; fees are recognised at payout (GP-004). See Q1 on timing.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:stripe.clearing_account | 1120 | 1,375.00 | | — | — |
| 2 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,375.00 = 1,375.00 ✓
- **Subledger:** receipt −1,375.00 allocated to INV-000123 → Paid. Idempotency key = Stripe event id.
- **Tax/BAS:** as GP-002 (cash basis recognises the sale on this date).
- **Salesforce:** as GP-002.

## GP-004 — Stripe payout: net settlement (bank net, fee, GST on fee)

- **Status: Superseded by GP-027** (DL-0256, 2026-11-01) · Phase: MVP · Source type: `payments.stripe.payout` · Use cases: UC-03, UC-08 · Design: §3.8 row 3
- **Scenario:** 2026-11-17 Stripe pays out the GP-003 charge. Stripe fee for the charge $23.68 in total
  (1.7% + $0.30 = 23.675 → 23.68), of which GST $2.15 and fee $21.53 — the split is taken from Stripe's fee
  breakdown, not recomputed (see Q2). Net payout $1,351.32 lands in the operating account.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 1,351.32 | | — | — |
| 2 | setting:stripe.fee_account | 6200 | 21.53 | | GST (tax 2.15) | Stripe |
| 3 | tax:GST.paid | 2210 | 2.15 | | GST | — |
| 4 | setting:stripe.clearing_account | 1120 | | 1,375.00 | — | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,351.32 + 21.53 + 2.15 = 1,375.00 = 1,375.00 ✓ · Stripe clearing nets to 0.00 for this payout.
- **Subledger:** none (no AR/AP control line). The bank statement line 1,351.32 matches this entry in reconciliation (UC-08).
- **Tax/BAS:** G11 +23.68; 1B +2.15 (requires Stripe's tax invoice — monthly — as evidence).

## GP-005 — Customer credit note, partial, on a paid invoice

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ar.credit_note` · Use cases: UC-11 · Design: §3.8 row 4
- **Scenario:** 2026-11-20 CN-000007 against paid INV-000123: credit $200.00 ex GST of the Professional services
  line (scope reduced). GST 20.00; credit note total $220.00. Because INV-000123 is fully paid, the credit is
  held as customer credit (to be refunded in GP-006).

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | product:PROFESSIONAL_SERVICES.revenue | 4000 | 200.00 | | GST (tax 20.00) | Acme |
| 2 | tax:GST.collected | 2200 | 20.00 | | GST | — |
| 3 | system:AR_CONTROL | 1200 | | 220.00 | — | Acme |
| | **Total** | | **220.00** | **220.00** | | |

- **Check:** 200.00 + 20.00 = 220.00 = 220.00 ✓
- **Subledger:** credit-note open item −220.00 (customer credit). Not allocatable to INV-000123 (already open 0.00); Acme's AR balance is −220.00 (credit).
- **Tax/BAS (accruals):** G1 −220.00; 1A −20.00 in the period of the credit note (adjustment note). See Q4.
- **Salesforce:** LF_Invoice__c for INV-000123 shows credited 220.00; Opportunity LF_Amount_Paid__c becomes net 1,155.00 after the refund (GP-006); Account LF_Balance_Due__c −220.00 until refunded.

## GP-006 — Customer refund paid from the bank (payment batch)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ar.refund` · Use cases: UC-11 · Design: §3.8 (refund follows "Supplier payment" mechanics), UC-11
- **Scenario:** 2026-11-24 the $220.00 credit on CN-000007 is refunded to Acme's verified bank account in the next payment batch (posts on bank confirmation).

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 220.00 | | — | Acme |
| 2 | bank:OPERATING | 1100 | | 220.00 | — | — |
| | **Total** | | **220.00** | **220.00** | | |

- **Check:** 220.00 = 220.00 ✓
- **Variant (Stripe refund):** line 2 is `setting:stripe.clearing_account` (1120); the refund is netted in the next payout.
- **Subledger:** refund open item +220.00 allocated to CN-000007 → both 0.00. Acme AR balance 0.00.
- **Tax/BAS:** none (GST already adjusted by GP-005).
- **Salesforce:** Opportunity LF_Amount_Paid__c = 1,375.00 − 220.00 = **1,155.00** (net paid); Account LF_Balance_Due__c 0.00.

## GP-007 — Bad debt write-off including GST decreasing adjustment

- **Status: Superseded by GP-024** (DL-0256, 2026-11-01) · Phase: MVP · Source type: `ar.write_off` · Use cases: — (AR) · Design: §3.8 row 5
- **Scenario:** a different invoice, INV-000140 to Acme for $1,375.00 (1,250.00 + GST 125.00, same lines as GP-001 but
  unpaid), is written off in full on 2027-12-01 after being overdue more than 12 months. Company GST basis: accruals.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:ar.bad_debt_account | 6300 | 1,250.00 | | GST-ADJ (tax 125.00) | Acme |
| 2 | tax:GST.collected | 2200 | 125.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,250.00 + 125.00 = 1,375.00 = 1,375.00 ✓
- **Subledger:** write-off document −1,375.00 allocated to INV-000140 → open 0.00, status Written off.
- **Tax/BAS (accruals):** decreasing adjustment **1B +125.00** in the period of write-off (ATO: decreasing adjustments at 1B, RQ-0090). A later recovery is an increasing adjustment at 1A. **Cash basis:** the GST was never reported, so no BAS adjustment; the ledger entry is the same (clears the 125.00 never-remitted liability). See Q3.
- **Partial write-off:** GST adjustment = written-off amount × 1/11, half-up to cents.

## GP-008 — Supplier bill (expense + capital asset)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ap.bill` · Use cases: UC-05 · Design: §3.8 row 6
- **Scenario:** BILL-000045 from Officeworks-like Supplies dated 2026-11-03, due 2026-11-30.
  Line 1 stationery and consumables $500.00 ex GST (tax code GST, non-capital) → GST 50.00.
  Line 2 laptop $2,000.00 ex GST (tax code GST-CAP, capital acquisition) → GST 200.00. Total $2,750.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | expense: Office expenses | 6100 | 500.00 | | GST (tax 50.00) | Supplier |
| 2 | asset: Computer equipment | 1510 | 2,000.00 | | GST-CAP (tax 200.00) | Supplier |
| 3 | tax:GST.paid | 2210 | 250.00 | | GST / GST-CAP | — |
| 4 | system:AP_CONTROL | 2100 | | 2,750.00 | — | Supplier |
| | **Total** | | **2,750.00** | **2,750.00** | | |

- **Check:** 500.00 + 2,000.00 + 250.00 = 2,750.00 = 2,750.00 ✓
- **Subledger:** AP open item BILL-000045, original 2,750.00, open 2,750.00, due 2026-11-30.
- **Tax/BAS (accruals):** G10 +2,200.00; G11 +550.00; 1B +250.00. Cash basis: on payment (GP-009).

## GP-009 — Supplier payment (payment batch, posted on bank confirmation)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ap.payment` · Use cases: UC-06 · Design: §3.8 row 7
- **Scenario:** payment batch PB-000012 released 2026-11-27, ABA file uploaded, bank confirms 2026-11-28; BILL-000045 paid $2,750.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AP_CONTROL | 2100 | 2,750.00 | | — | Supplier |
| 2 | bank:OPERATING | 1100 | | 2,750.00 | — | — |
| | **Total** | | **2,750.00** | **2,750.00** | | |

- **Check:** 2,750.00 = 2,750.00 ✓
- **Subledger:** payment −2,750.00 allocated to BILL-000045 → 0.00, status Paid. Nothing posts at release; only on confirmation.
- **Tax/BAS:** accruals none. Cash basis: G10 +2,200.00, G11 +550.00, 1B +250.00 in the payment period.
- **Batch detail:** one journal per batch with one AP line per supplier (party) and one bank credit for the batch total is equally valid; this golden fixes **one entry per batch, one AP_CONTROL line per bill** (see Q6).

## GP-010 — Payroll journal from payroll provider (Phase 1)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: Phase 1 · Source type: `payroll.pay_run` · Use cases: UC-07 · Design: §3.8 row 8
- **Scenario:** fortnightly pay run ending 2027-07-14, finalised in the payroll provider and imported: gross wages $10,000.00;
  PAYG withheld $2,000.00; superannuation guarantee 12% = $1,200.00; net pay $8,000.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:payroll.wages_expense | 6400 | 10,000.00 | | BAS-W1 | — |
| 2 | setting:payroll.super_expense | 6410 | 1,200.00 | | — | — |
| 3 | system:PAYG_WITHHOLDING | 2310 | | 2,000.00 | BAS-W2 | — |
| 4 | system:SUPER_PAYABLE | 2320 | | 1,200.00 | — | — |
| 5 | system:WAGES_PAYABLE | 2300 | | 8,000.00 | — | — |
| | **Total** | | **11,200.00** | **11,200.00** | | |

- **Check:** 10,000.00 + 1,200.00 = 11,200.00 = 2,000.00 + 1,200.00 + 8,000.00 = 11,200.00 ✓
- **Subledger:** per-employee lines are not posted to the GL (summary only); the pay-run id is the idempotency key. See Q5 on PAYROLL_CLEARING.
- **Tax/BAS:** W1 +10,000.00, W2 +2,000.00 for the period containing the pay date. No GST.

## GP-011 — Net pay batch (Phase 1)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: Phase 1 · Source type: `payroll.net_pay_batch` · Use cases: UC-07 · Design: §3.8 row 9
- **Scenario:** the GP-010 net pay ($8,000.00) is paid by ABA batch, released by a second user, confirmed 2027-07-15.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:WAGES_PAYABLE | 2300 | 8,000.00 | | — | — |
| 2 | bank:OPERATING | 1100 | | 8,000.00 | — | — |
| | **Total** | | **8,000.00** | **8,000.00** | | |

- **Check:** 8,000.00 = 8,000.00 ✓
- **Tax/BAS:** none.

## GP-012 — Customer prepayment received (no tax invoice yet)

- **Status: Superseded by GP-020** (DL-0256, 2026-11-01) · Phase: MVP · Source type: `ar.prepayment` · Use cases: — · Design: §3.8 row 10
- **Scenario:** 2026-11-10 Acme pays a $3,300.00 prepayment (30% of an $11,000.00 GST-inclusive project) by EFT before any invoice is issued.
  **Option A (as design §3.8 — drafted as the golden):** whole receipt to the liability.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 3,300.00 | | — | — |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | | 3,300.00 | — | Acme |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 3,300.00 = 3,300.00 ✓
- **Subledger:** unapplied prepayment −3,300.00 on Acme (customer credit, not an AR_CONTROL line).
- **Tax/BAS (Option A):** none at receipt. **Risk:** on the accruals basis GST is attributable to the earlier of payment received and invoice issued (RQ-0090), so a part-payment for a taxable supply probably needs GST now — **Option B** (alternative, not golden until chosen): Dr bank 3,300.00 / Cr CUSTOMER_PREPAYMENTS 3,000.00 / Cr GST collected 300.00; 1A +300.00, G1 +3,300.00. See Q7. The deposit-invoice path (GP-014) avoids the question by issuing a tax invoice.

## GP-013 — Prepayment applied to the final invoice

- **Status: Superseded by GP-022** (DL-0256, 2026-11-01) · Phase: MVP · Source type: `ar.invoice` + `ar.prepayment_application` · Use cases: — · Design: §3.8 row 10, §4.3 "Deposit / prepayment … applied to the final invoice"
- **Scenario:** 2026-12-15 final invoice INV-000150 for the project: Professional services $10,000.00 ex GST, GST 1,000.00, total $11,000.00. The GP-012 prepayment (Option A) of $3,300.00 is applied. Two journals.

**Journal 13a — final invoice**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 11,000.00 | | — | Acme |
| 2 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | GST (tax 1,000.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 1,000.00 | GST | — |
| | **Total** | | **11,000.00** | **11,000.00** | | |

**Journal 13b — application of prepayment**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS | 2400 | 3,300.00 | | — | Acme |
| 2 | system:AR_CONTROL | 1200 | | 3,300.00 | — | Acme |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 13a 11,000.00 = 10,000.00 + 1,000.00 ✓ · 13b 3,300.00 = 3,300.00 ✓
- **Subledger:** INV-000150 original 11,000.00; allocation prepayment→INV-000150 3,300.00 → open 7,700.00; prepayment unapplied 0.00.
- **Tax/BAS (accruals, Option A):** G1 +11,000.00, 1A +1,000.00 at invoice date. (Under Option B the final invoice would credit GST 700.00 only, 300.00 having been reported at GP-012.)
- **Salesforce:** LF_Invoice__c amount due 7,700.00; Opportunity LF_Amount_Paid__c 3,300.00.

## GP-014 — Deposit invoice from rule `deposit-on-closed-won` (design §4.5)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP (deposit billing format §4.3); Phase 1 when produced by Rules Studio (UC-09) · Source type: `rule:deposit-on-closed-won@3` · Use cases: UC-09 · Design: §4.5
- **Scenario:** Opportunity "Acme website rebuild" Closed Won 2026-11-02, Amount $10,000.00 (ex GST), Deposit_Percent__c 30.
  `base = 10,000.00 × 30 / 100 = 3,000.00`; `tax(base, GST) = 300.00`; `gross = 3,300.00`. Approval not required (≤ 10,000).
  Entry tagged `rule_id=deposit-on-closed-won, rule_version=3`, dimension `sales_team` from Opportunity.Owner.Team__c.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 3,300.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | | 3,000.00 | GST (tax 300.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 300.00 | GST | — |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 3,300.00 = 3,000.00 + 300.00 ✓
- **Subledger:** AR open item DEP-000004 3,300.00 (a tax invoice). Receipt then follows GP-002 (Dr bank 3,300.00 / Cr AR 3,300.00).
- **Tax/BAS (accruals):** G1 +3,300.00; 1A +300.00 at 2026-11-02.
- **Control-account note:** the rule writes AR_CONTROL only because it carries `party:` — the engine creates the subledger entry; a rule line on a control account without a party is refused (SS-PLAT-07).

## GP-015 — Final invoice net of deposit

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ar.invoice` · Use cases: UC-09 · Design: §4.3
- **Scenario:** 2026-12-15 final invoice INV-000151 for the GP-014 project (deposit DEP-000004 already paid): Professional services $10,000.00 ex GST, less deposit applied $3,000.00 ex GST. GST on the net = 700.00. Amount due $7,700.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 7,700.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 3,000.00 | | GST (tax −300.00) | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | GST (tax 1,000.00) | Acme |
| 4 | tax:GST.collected | 2200 | | 700.00 | GST | — |
| | **Total** | | **10,700.00** | **10,700.00** | | |

- **Check:** 7,700.00 + 3,000.00 = 10,700.00 = 10,000.00 + 700.00 ✓ · Customer prepayments for the project nets to 0.00 (3,000.00 Cr in GP-014, 3,000.00 Dr here).
- **Subledger:** INV-000151 open 7,700.00.
- **Tax/BAS:** G1 +7,700.00; 1A +700.00 — total GST on the project 300.00 + 700.00 = 1,000.00 ✓.

## GP-016 — Annual subscription invoiced in advance to deferred revenue (Phase 2)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: Phase 2 · Source type: `ar.invoice` (product profile SUBSCRIPTION with deferral schedule) · Design: §3.8 row 11, §8.1 Revenue Recognition
- **Scenario:** 2027-01-01 INV-000200 annual subscription 12 months $12,000.00 ex GST, GST 1,200.00, total 13,200.00, recognised monthly.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 13,200.00 | | — | Acme |
| 2 | system:DEFERRED_REVENUE | 2410 | | 12,000.00 | GST (tax 1,200.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 1,200.00 | GST | — |
| | **Total** | | **13,200.00** | **13,200.00** | | |

- **Check:** 13,200.00 = 12,000.00 + 1,200.00 ✓
- **Tax/BAS (accruals):** G1 +13,200.00; 1A +1,200.00 at invoice date (GST follows the invoice, not the revenue schedule).

## GP-017 — Deferred revenue release (Phase 2)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: Phase 2 · Source type: `revrec.release` · Design: §3.8 row 11
- **Scenario:** 2027-01-31 month-end release of 1/12 of GP-016 ($1,000.00). Remaining deferred 11,000.00.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:DEFERRED_REVENUE | 2410 | 1,000.00 | | — | Acme |
| 2 | product:SUBSCRIPTION.revenue | 4100 | | 1,000.00 | — | Acme |
| | **Total** | | **1,000.00** | **1,000.00** | | |

- **Check:** 1,000.00 = 1,000.00 ✓ · 12 releases sum to 12,000.00; any rounding residue goes to the last release, not ROUNDING.
- **Tax/BAS:** none.

## GP-018 — Rounding: per-line (default) vs per-document GST on a tax-inclusive invoice

- **Status: Superseded by GP-023** (DL-0256, 2026-11-01) · Phase: MVP · Source type: `ar.invoice` · Use cases: UC-01 · Design: §3.4 ("difference to the document total posts to ROUNDING")
- **Scenario:** INV-000160, three Subscription add-on lines each **$3.35 GST-inclusive** (document total $10.05).
  Line net = 3.35 / 1.1 = 3.04545… → 3.05 (half-up).

**18a — company setting `tax_rounding = per_line` (AU default):** line GST = 3.35 / 11 = 0.30454… → 0.30; each line nets 3.05 + 0.30 = 3.35. No rounding line.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 10.05 | | — | Acme |
| 2 | product:SUBSCRIPTION.revenue | 4100 | | 9.15 | GST-INC (tax 0.90) | Acme |
| 3 | tax:GST.collected | 2200 | | 0.90 | GST-INC | — |
| | **Total** | | **10.05** | **10.05** | | |

**18b — company setting `tax_rounding = per_document`:** document GST = 10.05 / 11 = 0.91363… → 0.91; line nets stay 3.05 × 3 = 9.15; 9.15 + 0.91 = 10.06 vs document total 10.05 → difference 0.01 debited to ROUNDING.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 10.05 | | — | Acme |
| 2 | system:ROUNDING | 8900 | 0.01 | | — | — |
| 3 | product:SUBSCRIPTION.revenue | 4100 | | 9.15 | GST-INC (tax 0.91 doc-level) | Acme |
| 4 | tax:GST.collected | 2200 | | 0.91 | GST-INC | — |
| | **Total** | | **10.06** | **10.06** | | |

- **Check:** 18a 10.05 = 9.15 + 0.90 ✓ · 18b 10.05 + 0.01 = 10.06 = 9.15 + 0.91 ✓
- **Tax/BAS:** 18a G1 +10.05, 1A +0.90 · 18b G1 +10.05, 1A +0.91 (GST equals the GST shown on the tax invoice in both cases).
- See Q8 (should the per-document difference adjust the last revenue line instead of ROUNDING?).

## GP-019 — Reversal (void) of a posted sales invoice

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** · Phase: MVP · Source type: `ledger.reversal` (reversal_of_id = GP-001 entry) · Use cases: UC-10 · Design: §3.3, principle 2
- **Scenario:** INV-000123 (GP-001) was posted in error and is voided on 2026-11-06 before any receipt. The reversal is a new entry with every line of GP-001 swapped debit↔credit, same accounts, tax codes, parties and dimension sets; the original stays posted with status `reversed`.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| 2 | product:PROFESSIONAL_SERVICES.revenue | 4000 | 1,000.00 | | GST (tax −100.00) | Acme |
| 3 | product:SUBSCRIPTION.revenue | 4100 | 250.00 | | GST (tax −25.00) | Acme |
| 4 | tax:GST.collected | 2200 | 125.00 | | GST | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,000.00 + 250.00 + 125.00 = 1,375.00 = 1,375.00 ✓ · GP-001 + GP-019 restore every account_balance to its prior value (invariant suite).
- **Subledger:** reversal item −1,375.00 allocated to INV-000123 → open 0.00, status Void.
- **Tax/BAS:** if voided in the same period, G1 and 1A net to 0; if in a later period, G1 −1,375.00 and 1A −125.00 in the reversal period.
- **Period rule:** the reversal is dated in the first period open for `ar` (never back-dated into a locked period).

---

## Proposed entries from the AASB/GST review (T-0115, RQ-0095/RQ-0096)

The owner approved the change list on 2026-11-01 and delegated approval of the worked entries to the
building agent (DL-0256). The entries below implement it and are Approved; superseded entries above carry a
forward link. Amounts are worked examples
for the accountant to check; sources are in [AASB decisions confirmed by law](../research/reports/AASB%20decisions%20confirmed%20by%20law.md).
Items marked **(unverified)** could not be checked against primary text.

## GP-020 — Customer prepayment, progressive/periodic supply or total unknown (GST at receipt)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.prepayment` · **Proposes to supersede GP-012** · Q7
- **Scenario:** as GP-012 — 2026-11-10 Acme pays $3,300.00 before any invoice, for staged work invoiced by milestone
  (progressive supply, GST Act Div 156) or where the total is not yet known. GST is attributable on receipt (s 29-5).

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 3,300.00 | | — | — |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | | 3,000.00 | GST (tax 300.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 300.00 | GST | — |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 3,300.00 = 3,000.00 + 300.00 ✓
- **Tax/BAS (accruals):** G1 +3,300.00; 1A +300.00 at 2026-11-10. Cash basis: same period (payment received).
- **Untaxed variant (GP-012 shape) only for:** GST-free or input-taxed supplies, receipts flagged as a genuine Div 99 security deposit (GST when forfeited or applied), and unidentified receipts.
- **Fields:** receipt carries `supply_type` (progressive_periodic | single | unknown_total | gst_free | security_deposit); the engine records GST attributed to date per supply so the final invoice never repeats it.

## GP-021 — First part-payment on a single (non-progressive) supply: full tax invoice at receipt

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.invoice` (advance) + `ar.receipt` · Q7
- **Scenario:** 2026-11-10 Acme pays $3,300.00 towards a single $11,000.00 (GST-inclusive) project with a known
  price. The first payment attributes GST on the whole supply, so LedgerForce issues the full tax invoice INV-000170
  at receipt. Work is not yet performed, so the invoice credits a contract liability, not revenue (AASB 15; the
  contract must be non-cancellable — otherwise use a payment request and GP-020's untaxed path is not available, see Q13).

**21a — advance tax invoice**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 11,000.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | | 10,000.00 | GST (tax 1,000.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 1,000.00 | GST | — |
| | **Total** | | **11,000.00** | **11,000.00** | | |

**21b — receipt applied**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 3,300.00 | | — | — |
| 2 | system:AR_CONTROL | 1200 | | 3,300.00 | — | Acme |
| | **Total** | | **3,300.00** | **3,300.00** | | |

**21c — on completion (2026-12-15), revenue recognised**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS | 2400 | 10,000.00 | | — | Acme |
| 2 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| | **Total** | | **10,000.00** | **10,000.00** | | |

- **Check:** 21a 11,000.00 = 10,000.00 + 1,000.00 ✓ · 21b 3,300.00 = 3,300.00 ✓ · 21c 10,000.00 = 10,000.00 ✓ · INV-000170 open 7,700.00.
- **Tax/BAS (accruals):** G1 +11,000.00, 1A +1,000.00 at 2026-11-10. No GST at completion.
- Note: the review's sketch used the GP-001 (revenue) shape; this draft uses the GP-014 (liability) shape because revenue is not earned at receipt.

## GP-022 — Prepayment applied to the final invoice (after GP-020)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.invoice` + `ar.prepayment_application` · **Proposes to supersede GP-013** · Q7
- **Scenario:** 2026-12-15 final invoice INV-000150, $10,000.00 ex GST, GST 1,000.00, total $11,000.00; the GP-020
  prepayment (3,000.00 + GST 300.00 already reported) is applied.

**22a — final invoice**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 11,000.00 | | — | Acme |
| 2 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | GST (tax 1,000.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 1,000.00 | GST | — |
| | **Total** | | **11,000.00** | **11,000.00** | | |

**22b — application of prepayment (removes GST already attributed)**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS | 2400 | 3,000.00 | | GST (tax −300.00) | Acme |
| 2 | tax:GST.collected | 2200 | 300.00 | | GST | — |
| 3 | system:AR_CONTROL | 1200 | | 3,300.00 | — | Acme |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 22a 11,000.00 = 10,000.00 + 1,000.00 ✓ · 22b 3,000.00 + 300.00 = 3,300.00 ✓ · GST on the project 300.00 + 1,000.00 − 300.00 = 1,000.00 ✓
- **Subledger:** INV-000150 open 7,700.00; prepayment unapplied 0.00.
- **Tax/BAS (accruals):** final period G1 +7,700.00, 1A +700.00 (net of the 300.00 reported at GP-020).

## GP-023 — GST rounding: total invoice rule (AU default) and per-line 2 dp (opt-in)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.invoice` · **Proposes to supersede GP-018** · Q8 · Design §3.4 (accounting ADR)
- **Scenario:** as GP-018 — INV-000160, three lines each $3.35 GST-inclusive, document total $10.05.

**23a — default `tax_rounding = total_invoice`:** GST = 10.05 / 11 = 0.91363… → 0.91; net 9.14. Line nets round to
3.05 each (9.15); the −0.01 residual goes to the largest line (ties: the last line), giving 3.05 / 3.05 / 3.04. The
printed invoice shows these same line nets. No ROUNDING line.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 10.05 | | — | Acme |
| 2 | product:SUBSCRIPTION.revenue | 4100 | | 9.14 | GST-INC (tax 0.91 doc-level) | Acme |
| 3 | tax:GST.collected | 2200 | | 0.91 | GST-INC | — |
| | **Total** | | **10.05** | **10.05** | | |

**23b — opt-in `tax_rounding = per_line_2dp` (taxable supply rule, matches Xero/QuickBooks):** line GST 0.30 each.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 10.05 | | — | Acme |
| 2 | product:SUBSCRIPTION.revenue | 4100 | | 9.15 | GST-INC (tax 0.90) | Acme |
| 3 | tax:GST.collected | 2200 | | 0.90 | GST-INC | — |
| | **Total** | | **10.05** | **10.05** | | |

- **Check:** 23a 10.05 = 9.14 + 0.91 ✓ · 23b 10.05 = 9.15 + 0.90 ✓
- **Tax/BAS:** 23a G1 +10.05, 1A +0.91 · 23b G1 +10.05, 1A +0.90. Expect 1-cent differences against invoices issued by per-line systems.

## GP-024 — Bad-debt write-off through the expected-credit-loss allowance

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.write_off` · **Proposes to supersede GP-007** · Q3, Q12 · AASB 9
- **Scenario:** as GP-007 — INV-000140 ($1,375.00 = 1,250.00 + GST 125.00) written off 2027-12-01; the allowance
  (AR_ECL_ALLOWANCE, contra-AR, measured ex GST) already holds 1,250.00 for it from period-end GP-025 journals.
  The write-off is a journal with a written write-off record, not a credit note.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_ECL_ALLOWANCE | 1210 | 1,250.00 | | — | Acme |
| 2 | tax:GST.collected | 2200 | 125.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,250.00 + 125.00 = 1,375.00 ✓
- **Variant — allowance short:** if the allowance holds only 1,000.00: Dr AR_ECL_ALLOWANCE 1,000.00 / Dr 6300 Impairment of receivables 250.00 / Dr GST collected 125.00 / Cr AR 1,375.00 ✓.
- **Tax/BAS:** accruals 1B +125.00 (decreasing adjustment, on write-off or when 12 months overdue); cash basis no BAS effect (GST never reported). No adjustment note; the write-off record is required.
- **Direct write-off (GP-007 shape)** remains available only as a tenant's documented materiality election.
- **New roles/accounts:** `system:AR_ECL_ALLOWANCE` (1210, contra-asset); 6300 renamed "Impairment of receivables".

## GP-025 — Period-end expected-credit-loss allowance adjustment

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP (manual amount) / Phase 1 (provision matrix) · Source type: `ar.ecl_adjustment` · Q12 · AASB 9 simplified approach
- **Scenario:** 2027-11-30 the ageing × loss-rate calculation requires an allowance of 1,800.00 (ex GST); the balance is 1,250.00. Approved by Finance Admin.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:ar.bad_debt_account (Impairment of receivables) | 6300 | 550.00 | | — | — |
| 2 | system:AR_ECL_ALLOWANCE | 1210 | | 550.00 | — | — |
| | **Total** | | **550.00** | **550.00** | | |

- **Check:** 550.00 = 550.00 ✓ · A decrease posts the reverse. No GST, no subledger effect.

## GP-026 — Bad-debt recovery after write-off

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.recovery` · Q3
- **Scenario:** 2028-03-01 Acme pays the $1,375.00 written off in GP-024.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 1,375.00 | | — | — |
| 2 | setting:ar.bad_debt_account (Impairment of receivables) | 6300 | | 1,250.00 | GST-ADJ (tax 125.00) | Acme |
| 3 | tax:GST.collected | 2200 | | 125.00 | GST-ADJ | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

- **Check:** 1,375.00 = 1,250.00 + 125.00 ✓
- **Tax/BAS:** accruals — increasing adjustment 1A +125.00. Cash basis — GST attributable on receipt: 1A +125.00, G1 +1,375.00 **(unverified)**.

## GP-027 — Stripe payout with fee GST pending the monthly tax invoice

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `payments.stripe.payout` · **Proposes to supersede GP-004** · Q2
- **Journal:** identical to GP-004 (Dr bank 1,351.32 / Dr fee 21.53 / Dr GST paid 2.15 / Cr Stripe clearing 1,375.00).
- **Difference:** the 2.15 GST line carries evidence status `pending_tax_invoice`; the BAS includes it at 1B (and G11)
  only once Stripe's monthly tax invoice for that **UTC** month is attached. Confirm the 23.68 fee and its GST split
  against a real AU payout before approval (Stripe states GST is charged on top of its fees).

## GP-028 — Monthly Stripe tax-invoice reconciliation

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `payments.stripe.tax_invoice` · Q2
- **Scenario:** the November (UTC) tax invoice shows fee GST 2.16 against 2.15 posted from payouts (fee total unchanged). The invoice wins.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | tax:GST.paid | 2210 | 0.01 | | GST | — |
| 2 | setting:stripe.fee_account | 6200 | | 0.01 | GST | Stripe |
| | **Total** | | **0.01** | **0.01** | | |

- **Check:** 0.01 = 0.01 ✓ · Marks every payout GST line in the month `tax_invoice_held`; 1B for the month = 2.16.

## GP-029 — Credit note in a later BAS period (both BAS presentations), with reason code

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ar.credit_note` · Varies GP-005 and GP-019 · Q4
- **Scenario:** as GP-005 but INV-000123 was reported in the Oct–Dec 2026 BAS and CN-000007 ($200.00 + GST 20.00) is
  issued 2027-01-20 with `reason_code = scope_reduction`. Journal identical to GP-005 (Dr revenue 200.00 / Dr GST collected 20.00 / Cr AR 220.00).
- **Tax/BAS — default `credit_note_bas = net`:** G1 −220.00, 1A −20.00 in the Jan–Mar 2027 BAS (as Xero/QuickBooks).
- **Tax/BAS — setting `credit_note_bas = ato_adjustment`:** 1B +20.00 (worksheet G18) in Jan–Mar 2027; G1 unchanged.
- **Same BAS period** as the invoice: G1/1A net under both settings.
- **Reason codes:** price_concession, return, scope_reduction, billing_error, goodwill → reduce revenue. `credit_loss` is not allowed on a credit note; it routes to GP-024. A GP-019 void in a later period follows the same BAS setting.
- **Document:** the credit note is titled an adjustment note and references INV-000123.

## GP-030 — Monthly depreciation (recurring journal)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ledger.recurring.depreciation` · Q14 · AASB 116
- **Scenario:** the GP-008 laptop ($2,000.00, capitalised because it exceeds the company's capitalisation threshold setting,
  which is a business policy, not the tax write-off limit), straight-line over 36 months from 2026-11-03.
  Monthly charge 2,000.00 / 36 = 55.555… → 55.56; the final month takes 55.40 so the total is exactly 2,000.00 (35 × 55.56 = 1,944.60).

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:DEPRECIATION_EXPENSE | 6500 | 55.56 | | — | — |
| 2 | system:ACCUM_DEPRECIATION | 1519 | | 55.56 | — | — |
| | **Total** | | **55.56** | **55.56** | | |

- **Check:** 55.56 = 55.56 ✓ · No GST. Tax depreciation (instant asset write-off, small business pool) stays off the ledger.

## GP-031 — Accrued expense with automatic reversal

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ledger.accrual` · Q14
- **Scenario:** 2026-11-30 November electricity estimated at $400.00 ex GST, bill not yet received. Accrued ex GST (no input tax credit without a tax invoice); auto-reverses 2026-12-01; the bill later posts as GP-008 shape.

**31a — accrual (2026-11-30)**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | expense: Electricity | 6150 | 400.00 | | — | — |
| 2 | system:ACCRUED_EXPENSES | 2150 | | 400.00 | — | — |
| | **Total** | | **400.00** | **400.00** | | |

**31b — automatic reversal (2026-12-01)**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:ACCRUED_EXPENSES | 2150 | 400.00 | | — | — |
| 2 | expense: Electricity | 6150 | | 400.00 | — | — |
| | **Total** | | **400.00** | **400.00** | | |

- **Check:** 31a 400.00 = 400.00 ✓ · 31b 400.00 = 400.00 ✓ · Recurring journals may also auto-reverse; editing an accrual reposts it and regenerates its reversal.

## GP-032 — Prepaid expense with monthly release

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: MVP · Source type: `ap.bill` + `ledger.prepayment_release` · Q14
- **Scenario:** 2026-11-01 annual insurance bill $1,320.00 ($1,200.00 + GST 120.00) covering 12 months; released monthly.

**32a — bill to prepayments**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:PREPAYMENTS | 1400 | 1,200.00 | | GST (tax 120.00) | Supplier |
| 2 | tax:GST.paid | 2210 | 120.00 | | GST | — |
| 3 | system:AP_CONTROL | 2100 | | 1,320.00 | — | Supplier |
| | **Total** | | **1,320.00** | **1,320.00** | | |

**32b — monthly release (2026-11-30)**

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | expense: Insurance | 6160 | 100.00 | | — | — |
| 2 | system:PREPAYMENTS | 1400 | | 100.00 | — | — |
| | **Total** | | **100.00** | **100.00** | | |

- **Check:** 32a 1,200.00 + 120.00 = 1,320.00 ✓ · 32b 100.00 = 100.00 ✓ · Tax/BAS: G11 +1,320.00, 1B +120.00 at the bill (accruals).

## GP-033 — Super payment under Payday Super

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: Phase 1 · Source type: `payroll.super_payment` · Q15
- **Scenario:** the GP-010 pay run's super $1,200.00 (amount from the payroll provider, on qualifying earnings), payday
  2027-07-15; due to be **received by the fund** by 2027-07-26 (7 business days; 20 business days for a new
  employee's first payday or a new fund choice). Paid by clearing-house batch 2027-07-20.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:SUPER_PAYABLE | 2320 | 1,200.00 | | — | — |
| 2 | bank:OPERATING | 1100 | | 1,200.00 | — | — |
| | **Total** | | **1,200.00** | **1,200.00** | | |

- **Check:** 1,200.00 = 1,200.00 ✓ · Variant: Cr `system:PAYROLL_CLEARING` when the provider pays super (Q5).
- **Controls:** SUPER_PAYABLE lines carry the per-pay-run due date; alert ahead of it allowing clearing-house transit time. Business-day counting and public holidays **(unverified)**.

## GP-034 — Superannuation guarantee charge (late super) assessment

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096)** — implements the owner-approved change list (DL-0255) · Phase: Phase 1 · Source type: `payroll.sgc_assessment` · Q15
- **Scenario (illustrative amounts — component rates unverified):** the GP-033 super was not received on time; the
  employer lodges/receives an SGC assessment of $1,950.00 = shortfall 1,200.00 + notional earnings 30.00 + administrative uplift 720.00.
  The unpaid SG liability moves into the charge.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:SUPER_PAYABLE | 2320 | 1,200.00 | | — | — |
| 2 | setting:payroll.sgc_expense | 6420 | 750.00 | | — | — |
| 3 | system:SGC_PAYABLE | 2330 | | 1,950.00 | — | ATO |
| | **Total** | | **1,950.00** | **1,950.00** | | |

- **Check:** 1,200.00 + 750.00 = 1,950.00 ✓ · Later general interest charge on an unpaid assessment posts to a separate non-deductible account. Confirm component rates and deductibility before approval.

## GP-035 — Prior-period adjustment (AASB 108)

- **Status: Superseded by GP-036** (DL-0258, 2026-11-01) · Phase: Phase 1 (with an accounting ADR) · Source type: `ledger.prior_period_adjustment` · Q11
- **Scenario:** 2027-09-10, after FY2027 (to 30 June 2027) is hard-locked and reported, an unrecorded June 2027 office
  bill of $550.00 ($500.00 + GST 50.00) is found; material. Posted in the current open period, tagged
  `corrects_period = FY2027`, `original_account = 6100`, with reason and approver.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:PRIOR_PERIOD_ADJUSTMENTS | 3150 | 500.00 | | GST (tax 50.00) | Supplier |
| 2 | tax:GST.paid | 2210 | 50.00 | | GST | — |
| 3 | system:AP_CONTROL | 2100 | | 550.00 | — | Supplier |
| | **Total** | | **550.00** | **550.00** | | |

- **Check:** 500.00 + 50.00 = 550.00 ✓ · Current-year profit unchanged; the restated report mode shows 500.00 as FY2027 office expense; "as originally reported" stays available.
- **Tax/BAS:** input tax credit claimed in the current BAS (within the 4-year limit **(unverified)**). Immaterial errors are ordinary current-period corrections.

## GP-036 — Prior-period error: late-found supplier bill posted through AP (AASB 108)

- **Status: Approved (claude under the product owner's delegation, DL-0256, 2026-11-01; basis RQ-0095/RQ-0096; supersedes GP-035, DL-0258)** · Phase: Phase 1 (with an accounting ADR) · Source type: `ap.bill` (tagged `prior_period_adjustment`, `corrects_period`, `original_account`) · **Supersedes GP-035** · Q11
- **Why superseded:** GP-035 credited the AP control account from a general-ledger source type, which the engine
  refuses — control accounts accept postings only from their subledger (design §3.2, AGENTS.md §4). A late-found bill
  is a real supplier debt, so it is posted as an AP bill (creating the AP open item) and tagged as a prior-period
  adjustment; the P&L side still goes to equity.
- **Scenario:** as GP-035 — 2027-09-10, after FY2027 is hard-locked and reported, an unrecorded June 2027 office bill
  of $550.00 ($500.00 + GST 50.00) is found; material. Posted in the current open period, tagged
  `corrects_period = FY2027`, `original_account = 6100` (office expenses), with reason and approver.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:PRIOR_PERIOD_ADJUSTMENTS | 3150 | 500.00 | | GST (tax 50.00) | Supplier |
| 2 | tax:GST.paid | 2210 | 50.00 | | GST | — |
| 3 | system:AP_CONTROL | 2100 | | 550.00 | — | Supplier |
| | **Total** | | **550.00** | **550.00** | | |

- **Check:** 500.00 + 50.00 = 550.00 ✓ · Subledger: AP open item 550.00 for the supplier.
- **Tax/BAS:** input tax credit in the current BAS (G11 +550.00, 1B +50.00). Restated report mode shows 500.00 as FY2027 office expense; current-year profit unchanged.
- `ledger.prior_period_adjustment` (journal class) remains the source type for corrections with no control-account line.

## GP-037 — Opening balances at conversion: trial balance plus open AR/AP items

- **Status: Approved (claude under the product owner's standing delegation, DL-0263, 2026-11-02; basis RQ-0109; decision DL-0314)** · Phase: MVP · Source type: `ledger.opening_balance` · Use cases: — · Design: §4.1 step 9, §3.2 (control accounts), §3.3
- **Scenario:** Demo Co goes live in LedgerForce on **2026-11-01** (the conversion date). Its old system's trial
  balance at the close of **2026-10-31** (the balance date, the entry date) is keyed or imported, with the open items
  behind its AR and AP balances: Acme owes INV-0991 (2026-09-15, due 2026-10-15, $1,375.00 incl. GST 125.00) and
  INV-1004 (2026-10-15, due 2026-11-14, $550.00 incl. GST 50.00); the business owes Supplier bill B-77 (2026-10-08,
  due 2026-11-07, $660.00 incl. GST 60.00). Year-to-date profit and loss (July–October) comes across on its own
  accounts because the balance date is inside the current financial year.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 12,400.00 | | — | — |
| 2 | system:AR_CONTROL (INV-0991, due 2026-10-15) | 1200 | 1,375.00 | | — | Acme |
| 3 | system:AR_CONTROL (INV-1004, due 2026-11-14) | 1200 | 550.00 | | — | Acme |
| 4 | asset: Computer equipment | 1510 | 3,000.00 | | — | — |
| 5 | tax:GST.paid | 2210 | 120.00 | | — | — |
| 6 | expense: Office expenses | 6100 | 2,515.00 | | — | — |
| 7 | system:AP_CONTROL (B-77, due 2026-11-07) | 2100 | | 660.00 | — | Supplier |
| 8 | tax:GST.collected | 2200 | | 300.00 | — | — |
| 9 | system:RETAINED_EARNINGS | 3200 | | 10,000.00 | — | — |
| 10 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 9,000.00 | — | — |
| | **Total** | | **19,960.00** | **19,960.00** | | |

- **Check:** 12,400.00 + 1,375.00 + 550.00 + 3,000.00 + 120.00 + 2,515.00 = 19,960.00 = 660.00 + 300.00 + 10,000.00 + 9,000.00 ✓
- **Rules:** one AR_CONTROL / AP_CONTROL line **per open document** (party + due date), never one line per control
  account; the trial balance's AR (1,925.00) and AP (660.00) amounts must equal the sum of their items, otherwise the
  whole import is refused with the difference. An unbalanced trial balance is refused — there is **no plug** to a
  historical-adjustment or opening-balance-equity account (RQ-0109 finding 3). A customer credit balance (unapplied
  payment, open credit note) is a credit AR line; a supplier debit balance a debit AP line. Current year earnings is
  never posted (closing computes it); other control accounts (payroll clearing) must be zero at conversion.
- **Date and period:** the entry date is the conversion date − 1 day; its fiscal period must exist and be **open**.
  One live opening entry per company, and no other posted entry on or before the balance date. Correction: reverse
  the whole entry (refused once an item is allocated — Q11 rule) and post a new one.
- **Subledger:** three open items — Acme +1,375.00 (due 2026-10-15, 1–30 days overdue at 2026-11-01), Acme +550.00
  (due 2026-11-14, current), Supplier −660.00 (due 2026-11-07). Each keeps its original number, date and GST content
  as data; later receipts and payments allocate to them like any open item.
- **Tax/BAS:** none on either basis — the lines carry no tax codes; the GST account balances (300.00 collected,
  120.00 paid) are the old system's, to be settled by the old BAS. **Cash basis:** the GST inside the open items
  (125.00 + 50.00 on sales, 60.00 on the bill) becomes attributable when they are paid after conversion (GST Act
  s 29-5); reporting it from the recorded GST content is follow-up work (T-0125), not part of this journal.

### Proposed reference-chart additions

| Code | Account | Binding |
|---|---|---|
| 1210 | Allowance for expected credit losses (contra-AR) | `system:AR_ECL_ALLOWANCE` |
| 1400 | Prepayments | `system:PREPAYMENTS` |
| 1519 | Accumulated depreciation — computer equipment | `system:ACCUM_DEPRECIATION` |
| 2150 | Accrued expenses | `system:ACCRUED_EXPENSES` |
| 2330 | Super guarantee charge payable | `system:SGC_PAYABLE` |
| 3150 | Prior-period adjustments (equity) | `system:PRIOR_PERIOD_ADJUSTMENTS` |
| 6150 / 6160 | Electricity / Insurance | chosen on line |
| 6300 | Impairment of receivables (renamed from Bad debts) | `setting:ar.bad_debt_account` |
| 6420 | Super guarantee charge expense | `setting:payroll.sgc_expense` |
| 6500 | Depreciation | `system:DEPRECIATION_EXPENSE` |

Flag-only changes (no new journal): GP-014 and GP-016 gain `contract_non_cancellable` / `deposit_non_refundable` and a
due date (report-layer netting when cancellable, after MVP); GP-008 records the capitalisation-threshold test; GP-010
notes that SG comes from the provider. Leave-provision and lease entries follow once their Phase 1–2 scope is decided.

---

## Open questions for accountant

These are deliberately **not** decided by agents. Each blocks approval of the listed entries; answer inline or
in a PR comment and the scribe will update the drafts (as new Draft entries if any were already Approved).

| # | Question | Affects | Draft assumption |
|---|---|---|---|
| Q1 | Stripe timing: recognise the customer receipt at charge (GP-003) and the fee at payout (GP-004), or the fee at charge too (Stripe knows it at charge time)? Fee at payout means clearing carries the gross until payout. | GP-003, GP-004 | Receipt at charge, fee at payout. |
| Q2 | Stripe fee GST: Stripe says GST applies to its AU fees and issues a **monthly tax invoice**. Is it acceptable to claim 1B per payout from the per-transaction fee breakdown, or only from the monthly tax invoice (one monthly fee journal)? Is "Stripe clearing" a new **system role** (and "Merchant fees" a setting) — they are not in the §3.2 role list. | GP-004, GP-003, GP-006 | Per payout from Stripe's breakdown; clearing and fee accounts are Stripe connector settings, not system roles. |
| Q3 | Bad debt GST: design §3.8 debits **GST collected** for the adjustment, but the BAS reports a decreasing adjustment at **1B** (ATO). Keep the ledger line on GST collected (2200) or use GST paid (2210)? On the **cash** basis no adjustment arises — confirm the same ledger entry (clearing the never-remitted 125.00) is right. Bad debts account: setting or system role? | GP-007 | Ledger debit to GST collected; BAS 1B via tax code GST-ADJ; cash basis no BAS effect. |
| Q4 | Credit-note BAS presentation: net the adjustment note into G1/1A of the credit-note period (as drafted), or report as a decreasing adjustment at 1B? | GP-005 | Net into G1/1A. |
| Q5 | Payroll: §3.8 credits WAGES_PAYABLE, yet §3.2 also has PAYROLL_CLEARING. When is PAYROLL_CLEARING used (e.g. provider pays net pay and we only post a clearing)? | GP-010, GP-011 | Not used in these goldens. |
| Q6 | Payment batch journal granularity: one entry per batch with one AP line per bill (drafted), per supplier, or one entry per bill? Affects bank reconciliation (bank shows one batch debit). | GP-009, GP-011 | One entry per batch, one AP line per bill, one bank line per batch. |
| Q7 | **GST on prepayments received before an invoice (accruals):** Option A (design table, no GST until invoice) vs Option B (GST attributed on receipt). Or should LedgerForce always issue a deposit tax invoice (GP-014) and disallow untaxed prepayments for taxable supplies? | GP-012, GP-013 | Option A drafted, flagged as risky. |
| Q8 | Rounding: with per-document GST, post the residual to ROUNDING (design §3.4, drafted) or adjust the largest revenue line so ROUNDING stays zero? Is per-document rounding acceptable for AU tax invoices at all, or should it be hidden behind an "advanced" setting? | GP-018 | ROUNDING per design. |
| Q9 | Customer refunds: should refunds of credit balances be allowed in AP payment batches (ABA) with the customer's bank details verified by the same workflow as suppliers (§6.5 rule 2)? | GP-006 | Yes — same verification and cooling-off. |
| Q10 | Deposit invoice account: the §4.5 rule credits CUSTOMER_PREPAYMENTS (liability) on a tax invoice — confirm vs crediting revenue on the deposit invoice. | GP-014, GP-015 | Liability, cleared by the final invoice. |
| Q11 | Reversal of an invoice in a later period: should the void be blocked once a receipt/credit is allocated (require credit note instead)? | GP-019 | Void allowed only when open = original (no allocations); otherwise credit note. |

### Research update 2026-11-01 (T-0115) — for the accountant, not decisions

An AASB/ATO review of every draft entry and question is in
[AASB alignment of LedgerForce postings](../research/reports/AASB%20alignment%20of%20LedgerForce%20postings.md)
(RQ-0095; primary sites were unreachable, so items marked unverified there need checking). Its suggestions, for
your decision only: Q7 — reject Option A (GST is attributable on receipt, GST Act s 29-5); Q8 — make per-document
rounding the AU default with the residual on the largest revenue line; Q4 — net into G1/1A only in the same BAS
period, otherwise 1B; Q3, Q6, Q10, Q11 — draft answers supported; Q1, Q2, Q5 — supported with refinements. New
questions raised: Q12 AASB 9 expected-credit-loss allowance (affects GP-007); Q13 deposit/subscription invoices
before performance only for non-cancellable contracts (GP-014, GP-016); Q14 depreciation, accruals and prepayment
postings needed in the MVP (GP-008); Q15 super payment posting under Payday Super from 1 July 2026 (GP-010/011).
No entry above has been changed.

**Follow-up 2026-11-01 (RQ-0096):** each suggestion was checked against legislation, ATO rulings and how
Xero/MYOB/QuickBooks work — see
[AASB decisions confirmed by law](../research/reports/AASB%20decisions%20confirmed%20by%20law.md). Changes to the
suggestions above: Q7 — GST at receipt, but a single non-progressive supply attributes GST on the whole supply at the
first payment (supply type becomes a required input); Q4 — default reversed to netting the note into G1/1A in its own
period (as Xero/QuickBooks do), with the strict 1B form as a setting; Q8 — per-document default kept, per-line 2 dp
added as an opt-in. The report ends with the exact list of entries to supersede (GP-007, GP-012, GP-018), re-draft
(GP-013) or vary (GP-004, GP-005, GP-019), and new proposed entries GP-020…GP-029, for your approval. Still no entry
above has been changed.

### Resolutions (2026-11-01, DL-0256)

| # | Resolution | Entries |
|---|---|---|
| Q1 | Receipt at charge, fee at payout (accrue material unpaid fees at month end) | GP-003, GP-027 |
| Q2 | Fee GST per payout, 1B only once Stripe's monthly tax invoice (UTC month) is held; clearing and fee accounts are connector settings | GP-027, GP-028 |
| Q3 | Ledger debit to GST collected; BAS 1B via GST-ADJ (accruals only); write-off record, no adjustment note; via ECL allowance | GP-024, GP-026 |
| Q4 | Default nets credit notes into G1/1A in their own period; `credit_note_bas = ato_adjustment` setting for 1B | GP-005, GP-029 |
| Q5 | PAYROLL_CLEARING used when the provider pays net pay or super | GP-033 |
| Q6 | One entry per batch, one AP line per bill, one bank line per batch | GP-009 |
| Q7 | GST at receipt; supply type decides per-receipt (Div 156/unknown total) vs whole supply (single supply → advance tax invoice) | GP-020, GP-021, GP-022 |
| Q8 | Total invoice rule default, residual on the largest revenue line; per-line 2 dp opt-in | GP-023 |
| Q9 | Yes — customer refunds use the supplier bank-detail verification and cooling-off | GP-006 |
| Q10 | Liability (contract liability), with non-cancellable / non-refundable flags | GP-014, GP-015 |
| Q11 | Void only when unallocated; otherwise credit note; material errors in reported periods via prior-period adjustment | GP-019, GP-036 |
| Q12 | Expected-credit-loss allowance on by default; direct write-off only as a documented materiality election | GP-024, GP-025 |
| Q13 | Advance invoices before performance only for non-cancellable contracts; ledger gross, report-layer netting | GP-014, GP-016, GP-021 |
| Q14 | Depreciation, accruals and prepayments in the MVP | GP-030, GP-031, GP-032 |
| Q15 | Payday Super: per-pay-run due date, super payment, SGC accounts | GP-033, GP-034 |

## Change history

| Date | By | Change |
|---|---|---|
| 2026-10-24 | claude (T-0007) | Initial DRAFT, GP-001 … GP-019, Q1–Q11. |
| 2026-11-01 | claude (T-0115) | Added research-update note under Open questions (Q12–Q15 raised); no entry changed. |
| 2026-11-01 | claude (T-0115) | Follow-up note linking RQ-0096 decision confirmations; no entry changed. |
| 2026-11-01 | claude (T-0115) | Owner approved the RQ-0096 change list; added Draft entries GP-020…GP-035 and chart additions implementing it. Superseded entries left unchanged for the owner to mark. |
| 2026-11-01 | claude (T-0115) | Owner delegated approval (DL-0256): entries Approved, GP-004/007/012/013/018 superseded, Q1–Q15 resolved. |
| 2026-11-01 | claude (T-0116) | GP-036 supersedes GP-035 (control-account rule); DL-0258. |
| 2026-11-02 | claude (T-0080) | GP-037 opening balances at conversion added and approved under the standing delegation (DL-0263); basis RQ-0109; DL-0314. No existing entry changed. |
| 2026-11-15 | claude (T-0126) | GP-043 opening balances with foreign-currency open items added and approved under the standing delegation (DL-0263); basis RQ-0170; DL-0740. No existing entry changed. |
| 2026-11-16 | claude (T-0168) | GP-040, GP-041, GP-042 single-supply attribution added and approved under DL-0263 (RQ-0171, ADR-0089; DL-0751…DL-0753). No existing entry changed. |
| 2026-11-16 | claude (T-0168 review fixes) | GP-044 supersedes GP-042 (whole decrease at cancellation when the refund is agreed; undecided-refund variant) and GP-045 supersedes GP-041 (whole tax invoice on AR, receipts allocated), by their bold successor declarations (DL-0322 mechanism); DL-0755, DL-0756. GP-042 and GP-041 bytes unchanged. GP-043 is reserved for T-0126. |
| 2026-11-23 | claude (T-0229) | GP-053 reversal of a GP-006 Stripe-variant refund that failed at Stripe after it was recorded (allocation reversed, entry reversed, credit reopened) added and approved under the standing delegation (DL-0263); basis RQ-0194, ADR-0112; DL-1001. No existing entry changed. |
| 2026-11-30 | claude (T-0232) | GP-057 contract variation of a GP-040 single supply agreed before the final invoice (57a increase, 57b decrease with adjustment note, 57c/57d final invoice at the varied price) added and approved under the standing delegation (DL-0263); basis RQ-0207, ADR-0125; DL-1151. No existing entry changed. |
| 2026-11-30 | claude (T-0283) | GP-058 `credit_note_bas = ato_adjustment` coding (58a credit note, 58b cancellation, 58c final-invoice reduction, 58d variation increase; base and GST collected lines GST-ADJ when the adjusted GST was reported in an earlier BAS period) added and approved under the standing delegation (DL-0263); basis RQ-0212, ADR-0124; DL-1202. No existing entry changed. |
| 2026-12-06 | claude (T-0301) | GP-059 credit note on the final invoice of a GP-040 single supply under `credit_note_bas = ato_adjustment`, attributed date = the earlier of the invoice entry date and the contract's attribution (the T-0283 review's GP-058e) added and approved under the standing delegation (DL-0263); basis RQ-0213, ADR-0124; DL-1255. No existing entry changed. |
| 2026-12-07 | claude (T-0292) | GP-060 GST of a contract variation measured as corrected GST minus the GST already attributed (60a δ 0.01, 60b δ 0.00 two-line entry, 60c final invoice with GST 1,000.01; refines the GP-057 Generalisation and the GP-045b/c change GST) added and approved under the standing delegation (DL-0263); basis RQ-0222, ADR-0125 amendment A1; DL-1361. No existing entry changed. |

## GP-038 — Gross expected-credit-loss allowance and subsequent release

- **Status: Approved (codex under the owner's standing accounting delegation, DL-0316, 2026-11-10; RQ-0133, ADR-0051)** · Phase: MVP · Source type: `ar.ecl_adjustment`, `ar.write_off`, `ar.ecl_adjustment`
- **Scenario:** Calendar-year 2026 reporter; Acme's unpaid taxable invoice is 1,375.00 including GST. At 30 September the assessed contractual loss is 100%, with no material discounting and no statutory GST adjustment yet. On 1 December the debt is actually written off as unrecoverable. On 31 December reassessment confirms no remaining allowance is required for this isolated portfolio.
- **Provenance:** ports source 872c4fa GP-007-A A1/A2/A4, using canonical accounts and GST-ADJ. Supersedes only the blanket ex-GST measurement wording in GP-024/025; those approved historical entries remain unchanged. GP-037 is reserved by the setup lineage.

### A1 — Recognise the assessed gross loss

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:ar.bad_debt_account | 6500 | 1,375.00 | | — | — |
| 2 | system:AR_ECL_ALLOWANCE | 1220 | | 1,375.00 | — | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

### A2 — Write off the debt and recognise statutory relief

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_ECL_ALLOWANCE | 1220 | 1,250.00 | | GST-ADJ | — |
| 2 | tax:GST.collected | 2200 | 125.00 | | — | — |
| 3 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

Allowance remains 125.00 credit. BAS 1B increases 125.00 on accruals; no cash-basis adjustment. Actual write-off satisfies GST Act section 21-5; twelve months overdue is an alternative, not an additional condition.

### A3 — Explicit reporting-date remeasurement

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_ECL_ALLOWANCE | 1220 | 125.00 | | — | — |
| 2 | setting:ar.bad_debt_account | 6500 | | 125.00 | — | — |
| | **Total** | | **125.00** | **125.00** | | |

Allowance is zero; net impairment expense is 1,250.00. Release has no GST or subledger effect. Never automatically release a shared allowance that may cover other receivables. Partial loss estimates still require evidence; this example does not prescribe 100% provisioning for all debts.

## GP-039 — Gross allowance lifecycle with canonical customer and tax attribution

- **Status: Approved (codex under the owner's standing accounting delegation, DL-0317, 2026-11-10; RQ-0133, ADR-0051)** · Phase: MVP · Source type: `ar.ecl_adjustment`, `ar.write_off`, `ar.ecl_adjustment`
- **Supersedes GP-038 for current implementation:** same dates, amounts, portfolio assumptions and accounting rationale. GP-038's source-to-canonical mapping omitted Acme from the allowance debit and misplaced GST-ADJ. CI 42726352115 exposed the customer mismatch; comparison with approved GP-024 established both corrections. GP-038 remains unchanged as historical evidence, not the current implementation expectation.

### A1 — Recognise the assessed gross loss

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:ar.bad_debt_account | 6500 | 1,375.00 | | — | — |
| 2 | system:AR_ECL_ALLOWANCE | 1220 | | 1,375.00 | — | — |
| | **Total** | | **1,375.00** | **1,375.00** | | |

### A2 — Write off the debt and recognise statutory relief

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_ECL_ALLOWANCE | 1220 | 1,250.00 | | — | Acme |
| 2 | tax:GST.collected | 2200 | 125.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | 1200 | | 1,375.00 | — | Acme |
| | **Total** | | **1,375.00** | **1,375.00** | | |

Allowance remains 125.00 credit. BAS 1B increases 125.00 on accruals, zero on cash. The tax adjustment belongs to the GST line, matching canonical GP-024.

### A3 — Explicit reporting-date remeasurement

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_ECL_ALLOWANCE | 1220 | 125.00 | | — | — |
| 2 | setting:ar.bad_debt_account | 6500 | | 125.00 | — | — |
| | **Total** | | **125.00** | **125.00** | | |

Allowance zero; net impairment expense 1,250.00. No GST on remeasurement; no automatic release of allowances for other customers.

## GP-040 — Single supply on the accruals basis: part-payments before any invoice attribute the whole supply's GST

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-0751, 2026-11-16; RQ-0171, ADR-0089)** · Phase: MVP · Source type: `ar.prepayment` · Use cases: UC-04 · Design: §3.8 row 10, §4.3
- **Scenario:** Acme agrees a single (non-progressive) supply — one project, one completion, price $10,000.00 ex GST ($11,000.00 incl.), contract cancellable — and pays two part-payments of $3,300.00 by EFT on 2026-11-10 and 2026-11-25 before any invoice. The company is on the **accruals** basis. No whole-supply tax invoice is issued (GP-021 is the alternative for non-cancellable contracts). Whole-supply GST, fixed at the first receipt by the total invoice rule: 10,000.00 × 10% = 1,000.00. GST in the receipt: 3,300.00 / 11 = 300.00.
- **Provenance:** canonical successor of source 872c4fa GP-012-B (not on this line). The source's `GST-UB` code and `tax_grossed` G1 are replaced by a whole-supply coded line with an uncoded contra on the same account (RQ-0171), so the unchanged code-driven BAS query reports it exactly.

### 40a — First part-payment: whole GST attributed

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 3,300.00 | | — | — |
| 2 | system:GST_ATTRIBUTED_UNBILLED | 1230 | 700.00 | | — | Acme |
| 3 | system:CUSTOMER_PREPAYMENTS (whole supply attributed) | 2400 | | 10,000.00 | GST (tax 1,000.00) | Acme |
| 4 | system:CUSTOMER_PREPAYMENTS (consideration not yet received) | 2400 | 7,000.00 | | — | Acme |
| 5 | tax:GST.collected | 2200 | | 1,000.00 | GST | — |
| | **Total** | | **11,000.00** | **11,000.00** | | |

### 40b — Second part-payment: no further GST

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 3,300.00 | | — | — |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | | 3,000.00 | — | Acme |
| 3 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 300.00 | — | Acme |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 40a 3,300.00 + 700.00 + 7,000.00 = 11,000.00 = 10,000.00 + 1,000.00 ✓ · 40b 3,300.00 = 3,000.00 + 300.00 ✓
- **Balances after 40a/40b:** CUSTOMER_PREPAYMENTS Cr 3,000.00 then Cr 6,000.00 (= GST-exclusive cash received); GST_ATTRIBUTED_UNBILLED Dr 700.00 then Dr 400.00 (= GST reported but not yet received from Acme); GST collected Cr 1,000.00.
- **Subledger:** none on AR_CONTROL (no invoice); the contract record holds known total 10,000.00, attributed GST 1,000.00, received 6,600.00.
- **Tax/BAS (accruals):** 2026-11: G1 +11,000.00, 1A +1,000.00 (40a); 40b none. **Cash basis:** this shape is not used — each receipt posts the GP-020 journal (GST on the amount received) and the final invoice applies it by GP-022 (s 29-5(2)).
- **Refused until researched:** deposit invoice for a single supply on accruals (use GP-021), unknown or mixed totals, receipts above the contract total, a GST-basis change while the contract is open.

## GP-041 — Final tax invoice for a GP-040 single supply (no GST repeated; price changes as adjustments)

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-0752, 2026-11-16; RQ-0171, ADR-0089)** · Phase: MVP · Source type: `ar.invoice` · Use cases: UC-04 · Design: §4.3
- **Scenario:** after GP-040a/b (6,600.00 received, GST 1,000.00 attributed, 400.00 unbilled), the work is completed and final tax invoice INV-000171 is issued. It shows the whole supply, the GST fixed at attribution, less 6,600.00 received. 41a: price unchanged (10,000.00 + GST 1,000.00 = 11,000.00; due 4,400.00). 41b: price increased by agreement to 10,500.00 (GST 1,050.00; total 11,550.00; due 4,950.00) — Div 19 increasing adjustment of 50.00. 41c: price reduced to 9,500.00 (GST 950.00; total 10,450.00; due 3,850.00) — decreasing adjustment of 50.00; the invoice carries adjustment-note particulars.

### 41a — Price unchanged

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 4,400.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| | **Total** | | **10,400.00** | **10,400.00** | | |

### 41b — Price increased by 500.00

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 4,950.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 4 | product:PROFESSIONAL_SERVICES.revenue (price increase) | 4000 | | 500.00 | GST (tax 50.00) | Acme |
| 5 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| 6 | tax:GST.collected | 2200 | | 50.00 | GST | — |
| | **Total** | | **10,950.00** | **10,950.00** | | |

### 41c — Price reduced by 500.00

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 3,850.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue (price reduction) | 4000 | 500.00 | | GST (tax −50.00) | Acme |
| 4 | tax:GST.collected | 2200 | 50.00 | | GST | — |
| 5 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 6 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| | **Total** | | **10,400.00** | **10,400.00** | | |

- **Check:** 41a 4,400.00 + 6,000.00 = 10,400.00 = 10,000.00 + 400.00 ✓ · 41b 4,950.00 + 6,000.00 = 10,950.00 = 10,000.00 + 500.00 + 400.00 + 50.00 ✓ · 41c 3,850.00 + 6,000.00 + 500.00 + 50.00 = 10,400.00 = 10,000.00 + 400.00 ✓
- **Balances after the final invoice:** CUSTOMER_PREPAYMENTS 0.00; GST_ATTRIBUTED_UNBILLED 0.00; revenue 10,000.00 / 10,500.00 / 9,500.00; GST collected for the contract 1,000.00 / 1,050.00 / 950.00 = GST on the final price ✓.
- **Subledger:** INV-000171 open 4,400.00 / 4,950.00 / 3,850.00 (the 6,600.00 received is shown as paid on the invoice, not allocated through AR).
- **Tax/BAS (accruals):** 41a none (no duplicate GST). 41b G1 +550.00, 1A +50.00. 41c G1 −550.00, 1A −50.00 — the company default `credit_note_bas` nets adjustments into G1/1A of their own period (GP-029); with `credit_note_bas = ato_adjustment` line 4 of 41c carries GST-ADJ instead and the 50.00 is reported at 1B (41b: line 6 at 1A), as GP-029.
- **Rounding:** the invoice shows the GST fixed at attribution (distributed to lines by the GP-023a residual method), so no rounding-only residual arises; only a genuine price change produces 41b/41c lines, whose GST is computed by the company rule on the change.

## GP-042 — Cancellation of a GP-040 single supply before the final invoice, and refund of the part paid

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-0753, 2026-11-16; RQ-0171, ADR-0089)** · Phase: MVP · Source type: `ar.credit_note`, `ar.refund` · Use cases: UC-04, UC-11 · Design: §4.3
- **Scenario:** after GP-040a only (3,300.00 received, GST 1,000.00 attributed, 700.00 unbilled), Acme and Demo Co cancel the contract on 2026-12-05 (adjustment event, Div 19) and agree to refund the 3,300.00, paid on 2026-12-12. 42a removes the attribution on the consideration that will never be received and carries adjustment-note particulars; 42b refunds the part paid, a further decreasing adjustment of 300.00. Forfeiture of a part payment is refused until researched.

### 42a — Cancellation: unbilled attribution removed

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (attribution cancelled) | 2400 | 7,000.00 | | GST (tax −700.00) | Acme |
| 2 | tax:GST.collected | 2200 | 700.00 | | GST | — |
| 3 | system:CUSTOMER_PREPAYMENTS (consideration not to be received) | 2400 | | 7,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 700.00 | — | Acme |
| | **Total** | | **7,700.00** | **7,700.00** | | |

### 42b — Refund of the part paid

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS | 2400 | 3,000.00 | | GST (tax −300.00) | Acme |
| 2 | tax:GST.collected | 2200 | 300.00 | | GST | — |
| 3 | bank:OPERATING | 1100 | | 3,300.00 | — | — |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 42a 7,000.00 + 700.00 = 7,700.00 = 7,000.00 + 700.00 ✓ · 42b 3,000.00 + 300.00 = 3,300.00 ✓
- **Balances after 40a + 42a + 42b:** CUSTOMER_PREPAYMENTS 0.00, GST_ATTRIBUTED_UNBILLED 0.00, GST collected 0.00, bank 0.00.
- **Tax/BAS (accruals):** 42a G1 −7,700.00, 1A −700.00; 42b G1 −3,300.00, 1A −300.00 (default netted presentation, GP-029); with `credit_note_bas = ato_adjustment` the GST collected lines carry GST-ADJ and the amounts are reported at 1B. The contract's net BAS effect is zero. **Cash basis:** 42a does not arise (no attribution beyond cash); a refund of a GP-020 receipt follows 42b.

## GP-043 — Opening balances with foreign-currency open items (variant of GP-037)

- **Status: Approved (claude under the product owner's standing delegation, DL-0263, 2026-11-15; basis RQ-0170; decision DL-0740)** · Phase: MVP · Source type: `ledger.opening_balance` · Use cases: — · Design: §4.1 step 9, §3.7, §3.2
- **Relation to GP-037:** same event, same rules (one control line per open document, no plug, balance date = conversion
  date − 1, one live opening entry). GP-037 stays Approved for base-currency items; this entry adds what a foreign-currency
  item carries. It does not supersede GP-037.
- **Scenario:** Demo Co (base AUD) goes live on **2026-11-01**. The old system's trial balance at **2026-10-31** shows AR
  2,913.46 and AP 615.38. Behind AR: Acme INV-0991 (2026-09-15, due 2026-10-15, AUD 1,375.00 incl. GST 125.00) and Acme
  INV-2001 (2026-09-20, due 2026-10-20, **USD 1,000.00**, GST-free), carried by the old system at 1,538.46 AUD. Behind AP:
  Supplier bill B-88 (2026-10-05, due 2026-11-04, **USD 400.00**, no GST), carried at 615.38 AUD. Both USD items are
  carried at 1.53846154 AUD per USD (the old system's rate at the balance date). 1,000.00 × 1.53846154 = 1,538.46154 →
  1,538.46, and 400.00 × 1.53846154 = 615.384616 → 615.38, half-up to cents.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | bank:OPERATING | 1100 | 10,000.00 | | — | — |
| 2 | system:AR_CONTROL (INV-0991, AUD, due 2026-10-15) | 1200 | 1,375.00 | | — | Acme |
| 3 | system:AR_CONTROL (INV-2001, USD 1,000.00 @ 1.53846154, due 2026-10-20) | 1200 | 1,538.46 | | — | Acme |
| 4 | system:AP_CONTROL (B-88, USD 400.00 @ 1.53846154, due 2026-11-04) | 2100 | | 615.38 | — | Supplier |
| 5 | tax:GST.collected | 2200 | | 125.00 | — | — |
| 6 | system:RETAINED_EARNINGS | 3200 | | 8,000.00 | — | — |
| 7 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 4,173.08 | — | — |
| | **Total** | | **12,913.46** | **12,913.46** | | |

- **Check:** 10,000.00 + 1,375.00 + 1,538.46 = 12,913.46 = 615.38 + 125.00 + 8,000.00 + 4,173.08 ✓
- **Rules (beyond GP-037):** the Debit/Credit columns are base currency, and the base amount is the **old system's carrying
  amount** at the balance date, which must sum to the control row. A foreign item's control line also carries its
  transaction currency, transaction amount (absolute) and rate (base per one foreign unit). A given rate must reproduce
  the base amount half-up to cents. Without a rate, the rate is base ÷ transaction amount, half-up to 8 decimals. **No
  exchange-difference line** is posted: the opening entry reproduces the old trial balance. Re-translation to a closing
  rate is the old system's period-end revaluation (AASB 121 para 23) or LedgerForce's Phase 1 revaluation job, never a
  plug here (RQ-0170 findings 1–2).
- **Subledger:** INV-0991 AUD +1,375.00 (base +1,375.00); INV-2001 **USD +1,000.00, base +1,538.46**, rate 1.53846154;
  B-88 **USD −400.00, base −615.38**. Ageing is in base: at 2026-11-01, INV-0991 and INV-2001 are 1–30 days overdue
  (2,913.46 = AR control), B-88 is current.
- **Later settlement (not part of this journal):** a USD receipt from Acme of USD 1,000.00 at 1.5625 (base 1,562.50) on
  2026-11-20 allocates to INV-2001 in USD. The allocation records `fx_difference` +24.04 (1,562.50 − 1,538.46), the
  realised gain since conversion (AASB 121 para 28). The realised-FX journal is a separate golden (design §3.7, DL-0187).
- **Tax/BAS:** none, as GP-037. The GST content of each item is recorded in AUD (0.00 for the two USD items).

## GP-044 — Cancellation of a GP-040 single supply before the final invoice: whole decrease at cancellation when the refund is agreed

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-0755, 2026-11-16; RQ-0171 addendum A, ADR-0089 addendum A, accounting review of T-0168 finding 9/10)** · Phase: MVP · Source type: `ar.credit_note`, `ar.refund`, `ar.credit_note`, `ar.refund` · Use cases: UC-04, UC-11 · Design: §4.3
- **Supersedes GP-042 for current implementation:** same contract and amounts. GP-042 split the decrease into 700.00 at cancellation and 300.00 at refund even when the refund was agreed at cancellation. On the accruals basis an adjustment is attributed to the period in which the supplier becomes aware of it (s 29-20(1)); once the refund is agreed the corrected consideration is nil, so the whole 1,000.00 is a decreasing adjustment of the cancellation period, covered by one adjustment note (required before claiming it: above $75, s 29-20(3)/s 29-80). The 3,300.00 received is then a refund obligation (customer credit), not a contract liability. GP-042 remains unchanged as historical evidence.
- **Scenario:** after GP-040a only (3,300.00 received, GST 1,000.00 attributed, 700.00 unbilled). **44a/44b:** Acme and Demo Co cancel on 2026-12-05 and agree to refund the 3,300.00, paid on 2026-12-12 and allocated to the credit. **44c/44d (variant):** cancelled on 2026-12-05 with the refund undecided or disputed (the received money may yet be retained); only the unbilled part is adjusted at cancellation, and the 300.00 decrease follows when the refund is agreed, here agreed and paid on 2027-01-20 with its own adjustment note. Forfeiture of a part payment stays refused until researched.

### 44a — Cancellation, refund agreed: whole GST removed, customer credit

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (supply cancelled) | 2400 | 10,000.00 | | GST (tax −1,000.00) | Acme |
| 2 | tax:GST.collected | 2200 | 1,000.00 | | GST | — |
| 3 | system:CUSTOMER_PREPAYMENTS (consideration never to be received) | 2400 | | 7,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 700.00 | — | Acme |
| 5 | system:AR_CONTROL (refund owed) | 1200 | | 3,300.00 | — | Acme |
| | **Total** | | **11,000.00** | **11,000.00** | | |

### 44b — Refund paid, allocated to the 44a credit

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 3,300.00 | | — | Acme |
| 2 | bank:OPERATING | 1100 | | 3,300.00 | — | — |
| | **Total** | | **3,300.00** | **3,300.00** | | |

### 44c — Variant: cancellation, refund undecided: unbilled part removed

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (unbilled attribution cancelled) | 2400 | 7,000.00 | | GST (tax −700.00) | Acme |
| 2 | tax:GST.collected | 2200 | 700.00 | | GST | — |
| 3 | system:CUSTOMER_PREPAYMENTS (consideration never to be received) | 2400 | | 7,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 700.00 | — | Acme |
| | **Total** | | **7,700.00** | **7,700.00** | | |

### 44d — Variant: refund agreed and paid later, with its own adjustment note

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS | 2400 | 3,000.00 | | GST (tax −300.00) | Acme |
| 2 | tax:GST.collected | 2200 | 300.00 | | GST | — |
| 3 | bank:OPERATING | 1100 | | 3,300.00 | — | — |
| | **Total** | | **3,300.00** | **3,300.00** | | |

- **Check:** 44a 10,000.00 + 1,000.00 = 11,000.00 = 7,000.00 + 700.00 + 3,300.00 ✓ · 44b 3,300.00 = 3,300.00 ✓ · 44c 7,000.00 + 700.00 = 7,700.00 ✓ · 44d 3,000.00 + 300.00 = 3,300.00 ✓
- **Balances:** after 40a + 44a: CUSTOMER_PREPAYMENTS 0.00, GST_ATTRIBUTED_UNBILLED 0.00, GST collected 0.00, AR credit −3,300.00 for Acme; after 44b everything 0.00. After 40a + 44c: CUSTOMER_PREPAYMENTS Cr 3,000.00 (money held, outcome undecided), unbilled 0.00, GST collected Cr 300.00; after 44d all 0.00.
- **Subledger:** 44a creates an AR credit item −3,300.00 (refund owed); 44b's debit item is allocated to it (both open 0.00). The refund goes through the customer-refund approval path (ADR-0074).
- **Tax/BAS (accruals):** 44a (2026-12) G1 −11,000.00, 1A −1,000.00, netted with 40a in its period when both fall in one month; 44b none. Variant: 44c G1 −7,700.00, 1A −700.00; 44d (2027-01) G1 −3,300.00, 1A −300.00. With `credit_note_bas = ato_adjustment` the GST collected lines carry GST-ADJ and the amounts are reported at 1B (GP-029). A netted label below zero is presented by BAS preparation as a decreasing adjustment (G18/1B), never as a negative G1 (T-0204). **Cash basis:** 44a/44c do not arise; a refund of a GP-020 receipt follows 44d.

## GP-045 — Final tax invoice for a GP-040 single supply: whole invoice on AR, receipts allocated (no GST repeated)

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-0756, 2026-11-16; RQ-0171 addendum A, ADR-0089 addendum A, accounting review of T-0168 finding 17/7)** · Phase: MVP · Source type: `ar.invoice` · Use cases: UC-04 · Design: §4.3
- **Supersedes GP-041 for current implementation:** same contract, amounts and BAS. GP-041 put only the amount due (4,400.00) on AR against a tax invoice of 11,000.00, so the invoice register and the AR original amount differed and the receipts never appeared in the invoice's allocation history. Canonical GP-022 posts the whole invoice to AR and allocates the prepayment; GP-045 follows it in one entry: AR debit for the whole tax invoice, AR credit for the cash already received, allocated to the debit at once. GP-041 remains unchanged as historical evidence.
- **Scenario:** after GP-040a/b (6,600.00 received, GST 1,000.00 attributed, 400.00 unbilled) the work is completed and INV-000171 is issued on 2026-12-15, showing the whole supply, the GST fixed at attribution and less 6,600.00 received. 45a price unchanged; 45b a price increase to 10,500.00 agreed on the invoice date; 45c a reduction to 9,500.00 agreed on the invoice date (adjustment note, 50.00 is under $75 so not mandatory, issued anyway). A variation agreed on an earlier date is posted by a contract-variation document on its own date (T-0204); until that is built, a final price that differs from the contract is refused unless the variation date is the invoice date. A final price below the cash received is refused.

### 45a — Price unchanged

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 11,000.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| 5 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,000.00** | **17,000.00** | | |

### 45b — Price increased by 500.00 (agreed on the invoice date)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 11,550.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 4 | product:PROFESSIONAL_SERVICES.revenue (price increase) | 4000 | | 500.00 | GST (tax 50.00) | Acme |
| 5 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| 6 | tax:GST.collected | 2200 | | 50.00 | GST | — |
| 7 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,550.00** | **17,550.00** | | |

### 45c — Price reduced by 500.00 (agreed on the invoice date)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 10,450.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue (price reduction) | 4000 | 500.00 | | GST (tax −50.00) | Acme |
| 4 | tax:GST.collected | 2200 | 50.00 | | GST | — |
| 5 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 6 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| 7 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,000.00** | **17,000.00** | | |

- **Check:** 45a 11,000.00 + 6,000.00 = 17,000.00 = 10,000.00 + 400.00 + 6,600.00 ✓ · 45b 11,550.00 + 6,000.00 = 17,550.00 = 10,000.00 + 500.00 + 400.00 + 50.00 + 6,600.00 ✓ · 45c 10,450.00 + 6,000.00 + 500.00 + 50.00 = 17,000.00 = 10,000.00 + 400.00 + 6,600.00 ✓
- **Subledger:** INV-000171 debit item 11,000.00 / 11,550.00 / 10,450.00 (= the tax invoice total); credit item −6,600.00 allocated to it on the invoice date → open 4,400.00 / 4,950.00 / 3,850.00.
- **Balances after the final invoice:** CUSTOMER_PREPAYMENTS 0.00, GST_ATTRIBUTED_UNBILLED 0.00 (it is cleared by its actual balance, debit or credit, so per-receipt rounding never leaves a residue); GST collected for the contract = 10% of the final price.
- **Tax/BAS (accruals):** 45a none. 45b G1 +550.00, 1A +50.00. 45c G1 −550.00, 1A −50.00 (default netted presentation, GP-029; `credit_note_bas = ato_adjustment` → GST-ADJ, 1A/1B).

## GP-053 — Stripe refund that failed after it was recorded: GP-006 Stripe variant reversed, credit reopened

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1001, 2026-11-23; RQ-0194, ADR-0112)** · Phase: MVP · Source type: `ar.refund` (53a, the GP-006 Stripe variant as recorded), `ledger.reversal` (53b, reversal_of_id = GP-053 entry 53a) · Use cases: UC-11 · Design: §3.3 (corrections by reversal), §3.8, §5.7
- **Why a new entry:** GP-019 is the reversal of an *unallocated* sales invoice (Q11: void only when unallocated). A GP-006 Stripe refund is always allocated to its credit note, and a refund that failed at Stripe never discharged the customer's credit (AASB 9 para 3.3.1: the liability is not extinguished), while the money stayed in, or came back to, the Stripe balance (Stripe's `failure_balance_transaction`). So the refund is undone in full: its allocation is reversed, then its entry. GP-006 and GP-019 are unchanged.
- **Scenario:** on 2026-11-24 the $220.00 credit on CN-000007 was refunded to Acme's card through Stripe and recorded (53a, GP-006 Stripe variant, refund open item allocated to CN-000007). On 2026-11-27 Stripe reports the refund `failed` (`failure_reason` `expired_or_canceled_card`) by the signed `refund.updated` webhook. The failure is an event of 2026-11-27 (not an error of 2026-11-24): the reversal is dated the failure date in the tenant's report time zone, never before the refund's own date, and the engine moves it to the first open period if that date is locked (as GP-019).

### 53a — The refund as recorded (GP-006 Stripe variant, 2026-11-24)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | 220.00 | | — | Acme |
| 2 | setting:stripe.clearing_account | 1120 | | 220.00 | — | — |
| | **Total** | | **220.00** | **220.00** | | |

### 53b — Reversal when Stripe reports the refund failed or canceled (2026-11-27)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL | 1200 | | 220.00 | — | Acme |
| 2 | setting:stripe.clearing_account | 1120 | 220.00 | | — | — |
| | **Total** | | **220.00** | **220.00** | | |

- **Check:** 53a 220.00 = 220.00 ✓ · 53b 220.00 = 220.00 ✓ · 53a + 53b restore every account_balance (AR control, Stripe clearing) to its value before the refund.
- **Subledger, in this order (one transaction):** (1) the 53a allocation (refund item +220.00 → CN-000007) is reversed by an allocation reversal dated the failure date: CN-000007 is open −220.00 again, the refund item +220.00; (2) the reversal posts 53b (source `ledger.reversal`, `reversal_of_id` = the 53a entry), its item −220.00 is allocated to the refund item → both 0.00; the 53a entry is marked `reversed`. Acme's AR balance is −220.00 (in credit) again.
- **Documents:** the refund document moves `paid → cancelled` (entry and paid date cleared; the failure record keeps the Stripe refund, both entries, the status and the reason; audited), so it no longer counts as requested and the 220.00 is refundable again through a new refund document under the normal approval (ADR-0074). Nothing is sent to Stripe.
- **Tax/BAS:** none (GST stays with the credit note, GP-005).
- **Salesforce:** none (GP-006 Stripe variant writes nothing back).
- **Variant `canceled`:** identical journal; Stripe cancels only a `requires_action` refund, which moved no money.

## GP-057 — Contract variation of a GP-040 single supply agreed before the final invoice: the change attributed at agreement

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1151, 2026-11-30; RQ-0207, ADR-0125, accounting review of T-0168 finding 7)** · Phase: MVP · Source type: `ar.prepayment`, `ar.credit_note`, `ar.invoice`, `ar.invoice` · Use cases: UC-04 · Design: §4.3
- **Why a new entry:** GP-045b/c post a price change on the final invoice and are right only when the variation is agreed on the invoice date. On the accruals basis an adjustment is attributed to the period in which the supplier becomes aware of it (s 29-20(1), ATO extract in the review), so a variation agreed earlier belongs to the period of agreement. GP-057 is the contract-variation document dated at agreement. It does not supersede GP-045 (still used for a change agreed on the invoice date) and changes no Approved entry.
- **Scenario:** after GP-040a/b (6,600.00 received, GST 1,000.00 attributed, 400.00 unbilled), Acme and Demo Co agree on 2026-11-30 to vary the price. **57a:** increase to 10,500.00 (change 500.00, GST 50.00). **57b (variant):** reduction to 9,500.00 (change 500.00, GST 50.00, adjustment note issued although 50.00 is within $75). The work is completed and INV-000171 is issued on 2026-12-15 at the varied price with no further GST: **57c** after 57a, **57d** after 57b. The change is not yet received when agreed (receipts never exceed the contract total), so it moves through the consideration-not-yet-received contra and GST_ATTRIBUTED_UNBILLED exactly as the whole supply did at 40a; revenue is recognised only by the final invoice (single performance obligation satisfied at completion).

### 57a — Variation, price increased by 500.00 (2026-11-30)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (varied consideration not yet received) | 2400 | 500.00 | | — | Acme |
| 2 | system:GST_ATTRIBUTED_UNBILLED | 1230 | 50.00 | | — | Acme |
| 3 | system:CUSTOMER_PREPAYMENTS (price increase attributed) | 2400 | | 500.00 | GST (tax 50.00) | Acme |
| 4 | tax:GST.collected | 2200 | | 50.00 | GST | — |
| | **Total** | | **550.00** | **550.00** | | |

### 57b — Variant: variation, price reduced by 500.00 (2026-11-30), adjustment note

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (price reduction) | 2400 | 500.00 | | GST (tax −50.00) | Acme |
| 2 | tax:GST.collected | 2200 | 50.00 | | GST | — |
| 3 | system:CUSTOMER_PREPAYMENTS (consideration never to be received) | 2400 | | 500.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 50.00 | — | Acme |
| | **Total** | | **550.00** | **550.00** | | |

### 57c — Final tax invoice after 57a: varied price, no further GST (2026-12-15)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 11,550.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,500.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 450.00 | — | Acme |
| 5 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,550.00** | **17,550.00** | | |

### 57d — Final tax invoice after 57b: varied price, no further GST (2026-12-15)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 10,450.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 9,500.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 350.00 | — | Acme |
| 5 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **16,450.00** | **16,450.00** | | |

- **Check:** 57a 500.00 + 50.00 = 550.00 = 500.00 + 50.00 ✓ · 57b 500.00 + 50.00 = 550.00 = 500.00 + 50.00 ✓ · 57c 11,550.00 + 6,000.00 = 17,550.00 = 10,500.00 + 450.00 + 6,600.00 ✓ · 57d 10,450.00 + 6,000.00 = 16,450.00 = 9,500.00 + 350.00 + 6,600.00 ✓
- **Balances:** after 40a/40b + 57a: CUSTOMER_PREPAYMENTS Cr 6,000.00 (= net received, unchanged), GST_ATTRIBUTED_UNBILLED Dr 450.00, GST collected Cr 1,050.00 (= 10% of the varied 10,500.00); after 57c all contract balances 0.00, revenue 10,500.00. After 40a/40b + 57b: CUSTOMER_PREPAYMENTS Cr 6,000.00, unbilled Dr 350.00, GST collected Cr 950.00; after 57d all 0.00, revenue 9,500.00.
- **Subledger:** 57a/57b none (no AR line). 57c/57d as GP-045: invoice debit item 11,550.00 / 10,450.00 (= the tax invoice), credit item −6,600.00 allocated at once → open 4,950.00 / 3,850.00. The printed invoice shows the varied price, the fixed GST 1,050.00 / 950.00 (attributed + variation, GP-023a residual distribution), less 6,600.00 received, and no price change.
- **Documents:** 57b carries adjustment-note particulars (title, reason, decrease net 500.00 / GST 50.00 / gross 550.00, the attribution it adjusts, within the $75 threshold), as 45c and 44a/c. 57a is the variation document (no note needed for an increase).
- **Tax/BAS (accruals):** 57a (2026-11) G1 +550.00, 1A +50.00; 57b (2026-11) G1 −550.00, 1A −50.00 (default netted presentation, GP-029; `credit_note_bas = ato_adjustment` → line 2 of 57b and line 4 of 57a carry GST-ADJ, reported at 1B / 1A); 57c/57d (2026-12) none. A netted label below zero is presented by BAS preparation as a decreasing adjustment (G18/1B), never as a negative G1 (T-0204/T-0218).
- **Generalisation:** with N the contract net, T the attributed GST, Δ the signed change and δ the GST on |Δ| by the company rounding rule, 57a/57b post Δ and δ on these lines; afterwards the contract's net is N + Δ and its attributed GST T ± δ for receipts (limited by the varied total), the final invoice (GP-045 with the varied amounts; a further change agreed on the invoice date still posts 45b/c) and the cancellation (GP-044 with N and T varied). **No journal** when nothing is attributed (accruals before any receipt, or after the attributing receipt was reversed) or on the cash basis: the variation only changes the contract price, and the first receipt (GP-040a) or the cash-basis final invoice (GP-022) uses it.
- **Refused until researched:** a variation on a finalised or cancelled contract; a varied total (GST included) below the cash received (credit and refund of the difference); reversing the attributing receipt after a posted variation.

## GP-058 — `credit_note_bas = ato_adjustment`: adjustment lines coded GST-ADJ when the adjusted GST was reported in an earlier BAS period

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1202, 2026-11-30; RQ-0212, ADR-0124, T-0232 accounting review finding 4 / DL-1181)** · Phase: MVP · Source type: `ar.credit_note`, `ar.credit_note`, `ar.invoice`, `ar.prepayment` · Use cases: UC-04, UC-11 · Design: §3.6, §4.3
- **Why a new entry:** GP-029 offers the setting `credit_note_bas = ato_adjustment` (1B +20.00, G1 unchanged) and GP-041, GP-042, GP-044, GP-045 and GP-057 say that with it "the GST collected line(s) carry GST-ADJ", without a table. The code-driven BAS query reports a taxable base line as a sale (G1 and 1A) and an adjustment-coded tax line at 1B/1A, so coding only the GST collected line would report the decrease twice (G1 −, 1A − and 1B +), contrary to GP-029's "G1 unchanged". GP-058 fixes the coding: the **coded base line of the adjustment and its GST collected line both carry GST-ADJ** (the base line keeps its tax amount), as GP-007 and GP-026 code both lines. Accounts, amounts and parties are exactly those of the Approved tables; GP-058 supersedes nothing and changes no Approved entry; it makes their `ato_adjustment` sentences precise.
- **When it applies:** the company's `credit_note_bas` in force on the event date is `ato_adjustment`, the GST basis in force that day is **accruals**, and the adjusted GST was attributed **before the first day of the BAS period containing the event** (period from the BAS frequency in force that day: calendar month; quarter Jul–Sep, Oct–Dec, Jan–Mar, Apr–Jun; financial year 1 July – 30 June). The attributed date is the credit-noted invoice's entry date (GP-029) or the single-supply contract's attribution date (GP-040a). Otherwise — `net`, cash basis, or the same BAS period — the Approved tables apply unchanged (GP-029 "same BAS period: G1/1A net under both settings").
- **Scenario:** Demo Co reports GST **monthly** on the accruals basis with `credit_note_bas = ato_adjustment`. **58a:** GP-029 — INV-000123 posted 2026-11-05, CN-000007 ($200.00 + GST 20.00) issued 2027-01-20. **58b:** GP-044a — GP-040a attributed on 2026-11-10, cancelled with the refund agreed on 2026-12-05. **58c:** GP-045c — after GP-040a/b (2026-11-10/25), final invoice INV-000171 on 2026-12-15 with the price reduced to 9,500.00. **58d:** GP-057a — after GP-040a/b, the price increased to 10,500.00 by a variation agreed on 2026-12-03 (a later month than the attribution).

### 58a — Credit note in a later BAS period (GP-029, `ato_adjustment`)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | product:PROFESSIONAL_SERVICES.revenue | 4000 | 200.00 | | GST-ADJ (tax 20.00) | Acme |
| 2 | tax:GST.collected | 2200 | 20.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | 1200 | | 220.00 | — | Acme |
| | **Total** | | **220.00** | **220.00** | | |

### 58b — Cancellation with the refund agreed (GP-044a, `ato_adjustment`)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (supply cancelled) | 2400 | 10,000.00 | | GST-ADJ (tax 1,000.00) | Acme |
| 2 | tax:GST.collected | 2200 | 1,000.00 | | GST-ADJ | — |
| 3 | system:CUSTOMER_PREPAYMENTS (consideration never to be received) | 2400 | | 7,000.00 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 700.00 | — | Acme |
| 5 | system:AR_CONTROL (refund owed) | 1200 | | 3,300.00 | — | Acme |
| | **Total** | | **11,000.00** | **11,000.00** | | |

### 58c — Final invoice with a price reduction (GP-045c, `ato_adjustment`)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 10,450.00 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue (price reduction) | 4000 | 500.00 | | GST-ADJ (tax 50.00) | Acme |
| 4 | tax:GST.collected | 2200 | 50.00 | | GST-ADJ | — |
| 5 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.00 | — | Acme |
| 6 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.00 | — | Acme |
| 7 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,000.00** | **17,000.00** | | |

### 58d — Variation increasing the price (GP-057a, `ato_adjustment`)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (varied consideration not yet received) | 2400 | 500.00 | | — | Acme |
| 2 | system:GST_ATTRIBUTED_UNBILLED | 1230 | 50.00 | | — | Acme |
| 3 | system:CUSTOMER_PREPAYMENTS (price increase attributed) | 2400 | | 500.00 | GST-ADJ (tax 50.00) | Acme |
| 4 | tax:GST.collected | 2200 | | 50.00 | GST-ADJ | — |
| | **Total** | | **550.00** | **550.00** | | |

- **Check:** 58a 200.00 + 20.00 = 220.00 ✓ · 58b 10,000.00 + 1,000.00 = 11,000.00 = 7,000.00 + 700.00 + 3,300.00 ✓ · 58c 10,450.00 + 6,000.00 + 500.00 + 50.00 = 17,000.00 = 10,000.00 + 400.00 + 6,600.00 ✓ · 58d 500.00 + 50.00 = 550.00 ✓
- **The same coding** applies to the other adjustment documents of the Approved entries: GP-044c (line 1 GST-ADJ, tax = the unbilled GST; line 2 GST-ADJ), GP-044d (lines 1 and 2), GP-045b (lines 4 and 6, an increase), GP-057b (lines 1 and 2). Lines without a taxable code (uncoded contras, GST-free credit note lines) are unchanged.
- **Tax/BAS (accruals):** 58a (Jan 2027) 1B +20.00, G1 and 1A unchanged (GP-029). 58b (Dec 2026) 1B +1,000.00. 58c (Dec 2026) 1B +50.00. 58d (Dec 2026) 1A +50.00. G1 is unchanged by every GP-058 table; the worksheet carries the GST-inclusive amounts at G18 (decreases) / G7 (increases). 1A − 1B equals the `net` figures of the Approved entries in every case. BAS preparation (T-0218) moves nothing for these lines. **Same BAS period** (e.g. a quarterly lodger: 58b and 58c fall in Oct–Dec 2026 with GP-040a): the Approved tables (GST) apply. **Cash basis:** the Approved tables apply.

## GP-059 — `credit_note_bas = ato_adjustment`: credit note on the final invoice of a GP-040 single supply, dated by the contract's attribution (review name GP-058e)

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1255, 2026-12-06; RQ-0213, ADR-0124, T-0283 accounting review finding 7 / DL-1224)** · Phase: MVP · Source type: `ar.credit_note` · Use cases: UC-04, UC-11 · Design: §3.6, §4.3
- **Why a new entry:** GP-058 states that the attributed date of a credit note is the credited invoice's entry date. A GP-045 final invoice reports no new GST: the whole GST was attributed at GP-040a, often in an earlier BAS period. A credit note on that invoice in the invoice's month would be netted (G1 −, 1A −) although the GST it reduces was reported earlier, which is the presentation an `ato_adjustment` company opted out of. The T-0283 accounting review (finding 7) called this table "GP-058e"; it is a new entry because GP-058 is Approved and its tables may not be extended. GP-059 supersedes nothing and changes no Approved entry: accounts, amounts and parties are those of GP-005/GP-058a.
- **When it applies:** as GP-058, with this attributed date: for a credit note on an invoice that **finalises a single-supply contract whose GST was attributed** on the accruals basis (GP-045, the attribution in force: the first one, or its renewal after a reversed attributing receipt), the attributed date is the **earlier of the invoice's entry date and the contract's attribution date**. Every other credit note keeps the invoice's entry date (GP-058a). A GP-022a final invoice (cash basis, or nothing attributed) attributes its GST on its own date, so its entry date applies.
- **Scenario:** Demo Co reports GST **monthly** on the accruals basis with `credit_note_bas = ato_adjustment`. GP-040a attributed on 2026-11-10 (contract 10,000.00 + GST 1,000.00), GP-040b on 2026-11-25; GP-045a final invoice INV-000171 on 2026-12-15 at the full price; credit note CN-000012 on INV-000171 for 500.00 + GST 50.00 issued 2026-12-20 (same month as the invoice, a later month than the attribution).

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | product:PROFESSIONAL_SERVICES.revenue | 4000 | 500.00 | | GST-ADJ (tax 50.00) | Acme |
| 2 | tax:GST.collected | 2200 | 50.00 | | GST-ADJ | — |
| 3 | system:AR_CONTROL | 1200 | | 550.00 | — | Acme |
| | **Total** | | **550.00** | **550.00** | | |

- **Check:** 500.00 + 50.00 = 550.00 ✓
- **Subledger:** as GP-005: credit item −550.00 against INV-000171 (open 4,400.00 → 3,850.00).
- **Documents:** the credit note is an adjustment note (GP-005); it names INV-000171 and the contract's GST attribution of 2026-11-10 it adjusts.
- **Tax/BAS (accruals):** December 2026 1B +50.00, G1 and 1A unchanged; worksheet G18 550.00 (T-0299). Under `net`: G1 −550.00, 1A −50.00 (GP-005). 1A − 1B is identical. **Same BAS period** as the attribution (e.g. a quarterly lodger, Oct–Dec 2026): the GP-005 coding applies. **Cash basis:** GP-005 applies.

## GP-060 — GST of a contract variation measured as corrected GST minus the GST already attributed (refines GP-057 and GP-045b/c; their tables unchanged)

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1361, 2026-12-07; RQ-0222, ADR-0125 amendment A1, T-0232 accounting review finding 2 / DL-1181)** · Phase: MVP · Source type: `ar.prepayment`, `ar.prepayment`, `ar.invoice` · Use cases: UC-04 · Design: §4.3
- **Why a new entry:** GP-057's Generalisation computes the change's GST δ as the GST on |Δ| by the company rounding rule, and GP-045b/c post the GST of the change. Rounded change by change, the GST drifts: two +0.05 variations on 10,000.00 give 0.01 + 0.01 = 1,000.02, while the GST on the final consideration of 10,000.10 is 1,000.01. An adjustment for a change in consideration is the difference between the GST previously attributed and the GST on the corrected consideration (GST Act s 19-50/19-55, prior knowledge — the text was unreachable, RQ-0222), and ADR-0089 R11 requires the GST reported on a contract to equal the GST on its final consideration. GP-060 states the measure and adds the two tables the Approved entries do not show: a variation whose δ is 0.00 and the final invoice after it. Every Approved table keeps its figures (whole-dollar changes: round(1,050.00) − 1,000.00 = 50.00, round(950.00) − 1,000.00 = −50.00). GP-060 supersedes no entry.
- **Measure (replaces "δ the GST on |Δ|" in GP-057's Generalisation and the GST of the change in GP-045b/c):** with N + Δ the varied (or final) net and T the GST attributed on the contract so far (attribution plus posted variations), **δ = round(rate × (N + Δ)) − T** by the company rounding rule. δ has the sign of Δ or is 0.00; a change whose δ is 0.00 posts its coded CUSTOMER_PREPAYMENTS line with tax 0.00 and no GST lines, so G1 carries the change. On the final invoice the change line carries round(rate × final net) − T and the invoice's fixed GST is round(rate × final net).
- **Scenario:** after GP-040a/b (contract 10,000.00, 6,600.00 received, GST 1,000.00 attributed, 400.00 unbilled), Acme and Demo Co agree two small increases: **60a** on 2026-11-30 to 10,000.05 (round(1,000.005) = 1,000.01, δ 0.01) and **60b** on 2026-12-03 to 10,000.10 (round(1,000.010) = 1,000.01, δ 0.00). **60c:** INV-000171 is issued on 2026-12-15 at 10,000.10 with GST 1,000.01.

### 60a — First variation, price increased by 0.05 (2026-11-30)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (varied consideration not yet received) | 2400 | 0.05 | | — | Acme |
| 2 | system:GST_ATTRIBUTED_UNBILLED | 1230 | 0.01 | | — | Acme |
| 3 | system:CUSTOMER_PREPAYMENTS (price increase attributed) | 2400 | | 0.05 | GST (tax 0.01) | Acme |
| 4 | tax:GST.collected | 2200 | | 0.01 | GST | — |
| | **Total** | | **0.06** | **0.06** | | |

### 60b — Second variation, price increased by 0.05, corrected GST unchanged (2026-12-03)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:CUSTOMER_PREPAYMENTS (varied consideration not yet received) | 2400 | 0.05 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS (price increase attributed) | 2400 | | 0.05 | GST (tax 0.00) | Acme |
| | **Total** | | **0.05** | **0.05** | | |

### 60c — Final tax invoice at 10,000.10, GST 1,000.01 (2026-12-15)

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | system:AR_CONTROL (tax invoice) | 1200 | 11,000.11 | | — | Acme |
| 2 | system:CUSTOMER_PREPAYMENTS | 2400 | 6,000.00 | | — | Acme |
| 3 | product:PROFESSIONAL_SERVICES.revenue | 4000 | | 10,000.10 | — | Acme |
| 4 | system:GST_ATTRIBUTED_UNBILLED | 1230 | | 400.01 | — | Acme |
| 5 | system:AR_CONTROL (received before invoice) | 1200 | | 6,600.00 | — | Acme |
| | **Total** | | **17,000.11** | **17,000.11** | | |

- **Check:** 60a 0.05 + 0.01 = 0.06 = 0.05 + 0.01 ✓ · 60b 0.05 = 0.05 ✓ · 60c 11,000.11 + 6,000.00 = 17,000.11 = 10,000.10 + 400.01 + 6,600.00 ✓
- **Balances:** after 40a/40b + 60a + 60b: CUSTOMER_PREPAYMENTS Cr 6,000.00 (= net received), GST_ATTRIBUTED_UNBILLED Dr 400.01, GST collected Cr 1,000.01 (= round(10% × 10,000.10)); after 60c every contract balance is 0.00, revenue 10,000.10. Under the superseded per-change measure GST collected would have been 1,000.02.
- **Subledger:** 60a/60b none (no AR line). 60c as GP-045a: invoice debit item 11,000.11, credit item −6,600.00 allocated at once → open 4,400.11.
- **Tax/BAS (accruals):** 60a (2026-11) G1 +0.06, 1A +0.01; 60b (2026-12) G1 +0.05, 1A 0.00; 60c none. Under `credit_note_bas = ato_adjustment` a variation with δ ≠ 0.00 dated in a later BAS period than the attribution is coded as GP-058d; 60a is in the attribution's month and 60b has no GST line, so both keep GST.
- **Decreases** use the same measure with the GP-057b shape (e.g. 10,000.10 → 10,000.05: round(1,000.005) − 1,000.01 = 0.00, coded line only); the final-invoice change of GP-045b/c likewise (10,000.00 → 10,500.00 on the invoice date: round(1,050.00) − 1,000.00 = 50.00, the 45b figures).

## GP-061 — Stripe payout that failed after it was paid: the transfer to the bank undone, fees kept

- **Status: Approved (claude under the owner's standing accounting delegation, DL-0263, DL-1567, 2026-12-15; RQ-0248, ADR-0142)** · Phase: MVP · Source type: `payments.stripe.payout_failure` · Use cases: UC-03, UC-08 · Design: §3.3 (posted entries are never changed), §3.8 row 3, §5.7
- **Why a new entry:** Stripe documents that a payout can show `paid` and later turn `failed`; the funds then return to the Stripe balance by a `payout_failure` balance transaction and are paid out again by a later payout (RQ-0248 Q2). GP-027 both expensed the fees of the payout's charges and moved the net to the bank; only the transfer failed. A full reversal of GP-027 would un-record fees that were incurred, and the later payout credits Stripe clearing with the returned net only, so the fees would be lost for good (RQ-0248 Q3). Xero and QuickBooks Online likewise undo only the transfer between the Stripe account and the bank (RQ-0248 S7, unverified prior knowledge). GP-027 is unchanged and stays `posted`; GP-061 supersedes no entry.
- **Scenario:** the GP-027 payout of $1,351.32 (gross 1,375.00, fee 21.53, fee GST 2.15) was posted with arrival date 2026-11-17. On 2026-11-20 (UTC) Stripe reports it `failed` (`failure_code` `account_closed`) by the signed `payout.failed` webhook; its `payout_failure` balance transaction of +1,351.32 (fee 0.00) returns the money to the Stripe balance. The failure is an event of 2026-11-20: the entry is dated the UTC date of the `payout_failure` balance transaction, never before the payout's arrival date.

| # | Account | Ref | Debit | Credit | Tax code | Party |
|---|---|---|---:|---:|---|---|
| 1 | setting:stripe.clearing_account | 1120 | 1,351.32 | | — | — |
| 2 | bank:OPERATING | 1100 | | 1,351.32 | — | — |
| | **Total** | | **1,351.32** | **1,351.32** | | |

- **Check:** 1,351.32 = 1,351.32 ✓
- **Balances:** after GP-003 (Dr clearing 1,375.00), GP-027 and GP-061: bank 0.00, Stripe clearing Dr 1,351.32 (= the money back in the Stripe balance), fees 21.53 and GST paid 2.15 unchanged. The later payout that carries the `payout_failure` transaction (GP-027 shape, gross 1,351.32, no fee) credits clearing 1,351.32 → 0.00 and debits the bank 1,351.32.
- **Failed before it was posted:** if no GP-027 entry exists for the payout (it failed before `paid`, or its `payout.paid` was missed), GP-027 is posted first from its balance transactions (dated the arrival date) and GP-061 right after, in the same transaction, so the fees are expensed and the bank nets to 0.00.
- **Subledger:** none (no AR/AP line). The failure record (`app.stripe_payout_failure`: payout, failure code, failure balance transaction, entry) is unique per payout: a redelivery, the sibling event or the nightly sweep posts nothing more.
- **Tax/BAS:** none (a transfer of money; the fee GST of GP-027 is unaffected, GP-028 still applies).
- **Salesforce:** none.
- **Bank reconciliation:** if the bank shows the deposit and its return, the return line matches this entry; if it shows neither, the GP-027 and GP-061 bank lines cancel out (follow-up T-0436).
