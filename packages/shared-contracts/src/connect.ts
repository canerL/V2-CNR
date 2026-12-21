import { z } from "zod";
import { CurrencyCodeSchema } from "./money.js";

export const ErpProviderCodeSchema = z.enum([
  "korgun_soap",
  "logo_rest",
  "mikro_api",
  "nebim_v3",
]);
export type ErpProviderCode = z.infer<typeof ErpProviderCodeSchema>;

export const ErpPriceFieldMappingSchema = z.object({
  siteListField: z.string().min(1).max(32).default("Fiyat1"),
  siteSaleField: z.string().min(1).max(32).default("Fiyat2"),
  marketplaceListField: z.string().min(1).max(32).default("Fiyat5"),
  marketplaceSaleField: z.string().min(1).max(32).default("Fiyat6"),
  dealerField: z.string().min(1).max(32).default("Fiyat3"),
});
export type ErpPriceFieldMapping = z.infer<typeof ErpPriceFieldMappingSchema>;

export const SaveErpConnectionInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  label: z.string().min(2).max(120),
  accountCode: z.string().max(64).optional(),
  providerCode: ErpProviderCodeSchema.default("korgun_soap"),
  endpointUrl: z.string().url(),
  soapNamespace: z.string().min(1).max(128).default("KorgunWebServis"),
  cfAccessClientId: z.string().max(256).optional(),
  cfAccessClientSecret: z.string().max(256).optional(),
  locations: z.array(z.string().min(1).max(32)).default(["01"]),
  stockOperation: z.string().min(1).max(128).default("GetWeb_Full_info_Stk_in_MevDet"),
  catalogOperation: z.string().min(1).max(128).default("GetWeb_Full_info_Stk"),
  priceFieldMapping: ErpPriceFieldMappingSchema.default({
    siteListField: "Fiyat1",
    siteSaleField: "Fiyat2",
    marketplaceListField: "Fiyat5",
    marketplaceSaleField: "Fiyat6",
    dealerField: "Fiyat3",
  }),
  currency: CurrencyCodeSchema.default("TRY"),
  defaultVatRateBps: z.number().int().min(0).max(10000).default(1000),
  zeroStockMinCatalogCount: z.number().int().min(0).max(500000).default(100),
  protectZeroPrice: z.boolean().default(true),
  autoSyncEnabled: z.boolean().default(false),
  syncIntervalMinutes: z.number().int().min(5).max(1440).default(5),
});
export type SaveErpConnectionInput = z.infer<typeof SaveErpConnectionInputSchema>;

export interface ErpConnectionSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly label: string;
  readonly accountCode?: string;
  readonly providerCode: ErpProviderCode;
  readonly endpointMasked: string;
  readonly soapNamespace: string;
  readonly hasCfAccessSecret: boolean;
  readonly locations: readonly string[];
  readonly stockOperation: string;
  readonly catalogOperation: string;
  readonly priceFieldMapping: ErpPriceFieldMapping;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly defaultVatRateBps: number;
  readonly zeroStockMinCatalogCount: number;
  readonly protectZeroPrice: boolean;
  readonly isEnabled: boolean;
  readonly autoSyncEnabled: boolean;
  readonly syncIntervalMinutes: number;
  readonly lastSyncAt?: string;
  readonly lastSyncStatus?: string;
  readonly lastSyncMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ErpSkuStateRow {
  readonly connectionId: string;
  readonly barcode: string;
  readonly productCode: string;
  readonly productName: string;
  readonly colorCode: string;
  readonly colorName: string;
  readonly sizeCode: string;
  readonly sizeName: string;
  readonly stockQuantity: number;
  readonly siteListMinor: number;
  readonly siteSaleMinor: number;
  readonly marketplaceListMinor: number;
  readonly marketplaceSaleMinor: number;
  readonly dealerMinor: number;
  readonly vatRateBps: number;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly payloadHash: string;
  readonly isActive: boolean;
  readonly lastSyncedAt: string;
}

export interface ErpSyncLogRow {
  readonly id: string;
  readonly connectionId: string;
  readonly triggerSource: "manual" | "cron";
  readonly status: "success" | "partial" | "skipped" | "error";
  readonly fetchedRows: number;
  readonly changedRows: number;
  readonly zeroedRows: number;
  readonly errorCount: number;
  readonly durationMs: number;
  readonly message: string;
  readonly createdAt: string;
}

export interface ErpSyncErrorRow {
  readonly id: string;
  readonly connectionId: string;
  readonly barcode?: string;
  readonly stage: string;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly createdAt: string;
}

export interface ConnectOverviewStats {
  readonly connectionCount: number;
  readonly activeConnectionId?: string;
  readonly totalSkus: number;
  readonly inStockSkus: number;
  readonly outOfStockSkus: number;
  readonly totalStockQuantity: number;
  readonly pendingOutboxCount: number;
  readonly recentErrorCount: number;
  readonly lastSync?: ErpSyncLogRow;
}

export interface ErpModelVariantRow {
  readonly barcode: string;
  readonly sizeCode: string;
  readonly sizeName: string;
  readonly stockQuantity: number;
  readonly siteListMinor: number;
  readonly siteSaleMinor: number;
  readonly marketplaceListMinor: number;
  readonly marketplaceSaleMinor: number;
  readonly dealerMinor: number;
  readonly lastSyncedAt: string;
}

export interface ErpGroupedModelRow {
  readonly groupKey: string;
  readonly connectionId: string;
  readonly productCode: string;
  readonly productName: string;
  readonly colorCode: string;
  readonly colorName: string;
  readonly totalStock: number;
  readonly variantCount: number;
  readonly inStockVariantCount: number;
  readonly siteListMinor: number;
  readonly siteSaleMinor: number;
  readonly marketplaceListMinor: number;
  readonly marketplaceSaleMinor: number;
  readonly dealerMinor: number;
  readonly vatRateBps: number;
  readonly currency: "TRY" | "USD" | "EUR" | "GBP";
  readonly lastSyncedAt: string;
  readonly variants: readonly ErpModelVariantRow[];
}
