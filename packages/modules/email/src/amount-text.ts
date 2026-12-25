/**
 * An amount as customer emails write it (T-0489 security review I2): "$1,375.00" for AUD, as the
 * invoice PDF prints it, and "1,375.00 USD" for any other currency, so "$" never stands for another
 * currency. From the NUMERIC text (no floating point), rounded to cents like formatMoney.
 */
import { formatMoneyIn } from '@ledgerforce/documents';

/** The documents package's formatMoneyIn, so the email and the invoice write amounts alike (T-0501). */
export function amountText(amount: string, currency: string): string {
  return formatMoneyIn(amount, currency);
}
