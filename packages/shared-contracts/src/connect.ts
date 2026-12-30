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
  readonly lastMovementAt?: string | null;
  readonly lastMovementSource?: string | null;
}

export interface ErpSyncLogRow {
  readonly id: string;
  readonly connectionId: string;
  readonly triggerSource: "manual" | "cron" | "outbox_cron" | "outbox_manual";
  readonly status: "success" | "partial" | "skipped" | "error";
  readonly fetchedRows: number;
  readonly changedRows: number;
  readonly zeroedRows: number;
  readonly errorCount: number;
  readonly durationMs: number;
  readonly message: string;
  readonly createdAt: string;
}

export interface OutboxDrainResult {
  readonly processed: number;
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
  readonly zeroed: number;
  readonly superseded: number;
  readonly remainingPending: number;
  readonly durationMs: number;
  readonly message: string;
}

export interface OutboxClearResult {
  readonly clearedCount: number;
  readonly message: string;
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
  readonly lastMovementAt?: string | null;
  readonly lastMovementSource?: string | null;
}

export interface VariantLastMovementInfo {
  readonly barcode: string;
  readonly lastMovementAt: string | null;
  readonly source: "erp_stock_in" | "erp" | "storefront" | "none";
  readonly debug?: string | undefined;
}

export const FetchLastMovementsInputSchema = z.object({
  connectionId: z.string().min(1).max(64),
  barcodes: z.array(z.string().min(1).max(64)).min(1).max(60),
  storefrontConnectionId: z.string().max(64).optional(),
});
export type FetchLastMovementsInput = z.infer<typeof FetchLastMovementsInputSchema>;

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
  readonly customTitle?: string;
  readonly hasImages: boolean;
  readonly imageCount: number;
  readonly coverImageUrl?: string;
  readonly isPublished: boolean;
  readonly dealerActive: boolean;
  readonly marketplaceActive: boolean;
  readonly primaryCategoryName?: string;
  readonly categoryCount: number;
  readonly externalProductId?: string;
  readonly externalProductCode?: string;
  readonly seoSlug?: string;
}

export interface MarketplaceChannelToggleResult {
  readonly channelId: string;
  readonly provider: "trendyol" | "hepsiburada" | "n11";
  readonly label: string;
  readonly ok: boolean;
  readonly status: number;
  readonly message: string;
  readonly batchId?: string;
}

export interface MarketplaceToggleActiveResponse {
  readonly groupKey: string;
  readonly marketplaceActive: boolean;
  readonly variantCount: number;
  readonly results: readonly MarketplaceChannelToggleResult[];
  readonly message: string;
}

export const CatalogImageItemSchema = z.object({
  id: z.string().min(1).max(64),
  url: z.string().min(1).max(1_500_000),
  sortOrder: z.number().int().min(0),
  isCover: z.boolean().default(false),
});
export type CatalogImageItem = z.infer<typeof CatalogImageItemSchema>;

export const CatalogFilterItemSchema = z.object({
  key: z.string().min(1).max(80),
  value: z.string().min(1).max(160),
});
export type CatalogFilterItem = z.infer<typeof CatalogFilterItemSchema>;

export interface CatalogCategoryNode {
  readonly categoryId: string;
  readonly parentId: string;
  readonly name: string;
  readonly fullPath: string;
  readonly sortOrder: number;
  readonly isActive: boolean;
}

export interface CatalogModelOverride {
  readonly groupKey: string;
  readonly connectionId: string;
  readonly productCode: string;
  readonly colorCode: string;
  readonly customTitle: string;
  readonly descriptionHtml: string;
  readonly desi: number;
  readonly isPublished: boolean;
  readonly dealerActive: boolean;
  readonly dealerGroupCode: string;
  readonly dealerPriceMinor: number;
  readonly images: readonly CatalogImageItem[];
  readonly categoryIds: readonly string[];
  readonly primaryCategoryId: string;
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly seoSlug: string;
  readonly relatedCodes: readonly string[];
  readonly filters: readonly CatalogFilterItem[];
  readonly externalProductId?: string;
  readonly externalProductCode?: string;
  readonly externalSyncedAt?: string;
  readonly updatedAt?: string;
}

export const SaveCatalogModelInputSchema = z.object({
  connectionId: z.string().min(1).max(64),
  groupKey: z.string().min(1).max(160),
  productCode: z.string().max(120).default(""),
  colorCode: z.string().max(64).default(""),
  customTitle: z.string().max(240).default(""),
  descriptionHtml: z.string().max(50000).default(""),
  desi: z.number().min(0).max(100000).default(0),
  isPublished: z.boolean().default(true),
  dealerActive: z.boolean().default(false),
  dealerGroupCode: z.string().max(32).default(""),
  dealerPriceMinor: z.number().int().min(0).default(0),
  images: z.array(CatalogImageItemSchema).max(15).default([]),
  categoryIds: z.array(z.string().min(1).max(64)).max(50).default([]),
  primaryCategoryId: z.string().max(64).default(""),
  seoTitle: z.string().max(200).default(""),
  seoDescription: z.string().max(500).default(""),
  seoSlug: z.string().max(200).default(""),
  relatedCodes: z.array(z.string().min(1).max(120)).max(50).default([]),
  filters: z.array(CatalogFilterItemSchema).max(50).default([]),
  queueOutboxFlags: z
    .object({
      pushActive: z.boolean().default(false),
      pushImages: z.boolean().default(false),
      pushCategories: z.boolean().default(false),
      pushStockPrices: z.boolean().default(false),
      pushDealerPrice: z.boolean().default(false),
    })
    .optional(),
});
export type SaveCatalogModelInput = z.infer<typeof SaveCatalogModelInputSchema>;

export const SaveCatalogCategoryInputSchema = z.object({
  connectionId: z.string().min(1).max(64),
  categoryId: z.string().min(1).max(64).optional(),
  parentId: z.string().max(64).default(""),
  name: z.string().min(1).max(120),
  sortOrder: z.number().int().min(0).default(0),
});
export type SaveCatalogCategoryInput = z.infer<typeof SaveCatalogCategoryInputSchema>;

export const StorefrontProviderCodeSchema = z.enum(["tsoft_v3"]);
export type StorefrontProviderCode = z.infer<typeof StorefrontProviderCodeSchema>;

export interface StorefrontCustomerGroup {
  readonly id: string;
  readonly name: string;
  readonly code?: string;
}

export const SaveStorefrontConnectionInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  erpConnectionId: z.string().min(1).max(64),
  label: z.string().min(2).max(120),
  providerCode: StorefrontProviderCodeSchema.default("tsoft_v3"),
  storeDomain: z.string().min(3).max(200),
  apiVersion: z.string().min(4).max(32).default("2026-01"),
  clientId: z.string().min(2).max(256),
  clientSecret: z.string().min(2).max(512),
  restV1Username: z.string().max(128).optional(),
  restV1Password: z.string().max(256).optional(),
});
export type SaveStorefrontConnectionInput = z.infer<typeof SaveStorefrontConnectionInputSchema>;

export const UpdateStorefrontRestV1InputSchema = z.object({
  restV1Username: z.string().max(128).default(""),
  restV1Password: z.string().max(256).default(""),
});
export type UpdateStorefrontRestV1Input = z.infer<typeof UpdateStorefrontRestV1InputSchema>;

export interface StorefrontConnectionSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly erpConnectionId: string;
  readonly label: string;
  readonly providerCode: StorefrontProviderCode;
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly clientIdMasked: string;
  readonly hasRestV1: boolean;
  readonly restV1UsernameMasked?: string;
  readonly customerGroups: readonly StorefrontCustomerGroup[];
  readonly defaultDealerGroupId?: string;
  readonly defaultCategoryId?: string;
  readonly isEnabled: boolean;
  readonly lastSyncAt?: string;
  readonly lastSyncStatus?: string;
  readonly lastSyncMessage?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StorefrontRelatedProduct {
  readonly id: string;
  readonly name: string;
  readonly productCode: string;
  readonly stock: number;
  readonly visibility?: boolean;
}

export interface StorefrontFilterOption {
  readonly id: string;
  readonly groupId: string;
  readonly name: string;
}

export interface StorefrontFilterGroup {
  readonly id: string;
  readonly name: string;
  readonly inputType: "multi" | "single" | "decimal";
  readonly options: readonly StorefrontFilterOption[];
}

export interface StorefrontAssignedFilter {
  readonly groupId: string;
  readonly optionIds: readonly string[];
  readonly decimalValue?: string;
}

export interface StorefrontLiveProductDetail {
  readonly externalProductId: string;
  readonly name: string;
  readonly productCode: string;
  readonly descriptionHtml: string;
  readonly desi: number;
  readonly visibility: boolean;
  readonly primaryCategoryId: string;
  readonly categoryIds: readonly string[];
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly slug: string;
  readonly images: readonly CatalogImageItem[];
  readonly relatedProducts: readonly StorefrontRelatedProduct[];
  readonly filterGroups: readonly StorefrontFilterGroup[];
  readonly assignedFilters: readonly StorefrontAssignedFilter[];
  readonly dealerPrice?: number;
  readonly dealerActive?: boolean;
  readonly dealerDebug?: string;
}

export interface StorefrontPullCategoriesResult {
  readonly totalFetched: number;
  readonly savedCount: number;
  readonly pagesProcessed: number;
  readonly message: string;
}

export interface StorefrontPullProductsResult {
  readonly startPage: number;
  readonly lastPageProcessed: number;
  readonly totalPages: number;
  readonly totalStoreProducts: number;
  readonly fetchedProducts: number;
  readonly matchedModels: number;
  readonly updatedModels: number;
  readonly hasMore: boolean;
  readonly nextPage: number;
  readonly message: string;
}

export interface StorefrontPushStepResult {
  readonly ok: boolean;
  readonly message?: string;
  readonly endpoint?: string;
  readonly error?: string;
  readonly response?: unknown;
}

export interface StorefrontPushResultsMap {
  readonly dbSaved?: boolean;
  readonly tsoftProduct: StorefrontPushStepResult | null;
  readonly tsoftDescription: StorefrontPushStepResult | null;
  readonly tsoftCategories: StorefrontPushStepResult | null;
  readonly tsoftRelated: StorefrontPushStepResult | null;
  readonly tsoftFilters: StorefrontPushStepResult | null;
  readonly tsoftDealerPrice: StorefrontPushStepResult | null;
  readonly tsoftImages?: StorefrontPushStepResult | null;
}

export interface StorefrontPushModelResult {
  readonly pushed: boolean;
  readonly allSucceeded?: boolean;
  readonly externalProductId?: string;
  readonly actionsApplied: readonly string[];
  readonly errors?: readonly string[];
  readonly message: string;
  readonly results?: StorefrontPushResultsMap;
}

export type VariantRepairCheckType =
  | "color_size"
  | "ws_code"
  | "missing_sku"
  | "invalid_discount"
  | "show_with_discount";

export interface VariantRepairChangeItem {
  readonly storefrontId: string;
  readonly groupKey: string;
  readonly productCode: string;
  readonly productName: string;
  readonly externalProductId: string;
  readonly variantId: string;
  readonly barcode: string;
  readonly oldColor: string;
  readonly newColor: string;
  readonly oldSize: string;
  readonly newSize: string;
  readonly oldWsCode: string;
  readonly newWsCode: string;
  readonly needsColorSizeFix: boolean;
  readonly needsCodeFix: boolean;
  readonly reasons: readonly string[];
  readonly issueType?: VariantRepairCheckType;
  readonly issueTypes?: readonly VariantRepairCheckType[];
  readonly currentValue?: string;
  readonly proposedValue?: string;
  readonly needsDiscountFix?: boolean;
  readonly oldSalePrice?: number;
  readonly oldSalePriceDiscount?: number;
  readonly newSalePrice?: number;
  readonly newSalePriceDiscount?: number;
  readonly needsShowWithDiscountFix?: boolean;
  readonly oldShowWithDiscount?: boolean | null;
  readonly newShowWithDiscount?: boolean;
}

export interface VariantRepairApprovalSnapshot {
  readonly storefrontId: string;
  readonly externalProductId: string;
  readonly variantId: string;
  readonly barcode: string;
  readonly oldColor: string;
  readonly newColor: string;
  readonly oldSize: string;
  readonly newSize: string;
  readonly oldWsCode: string;
  readonly newWsCode: string;
  readonly needsColorSizeFix: boolean;
  readonly needsCodeFix: boolean;
  readonly issueType?: VariantRepairCheckType;
  readonly needsDiscountFix?: boolean;
  readonly oldSalePrice?: number;
  readonly oldSalePriceDiscount?: number;
  readonly newSalePrice?: number;
  readonly newSalePriceDiscount?: number;
  readonly needsShowWithDiscountFix?: boolean;
  readonly oldShowWithDiscount?: boolean | null;
  readonly newShowWithDiscount?: boolean;
}

export interface VariantRepairApplyItemResult {
  readonly variantId: string;
  readonly externalProductId: string;
  readonly barcode: string;
  readonly productCode: string;
  readonly verified: boolean;
  readonly status?: "repaired" | "failed" | "skipped";
  readonly issueType?: VariantRepairCheckType;
  readonly snapshotId?: string;
  readonly error?: string;
}

export interface StorefrontRepairVariantsResult {
  readonly mode: "preview" | "apply" | "rollback";
  readonly batchId?: string;
  readonly totalLinkedProducts: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly scannedProducts: number;
  readonly affectedProducts: number;
  readonly untouchedHealthyProducts: number;
  readonly unreadableProducts: number;
  readonly unmatchedProducts: number;
  readonly skippedConflictedVariants: number;
  readonly changes: readonly VariantRepairChangeItem[];
  readonly repairedCount: number;
  readonly failedCount: number;
  readonly skippedCount?: number;
  readonly selectedCheckTypes?: readonly VariantRepairCheckType[];
  readonly issueCounts?: Readonly<Record<VariantRepairCheckType, number>>;
  readonly results: readonly VariantRepairApplyItemResult[];
  readonly message: string;
}
