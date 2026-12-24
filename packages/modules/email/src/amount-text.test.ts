/**
 * T-0489 security review I2 (DL-1757..): amounts in customer emails carry the currency code when it
 * is not AUD, so "$" never stands for another currency. AUD keeps "$" (as the invoice PDF prints).
 */
import { describe, expect, it } from 'vitest';
import { amountText } from './amount-text.ts';

describe('SS-PLAT-524 amounts in customer emails name a currency other than AUD [T-0489 review I2]', () => {
  it('SS-PLAT-524 AUD: "$1,375.00"; another currency: "1,375.00 USD", never "$"', () => {
    expect(amountText('1375.0000', 'AUD')).toBe('$1,375.00');
    expect(amountText('1375.0000', 'USD')).toBe('1,375.00 USD');
    expect(amountText('1375.0000', 'NZD')).toBe('1,375.00 NZD');
    expect(amountText('-20.5000', 'EUR')).toBe('-20.50 EUR');
    expect(amountText('0.0050', 'GBP')).toBe('0.01 GBP');
  });
});
