/**
 * An amount as customer emails write it (T-0489 security review I2): "$1,375.00" for AUD, as the
 * invoice PDF prints it, and "1,375.00 USD" for any other currency, so "$" never stands for another
 * currency. From the NUMERIC text (no floating point), rounded to cents like formatMoney.
 */
import { formatMoney } from '@ledgerforce/documents';

export function amountText(amount: string, currency: string): string {
  const aud = formatMoney(amount);
  return currency === 'AUD' ? aud : `${aud.replace('$', '')} ${currency}`;
}
