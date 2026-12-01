---
id: RQ-0210
title: Cash-basis single-supply receipt whose remaining GST equals (or exceeds) the amount received - the LINE_SIDE counterexample
status: answered
opened: 2026-11-30
resolved: 2026-11-30
opened_by: claude
linked_tasks: [T-0291, T-0249, T-0203, T-0294]
linked_adrs: [ADR-0089]
superseded_by:
---

# RQ-0210 — Cash-basis completing receipt that is all GST residue

## Question

The SS-PLAT-217 property (T-0249) found, with seed -1579472913, the counterexample
`[5n,[834,1],1000,0,0,0]` (DL-1182): a cash-basis contract of 0.05 net, GST 0.01 under the
total invoice rule (0.005 half-up), total 0.06, paid 0.05 then 0.01. `recordSingleSupplyReceipt`
refuses the second receipt with `LINE_SIDE`.

- **Q1** What is the root cause?
- **Q2** What should the second receipt post, without changing an Approved golden and without
  weakening the property test (DL-1182)?
- **Q3** What does each candidate do to the ledger and to the cash-basis BAS?

## Sources

1. GP-020 (Approved, DL-0256): cash basis receipt = Dr bank / Cr CUSTOMER_PREPAYMENTS coded with
   the GST code and the GST part as its tax amount / Cr GST collected.
2. GP-022 (Approved): final invoice + application removing the GST already reported.
3. GP-023a/b (Approved): total invoice rule and per-line rounding.
4. `packages/modules/ar/src/single-supply.ts` (T-0203 AC-8, review MINOR-2): "the receipt that
   brings receipts to the contract total takes the remaining GST".
5. `packages/ledger/src/posting-command.ts` `checkLine` and `posting-engine.ts` `checkBuilt`:
   every line has exactly one side > 0 (`LINE_SIDE`) — a ledger invariant, never weakened.
6. `packages/modules/tax/src/bas.ts` `basLabels`: on the cash basis G1/1A come from coded lines
   on non-tax accounts; entries with AR/AP subledger items count by the share settled by
   `ar_receipt`/`ar_refund`/`payments_stripe_charge`/`ap_payment` entries; the single-supply
   receipt (`ar_prepayment`, no subledger item) counts whole; a final invoice settled by the
   prepayment application (not a cash settlement) and the application count zero.
7. RQ-0184 addendum A (DL-0906): the same family of residue in GP-044c, where no coded line can
   carry a GST-only residue; that case is refused by name.
8. GST Act 1999 s 29-5 (cash basis: GST attributable to the extent consideration is received)
   and the ATO rounding guidance behind GP-023 — **not reachable from the build environment in
   this session** (legislation.gov.au, ato.gov.au); relied on only as already recorded in
   RQ-0095/RQ-0096, not re-read.

## Findings

**Q1 — root cause.** For a non-completing receipt the GST part is `gross × rate / (1 + rate)`
rounded (0.05 → 0.0045 → 0.00). The completing receipt takes `wholeTax − receivedTax`
(0.01 − 0.00 = 0.01). Its gross is 0.01, so net = 0.00 and the cash branch builds GP-020 line 2
as `credit: 0.0000` with tax 0.01 — refused `LINE_SIDE` by the engine. The accruals branch
already drops zero lines through `signed()` and is not affected; only the cash branch writes the
coded line unconditionally. With up to four receipts the residue can also exceed the last
receipt (net < 0), which would be refused in the same way.

**Q2/Q3 — candidates.**

| Option | Receipt 2 posts | Ledger GST | Cash BAS for the contract | Property / goldens |
|---|---|---|---|---|
| A. Omit the zero line | Dr bank 0.01 / Cr GST 0.01 (uncoded) | 0.01 | G1 0.05, 1A 0.00 (the uncoded GST line is invisible to BAS) | passes; GP-020 shape broken (no coded line); net < 0 still refused |
| B. Refuse by name | nothing | — | — | the property records receipts unconditionally, so it fails; changing it is weakening (DL-1182) |
| C. Take the GST on the receipt's own amount when the remaining GST would leave no positive net | Dr bank 0.01 / Cr CUSTOMER_PREPAYMENTS 0.01 coded (tax 0.00) | 0.01 (final invoice 0.01; application removes 0.00) | G1 0.06, 1A 0.00 | passes; GP-020 shape kept; covers net < 0 too |
| D. Allow a zero-amount coded line in the engine | as GP-020 with a 0.00 line | 0.01 | G1 0.06, 1A 0.01 | weakens a ledger invariant — rejected outright |

Option C keeps every Approved golden's shape (the receipt is an ordinary GP-020 part-payment
whose GST is the GST on its own amount, exactly as for every non-completing receipt), keeps the
liability, AR and ledger-GST invariants, and reports the whole consideration in G1. The GST cent
moves to the final invoice (GP-022 removes only the GST the receipts carried), so the ledger is
right. The cash-basis BAS cannot see that cent because the final invoice is settled by the
prepayment application, which is not a cash settlement (source 6): 1A is one cent below the
ledger for such a contract. No option that keeps the engine invariant can make a 0.01 receipt
carry 0.01 of GST on a coded line; it is a rounding-only residue (0.06 / 11 = 0.0055) of at most
one cent per receipt in the pathological case where the last receipt is no larger than the
residue.

## Conclusion

Adopt option C (DL-1190): on the cash basis the completing receipt takes the remaining GST only
when that leaves a net above zero; otherwise it takes the GST on its own amount. Accruals are
unchanged. The cash-basis BAS residue (1A below the ledger by the GST-only residue, ≤ 0.01 in the
counterexample) is recorded (DL-1191) and carded as T-0294 (report the unreceipted GST of a
prepaid contract on the final invoice's BAS, or flag it in BAS preparation). No golden changes.
