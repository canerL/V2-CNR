import type {
  AdapterResult,
  CanonicalInvoice,
  CanonicalOrder,
  CanonicalProduct,
  ChannelCategory,
  TenantId,
} from "./models.js";
import type { TaxedMoney } from "./money.js";

export interface MaskedLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface AdapterContext {
  readonly tenantId: TenantId;
  readonly channelConnectionId: string;
  readonly correlationId: string;
  readonly credentials: Readonly<Record<string, string>>;
  readonly logger: MaskedLogger;
}

export interface StockUpdateItem {
  readonly sku: string;
  readonly externalVariantId?: string;
  readonly quantity: number;
}

export interface PriceUpdateItem {
  readonly sku: string;
  readonly externalVariantId?: string;
  readonly price: TaxedMoney;
  readonly listPrice?: TaxedMoney;
}

export interface OrderQueryFilter {
  readonly updatedSinceIso: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface PaginatedResult<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
}

/**
 * Rule 2: Every e-commerce platform (T-Soft, Shopify, WooCommerce, etc.)
 * and every marketplace implements this exact contract.
 */
export interface IChannelAdapter {
  readonly providerCode: string;
  readonly category: Extract<ChannelCategory, "ecommerce" | "marketplace">;

  healthCheck(ctx: AdapterContext): Promise<AdapterResult<{ readonly connected: boolean }>>;

  fetchOrders(
    ctx: AdapterContext,
    filter: OrderQueryFilter,
  ): Promise<AdapterResult<PaginatedResult<CanonicalOrder>>>;

  pushProducts(
    ctx: AdapterContext,
    products: readonly CanonicalProduct[],
  ): Promise<AdapterResult<{ readonly acceptedCount: number }>>;

  updateStocks(
    ctx: AdapterContext,
    items: readonly StockUpdateItem[],
  ): Promise<AdapterResult<{ readonly updatedCount: number }>>;

  updatePrices(
    ctx: AdapterContext,
    items: readonly PriceUpdateItem[],
  ): Promise<AdapterResult<{ readonly updatedCount: number }>>;

  acknowledgeShipment(
    ctx: AdapterContext,
    input: {
      readonly externalOrderId: string;
      readonly cargoProviderCode: string;
      readonly trackingNumber: string;
    },
  ): Promise<AdapterResult<{ readonly acknowledged: boolean }>>;
}

/**
 * Rule 2: Every accounting/ERP or e-Invoice system implements this exact contract.
 */
export interface IAccountingAdapter {
  readonly providerCode: string;
  readonly category: Extract<ChannelCategory, "accounting">;

  healthCheck(ctx: AdapterContext): Promise<AdapterResult<{ readonly connected: boolean }>>;

  syncCustomer(
    ctx: AdapterContext,
    order: CanonicalOrder,
  ): Promise<AdapterResult<{ readonly externalCustomerId: string }>>;

  createInvoice(
    ctx: AdapterContext,
    order: CanonicalOrder,
    idempotencyKey: string,
  ): Promise<AdapterResult<CanonicalInvoice>>;

  getInvoicePdfUrl(
    ctx: AdapterContext,
    invoiceUuid: string,
  ): Promise<AdapterResult<{ readonly pdfUrl: string }>>;
}
