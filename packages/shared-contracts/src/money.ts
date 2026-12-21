import { z } from "zod";

/**
 * Rule 8: Never use floating-point arithmetic for currency or tax.
 * - amountMinor: integer in minor units (e.g. 12990 = 129.90 TRY).
 * - taxRateBps: basis points (e.g. 2000 = 20.00% VAT, 1000 = 10.00% VAT).
 */
export const CurrencyCodeSchema = z.enum(["TRY", "USD", "EUR", "GBP"]);
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

export const MoneySchema = z.object({
  amountMinor: z.number().int(),
  currency: CurrencyCodeSchema,
});
export type Money = z.infer<typeof MoneySchema>;

export const TaxedMoneySchema = MoneySchema.extend({
  taxRateBps: z.number().int().min(0).max(10000),
  taxIncluded: z.boolean(),
});
export type TaxedMoney = z.infer<typeof TaxedMoneySchema>;

export function addMoney(a: Money, b: Money): Money {
  if (a.currency !== b.currency) {
    throw new Error(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
  return {
    amountMinor: a.amountMinor + b.amountMinor,
    currency: a.currency,
  };
}

export function multiplyMoney(money: Money, quantity: number): Money {
  if (!Number.isInteger(quantity)) {
    throw new Error(`Quantity must be an integer, received ${quantity}`);
  }
  return {
    amountMinor: money.amountMinor * quantity,
    currency: money.currency,
  };
}

export function calculateTaxMinor(amountMinor: number, taxRateBps: number, taxIncluded: boolean): number {
  if (taxIncluded) {
    return Math.round((amountMinor * taxRateBps) / (10000 + taxRateBps));
  }
  return Math.round((amountMinor * taxRateBps) / 10000);
}
