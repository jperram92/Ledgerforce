-- SUPERSEDED by packages/modules/tax/src/release-check-t0510.ts and its operator runner
-- release-check-t0510-cli.ts (DL-1789, T-0510 accounting review 1 M1). DO NOT USE: run without a
-- tenant it returns no rows as if nothing were affected; it gives no GST amount or direction; and
-- a row without a lodgement is not "fine" (the BAS may have been lodged with the ATO). Kept, not
-- deleted (AGENTS.md directive 6).
--
-- T-0510 (DL-1778): BAS periods that LedgerForce may have prepared with a wrong cash-basis figure
-- before the fix of 2026-12-25, because a reversed allocation of cash was counted as more cash
-- moved (packages/modules/tax/src/bas.ts took abs() of the base releases).
--
-- One row per reversed allocation in which one side is a cash settlement (receipt, refund, Stripe
-- charge, supplier payment) on a day when the company was on the cash basis. The error falls in the
-- BAS period that contains `reversed_on`: a reversal in the same period as its allocation counted
-- the document twice instead of not at all; a reversal in a later period counted it again instead
-- of taking it back. `lodgement_id` names a recorded lodgement of that period, if any: that BAS was
-- prepared with the error and the difference must be corrected with the ATO (a later BAS or a
-- revision). Without a lodgement, preparing the period again gives the right figure.
--
-- Read-only. Run as lf_app with app.tenant_id set (RLS), or as an operator per tenant.
SELECT a.company_id,
       a.id                AS reversal_allocation_id,
       a.reversal_of_id    AS allocation_id,
       o.allocation_date   AS allocated_on,
       a.allocation_date   AS reversed_on,
       ef.source_type      AS from_source_type,
       ef.entry_no         AS from_entry_no,
       et.source_type      AS to_source_type,
       et.entry_no         AS to_entry_no,
       -a.to_base_amount   AS base_amount_reversed,
       l.id                AS lodgement_id,
       l.period_from,
       l.period_to,
       l.lodged_on
  FROM app.allocation a
  JOIN app.allocation o       ON o.tenant_id = a.tenant_id AND o.id = a.reversal_of_id
  JOIN app.subledger_entry sf ON sf.tenant_id = a.tenant_id AND sf.id = a.from_entry_id
  JOIN app.journal_entry ef   ON ef.tenant_id = a.tenant_id AND ef.id = sf.entry_id
  JOIN app.subledger_entry st ON st.tenant_id = a.tenant_id AND st.id = a.to_entry_id
  JOIN app.journal_entry et   ON et.tenant_id = a.tenant_id AND et.id = st.entry_id
  LEFT JOIN app.bas_lodgement l
         ON l.tenant_id = a.tenant_id AND l.company_id = a.company_id
        AND a.allocation_date BETWEEN l.period_from AND l.period_to
 WHERE a.reversal_of_id IS NOT NULL
   AND (ef.source_type IN ('ar_receipt', 'ar_refund', 'payments_stripe_charge', 'ap_payment')
     OR et.source_type IN ('ar_receipt', 'ar_refund', 'payments_stripe_charge', 'ap_payment'))
   AND (SELECT ts.gst_basis FROM app.tax_settings ts
         WHERE ts.tenant_id = a.tenant_id AND ts.company_id = a.company_id
           AND ts.effective_from <= a.allocation_date
         ORDER BY ts.effective_from DESC LIMIT 1) = 'cash'
 ORDER BY a.company_id, a.allocation_date, a.id;
