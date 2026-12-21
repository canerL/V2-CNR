import type { CurrencyCode, OrderStatus } from "@omni-commerce/shared-contracts";

const CURRENCY_LOCALE: Record<CurrencyCode, string> = {
  TRY: "tr-TR",
  USD: "en-US",
  EUR: "de-DE",
  GBP: "en-GB",
};

/**
 * Rule 8: Formats integer minor units (e.g. 12990 -> 129,90 ₺) without float drift.
 */
export function formatMinorMoney(amountMinor: number, currency: CurrencyCode): string {
  const isNegative = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const major = Math.floor(abs / 100);
  const minor = abs % 100;
  const normalized = Number(`${isNegative ? "-" : ""}${major}.${String(minor).padStart(2, "0")}`);
  return new Intl.NumberFormat(CURRENCY_LOCALE[currency], {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(normalized);
}

export function formatTaxRate(taxRateBps: number): string {
  const percent = taxRateBps / 100;
  return `%${Number.isInteger(percent) ? percent : percent.toFixed(2)}`;
}

export function getOrderStatusLabel(status: OrderStatus): string {
  const labels: Record<OrderStatus, string> = {
    created: "Yeni",
    paid: "Ödendi",
    preparing: "Hazırlanıyor",
    shipped: "Kargoda",
    delivered: "Teslim Edildi",
    cancelled: "İptal",
    returned: "İade",
  };
  return labels[status];
}

export function getOrderStatusBadgeClass(status: OrderStatus): string {
  switch (status) {
    case "delivered":
    case "paid":
      return "badge badge-success";
    case "created":
    case "preparing":
    case "shipped":
      return "badge badge-warning";
    case "cancelled":
    case "returned":
      return "badge badge-danger";
  }
}
