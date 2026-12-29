# T-0534 AC-1: money received or paid without an invoice, and the BAS

> This is an AI accounting review, not a registered practitioner. It holds no TPB registration
> or professional indemnity insurance and cannot sign or lodge anything. It provides technical
> findings, not professional certification. The owner chose this approach instead of paid
> external review in the preserved source lineage (872c4fa, source DL-0248).

Commit ec96bce3 (origin/main). Reviewer: Claude, the same provider as the builder. Date: 2026-12-28 (UTC). I found no T-0534 card on the remote, so I answered the question as you wrote it.

## Recommendation

1. **Release condition:** a list on the BAS page of customer money not matched to an invoice, saying what to do (section 3). Without it, GST can be a period late, and nothing says so.
2. **Release condition, a separate gap found here:** the web app has no screen that records a customer receipt, and its bank screen cannot set a tax code (section 1). A deposit or sale entered from a statement line therefore never reaches the BAS.
3. **Known limit:** the full deposit, prepayment and single-supply feature.
4. **Known limit:** a supplier paid without a bill.

## 1. What happens today

**The entry.** For 1,100.00 the receipt posts Dr 1010 bank 1,100.00 / Cr 1200 trade debtors 1,100.00, with the customer and no tax code. Stripe uses its clearing account instead of the bank. The BAS query reads only lines with a tax code, so the receipt itself never counts.

**The BAS.** I ran this with monthly BASs, receipts in November and invoices of 1,000.00 plus 100.00 GST. Figures are G1 / 1A.

| Case | Basis | November | December | Shown on the BAS page |
|---|---|---|---|---|
| Deposit 15 Nov, unallocated; November recorded as lodged; invoice and allocation 12 Dec | Accruals | 0 / 0 | 1,100 / 100 | Nothing in either month |
| The same | Cash | 0 / 0 | 1,100 / 100 | Nothing in either month |
| Paid 2,200 on a 1,100 invoice (source type Stripe); the rest allocated to a December invoice | Both | 1,100 / 100 | 1,100 / 100 | Nothing |
| October invoice paid 20 Nov, unallocated; November recorded as lodged; then allocated, dated 20 Nov | Accruals | 0 / 0 | 0 / 0 | Nothing; right, the GST is in October |
| The same | Cash | Lodged 0 / 0, now shows 1,100 / 100 | **0 / 0** | No warning; only 100.00 in "Difference not explained" for November |
| The same, allocated dated 12 Dec | Cash | 0 / 0 | 1,100 / 100 | No warning; 100.00 in the same line for December |
| Invoice dated the receipt day and allocated | Both | 1,100 / 100 | Not run | Right |

- In the fifth row the GST is in no lodged BAS. It is also the likely path: the allocation form fills in the receipt date (`ReceiptsPage.tsx`, `useState(receipt.receipt_date)`). T-0465, already a release condition, covers it if its comparison includes allocations. Its addition from T-0510 says so.
- For a deposit, the form's date is refused because it is before the invoice. The user then picks a later date.
- The page's cash-basis note asks the user to check unpaid and part-paid invoices. It does not mention unallocated receipts.

**What a person can do in the app**
- **By hand:** `POST /ar/receipts` exists, but no web page calls it, on ec96bce3 or on the working branch. The Receipts page only allocates. "By hand" today means the API.
- **From a statement line:** the page sends an account and an amount, and no tax code (`transactionInput` in `bank-logic.ts`). The API accepts a tax code. Money entered this way against sales or prepayments is in no BAS, on either basis.
- **Stripe:** the link charges the amount owed. An unallocated amount arises when the invoice was already paid, reduced or voided before the payment arrived. The surplus stays unallocated.

## 2. What the law asks

| Situation | Accruals | Cash |
|---|---|---|
| Part payment for one supply at a known price | GST on the **whole** price, in the period of the first payment or the invoice, whichever is first (s 29-5(1)) | GST on the amount received, in that period (s 29-5(2)) |
| Progressive or periodic supply (Div 156) | GST per part, on its payment or invoice | On the amount received |
| Price not yet known | To the extent received, under ATO determinations (instrument not confirmed) | On the amount received |
| Genuine security deposit (Div 99) | Nothing until forfeited or applied | The same |
| Payment of an invoice already issued | Already counted with the invoice | When received |
| GST-free or input-taxed supply | No GST; still a sale at G1 | The same |
| Plain overpayment or payment by mistake | See below | See below |

- **Overpayment.** My reading: an amount paid by mistake, which must be returned, is not paid for a supply. It becomes consideration when it is applied to a supply, or when both sides agree it pays for one. I found no ATO text that says this directly, so treat it as inference.
- **Kept money.** Money paid under a contract can be consideration even if the service is never used (Qantas). A forfeited deposit is consideration (Reliance Carpet).
- **Which ruling.** The general attribution ruling is GSTR 2000/29. GSTR 2000/28 is about land sold under a standard land contract. Deposits are in GSTR 2006/2.

**What the app cannot know:** whether the money pays for an identified supply or is a mistake; whether that supply is taxable; one supply or progressive; the full price; whether a deposit is genuine security; whether the customer agreed to keep a credit. A list that asks is therefore right, and an automatic GST posting is not.

## 3. Harm, likelihood and remedy

**Harm**
- Deposit of 3,300.00 on an 11,000.00 job: GST is late by 300.00 on cash or for progressive work, and by **1,000.00** on accruals for a single supply.
- Usually the GST is late, not lost: the later invoice brings it in. It stays missing if no invoice follows, if the cash allocation is dated in a lodged period, or if the money was entered from a statement line.
- ATO extracts say a small error can often be corrected on a later BAS: for turnover under $20 million, within 18 months and $12,500. Larger or older errors mean revising the BAS and possible interest.

**Likelihood in the first month:** my judgement, no data. High for trades, projects and events, where deposits are normal. Low for businesses that invoice first. Unmatched receipts at a period end are common everywhere, and on the cash basis each one for a taxable sale is missing GST.

**Smallest right remedy: a list, not a refusal**
- **Heading:** "Customer payments not matched to an invoice".
- **What it lists:** each receipt dated on or before the period end, with the amount not allocated **by allocations dated on or before the period end**. Do not use today's balance: the deposit would vanish from November once December's invoice is allocated. Reduce it for refunds in the same way. Show date, number, customer, amount and total.
- **When:** in every period while an amount remains, with those received in this period first. Keep the list in the snapshot when the BAS is recorded.
- **Text, both bases:** "GST on these payments is not in this BAS unless the invoice they pay is already counted. Before you lodge, check each one:"
  1. "It pays an invoice: allocate it, dated the day you received it."
  2. "It is a deposit or payment in advance for a sale with GST: issue the invoice dated no later than the day you received the money, then allocate it. On the accruals basis, if it is one job at an agreed price, invoice the whole price: GST on all of it is due now."
  3. "The customer paid too much or by mistake, or it is a security deposit you must give back: no GST now. Refund it, or allocate it when you both agree what it pays for."
  4. "Not sure: ask your registered tax or BAS agent."
- **If the BAS is already recorded,** replace steps 1 and 2 with: "This BAS is recorded as lodged. Ask your agent whether to correct it on a later BAS." Dating an allocation or invoice back would change a lodged period.
- **Receipts page:** link to it from the list, and add one line there with the same advice.
- **Tests:** the first and fifth rows of the table in section 1, on both bases, plus a partly allocated receipt and a refunded overpayment.

Step 2 was run and gives the right BAS on both bases. Check that a user can choose the issue date when invoices come from Salesforce; I did not.

**For the second release condition:** add a page that records a receipt (the API exists), and either a tax code on the bank transaction page or a plain note there: "This entry has no GST code, so it will not be in your BAS. Record customer payments as receipts and supplier costs as bills."

**Later (known limit):** the functions for GP-020, GP-022 and GP-040, with the user naming the type of supply. Suggested release-note text: "LedgerForce does not yet record deposits and payments in advance as such. Issue an invoice for them on the day you receive the money."

## 4. A supplier paid without a bill

- **Payment batches do not allow it.** They pay approved bills at what is owed, and confirmation refuses a payment above that. A journal to trade creditors is refused (`CONTROL_ACCOUNT`, tried).
- **Through a statement line** it can be entered against an expense account, without GST: G11 and 1B stay 0.00 (tried on both bases). With a tax code, which today needs the API or a journal, it counts at once: G11 1,100.00 and 1B 100.00 on both.
- **Law (s 29-10):** the credit belongs to the period of payment or invoice, but only once a tax invoice is held when the return is lodged. Not claiming it without a bill is the safe side. The credit can be claimed later, within four years.
- **Harm:** the business pays GST a little early; the ATO is not underpaid. The real risk is double counting. When the bill arrives and is entered too, the cost is recorded twice and the bill can be paid twice.
- **Verdict:** known limit. Text: "Enter the bill before you record its payment. If you entered the payment from the bank statement, do not enter the bill as well."

## Sources

Read directly by an earlier research record in this repository, not by me (RQ-0134, RQ-0171, opened 2026-11-10):
- [GST Act, 1 January 2026 compilation, volume 1](https://www.legislation.gov.au/C2004A00446/2026-01-01/2026-01-01/text/original/pdf/1) (s 29-5, s 99-5) and [volume 2](https://www.legislation.gov.au/C2004A00446/2026-01-01/2026-01-01/text/original/pdf/2) (s 156-5)

Search extracts only; I opened none of these pages (retrieved 2026-12-28 UTC):
- [Section 29-5, AustLII](https://classic.austlii.edu.au/au/legis/cth/consol_act/antsasta1999402/s29.5.html) and [section 29-10, AustLII](https://www.austlii.edu.au/cgi-bin/viewdoc/au/legis/cth/consol_act/antsasta1999402/s29.10.html)
- [GSTR 2000/29](https://www.ato.gov.au/law/view/document?DocID=GST%2FGSTR200029%2FNAT%2FATO%2F00001), attribution in general
- [GSTR 2000/28](https://www.ato.gov.au/law/view/pdf?DocID=GST%2FGSTR200028%2FNAT%2FATO%2F00001&filename=law%2Fview%2Fpdf%2Fpbr%2Fgstr2000-028c3.pdf&PiT=20111209000001): title, with the subject taken from its [draft](https://www7.austlii.edu.au/au/other/rulings/ato/ATODGSTR/2000/gstr2000-d010/gstr2000-d010.html)
- [GSTR 2006/2](https://www.ato.gov.au/law/view/document?LocID=%22GST%2FGSTR20062%2FNAT%2FATO%22&PiT=20210812000001), deposits; current status not confirmed
- [ATO private ruling on Division 99 deposits](https://www.ato.gov.au/law/view/sgif/ev/1011792288728-2.jpg): a part payment is not a security deposit
- [Qantas, High Court summary](https://www.hcourt.gov.au/sites/default/files/assets/publications/judgment-summaries/2012/hca41-2012-10-02.pdf) and [Reliance Carpet, ATO impact statement](https://www.ato.gov.au/law/view/document?LocID=%22LIT/ICD/M163/2007%22&PiT=20210203000001)
- [LI 2023/32, correcting GST errors](https://www.ato.gov.au/law/view/print?DocID=OPS%2FLI202332%2F00001&PiT=99991231235958) and [ATO ID 2008/16, four-year limit](https://www.ato.gov.au/law/view/document?docid=AID%2FAID200816%2F00001)
- Xero, from user forums and partner guides: a [prepayment](https://evolutionplatform.poolwerx.com.au/support/solutions/articles/13000109082-xero-record-a-prepayment) can carry GST when received; [users note](https://productideas.xero.com/forums/967115-invoices-quotes/suggestions/47719241-customer-payments-payments-on-account-instead-o) that an overpayment does not. This is the same split as here, and there too the user chooses.

Could not open: legislation.gov.au and austlii.edu.au (outside this session's network). I did not try www.ato.gov.au again (it refuses direct fetches).

## Run and not verified

- Probe: 10 tests at module level, all passed; `/tmp/claude-0/s/154804194945/scratchpad/agent-a6bbe5453923f027b/zz-t534.db.test.ts`. A first run failed because its lodgement dates were after today; I moved it back one month.
- The screens were read in code, not opened in a browser. The Stripe case used the receipt function with the Stripe source type, not a webhook. A refund of an unallocated receipt was not run.
- Nothing was committed and the worktree is removed.
