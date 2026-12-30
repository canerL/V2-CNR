import { z } from "zod";
import type { OrderBoardTab, OrderChannelProvider, OrdersReportCounts } from "./orders.js";

/**
 * Warehouse (Depo) Hub Contracts (Phase 1 Lookup + Phase 2 Packing & T-Soft Status Sync).
 * Shared by workers/warehouse-hub, workers/api-gateway, workers/orders-hub, and apps/desktop.
 *
 * KVKK (Rule 24): Warehouse package lookup, overview, packing, and scan-error contracts strictly
 * exclude unnecessary customer PII (full address, phone, email, TCKN, customer name) and raw ZPL.
 */

export const WarehouseMatchTypeSchema = z.enum([
  "package_key",
  "shipment_package_id",
  "carrier_piece_barcode",
  "carrier_shipment_id",
  "tracking_number",
  "order_code",
  "raw_order_code",
]);

export type WarehouseMatchType = z.infer<typeof WarehouseMatchTypeSchema>;

export const WarehouseVerificationStateSchema = z.enum([
  "verified",
  "already_packed",
  "cancelled_info",
  "blocked_conflict",
  "blocked_missing_barcode",
  "blocked_unverified_items",
  "blocked_channel_unavailable",
]);

export type WarehouseVerificationState = z.infer<typeof WarehouseVerificationStateSchema>;

export const WarehouseTsoftSyncStatusSchema = z.enum(["none", "pending", "synced", "failed", "skipped"]);

export type WarehouseTsoftSyncStatus = z.infer<typeof WarehouseTsoftSyncStatusSchema>;

/**
 * Single authoritative barcode normalizer shared by server (orders-hub / warehouse-hub) and UI.
 * - Trims whitespace/control characters
 * - Prepends leading '0' to 12-digit UPC-A codes so 12-digit scanner reads match 13-digit EAN-13
 * - Upper-cases alphanumeric barcodes for consistent comparison
 */
export function normalizeWarehouseBarcode(raw: string | null | undefined): string {
  const cleaned = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!cleaned || cleaned === "-") return "";
  if (/^\d{12}$/.test(cleaned)) {
    return `0${cleaned}`;
  }
  return cleaned.toUpperCase();
}

export const WarehouseLookupQuerySchema = z.object({
  code: z
    .string()
    .transform((v) => v.replace(/[\r\n\t]+/g, " ").trim())
    .refine((v) => v.length >= 1 && v.length <= 240, {
      message: "Barkod, sipariş numarası, takip numarası veya paket kimliği 1-240 karakter olmalıdır.",
    }),
  channelId: z
    .string()
    .trim()
    .max(80)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  forceRefresh: z.boolean().optional().default(false),
});

export type WarehouseLookupQueryInput = z.input<typeof WarehouseLookupQuerySchema>;
export type WarehouseLookupQuery = z.output<typeof WarehouseLookupQuerySchema>;

export const WarehousePackItemSourceSchema = z.enum(["barcode", "manual"]);

export type WarehousePackItemSource = z.infer<typeof WarehousePackItemSourceSchema>;

export const WarehousePackCompleteItemSchema = z.object({
  barcode: z
    .string()
    .transform((v) => v.replace(/[\r\n\t]+/g, " ").trim())
    .refine((v) => v.length >= 1 && v.length <= 120, {
      message: "Ürün barkodu 1-120 karakter olmalıdır.",
    }),
  qty: z.number().int().min(1).max(10000),
  source: WarehousePackItemSourceSchema,
});

export type WarehousePackCompleteItemInput = z.input<typeof WarehousePackCompleteItemSchema>;
export type WarehousePackCompleteItem = z.output<typeof WarehousePackCompleteItemSchema>;

export const WarehousePackCompleteRequestSchema = z.object({
  packageKey: z
    .string()
    .trim()
    .refine((v) => v.startsWith("v2|") && v.length <= 240, {
      message: "Geçerli tam paket kimliği (packageKey) gereklidir.",
    }),
  items: z.array(WarehousePackCompleteItemSchema).min(1, {
    message: "En az bir ürün kalemi gönderilmelidir.",
  }),
});

export type WarehousePackCompleteRequestInput = z.input<typeof WarehousePackCompleteRequestSchema>;
export type WarehousePackCompleteRequest = z.output<typeof WarehousePackCompleteRequestSchema>;

export const WarehouseScanErrorReasonSchema = z.enum(["wrong_product", "extra_quantity"]);

export type WarehouseScanErrorReason = z.infer<typeof WarehouseScanErrorReasonSchema>;

export const WarehouseScanErrorRequestSchema = z.object({
  packageKey: z
    .string()
    .trim()
    .refine((v) => v.startsWith("v2|") && v.length <= 240, {
      message: "Geçerli tam paket kimliği (packageKey) gereklidir.",
    }),
  orderCode: z.string().trim().min(1).max(120),
  channelLabel: z.string().trim().max(120).optional().default(""),
  scannedBarcode: z
    .string()
    .transform((v) => v.replace(/[\r\n\t]+/g, " ").trim())
    .refine((v) => v.length >= 1 && v.length <= 120, {
      message: "Okutulan barkod 1-120 karakter olmalıdır.",
    }),
  reason: WarehouseScanErrorReasonSchema,
});

export type WarehouseScanErrorRequestInput = z.input<typeof WarehouseScanErrorRequestSchema>;
export type WarehouseScanErrorRequest = z.output<typeof WarehouseScanErrorRequestSchema>;

export const WarehouseTsoftRetryRequestSchema = z.object({
  packageKey: z
    .string()
    .trim()
    .refine((v) => v.startsWith("v2|") && v.length <= 240, {
      message: "Geçerli tam paket kimliği (packageKey) gereklidir.",
    }),
});

export type WarehouseTsoftRetryRequestInput = z.input<typeof WarehouseTsoftRetryRequestSchema>;
export type WarehouseTsoftRetryRequest = z.output<typeof WarehouseTsoftRetryRequestSchema>;

export const WarehouseTsoftStatusUpdateSchema = z.object({
  channelId: z
    .string()
    .trim()
    .refine((v) => v.startsWith("sf_") && v.length >= 4 && v.length <= 80, {
      message: "Geçerli T-Soft mağaza kanalı (sf_...) gereklidir.",
    }),
  targetStatusId: z
    .union([z.string().trim().max(40), z.null()])
    .transform((v) => (v && v.length > 0 ? v : null)),
});

export type WarehouseTsoftStatusUpdateInput = z.input<typeof WarehouseTsoftStatusUpdateSchema>;
export type WarehouseTsoftStatusUpdate = z.output<typeof WarehouseTsoftStatusUpdateSchema>;

export interface WarehouseOrderLineItem {
  readonly productName: string;
  readonly barcode: string;
  readonly barcodeVerified?: boolean | undefined;
  readonly sku: string;
  readonly variant: string;
  readonly qty: number;
  readonly scannedQty: number;
  readonly scannedAt: string | null;
}

export interface WarehousePackageCandidate {
  readonly packageKey: string;
  readonly orderCode: string;
  readonly rawOrderCode: string;
  readonly channelId: string;
  readonly channelLabel: string;
  readonly channelProvider: OrderChannelProvider;
  readonly channelColor: string;
  readonly shipmentPackageId: string;
  readonly trackingNumber: string;
  readonly cargo: string;
  readonly processStatus: string;
  readonly boardTab: OrderBoardTab;
  readonly dateStr: string;
  readonly desi: number;
  readonly itemCount: number;
  readonly labelPrinted: boolean;
  readonly packedAt: string | null;
  readonly manualCount?: number | undefined;
  readonly tsoftSyncStatus?: WarehouseTsoftSyncStatus | undefined;
  readonly isCancelled: boolean;
  readonly canVerify: boolean;
  readonly verificationState: WarehouseVerificationState;
  readonly conflictReason?: string | null | undefined;
  readonly matchType: WarehouseMatchType;
}

export interface WarehouseMatchedPackage extends WarehousePackageCandidate {
  readonly items: readonly WarehouseOrderLineItem[];
}

export type WarehouseLookupStatus = "matched" | "ambiguous" | "conflict" | "not_found";

export interface WarehouseLookupResponse {
  readonly query: string;
  readonly status: WarehouseLookupStatus;
  readonly matchType: WarehouseMatchType | null;
  readonly package: WarehouseMatchedPackage | null;
  readonly candidates: readonly WarehousePackageCandidate[];
  readonly message: string;
  readonly warnings: readonly string[];
  readonly fetchedAt: string;
}

export interface WarehousePackCompleteResponse {
  readonly packageKey: string;
  readonly orderCode: string;
  readonly alreadyPacked: boolean;
  readonly packedAt: string;
  readonly totalQty: number;
  readonly manualCount: number;
  readonly tsoftSyncStatus: WarehouseTsoftSyncStatus;
  readonly tsoftSyncMessage?: string | null | undefined;
  readonly message: string;
}

export interface WarehouseScanErrorResponse {
  readonly id: string;
  readonly packageKey: string;
  readonly orderCode: string;
  readonly reason: WarehouseScanErrorReason;
  readonly errorMessage: string;
  readonly createdAt: string;
}

export interface WarehouseTsoftRetryResponse {
  readonly packageKey: string;
  readonly orderCode: string;
  readonly tsoftSyncStatus: WarehouseTsoftSyncStatus;
  readonly message: string;
}

export interface WarehouseTsoftOrderStatusOption {
  readonly id: string;
  readonly name: string;
  readonly isActive: boolean;
}

export interface WarehouseTsoftStoreSetting {
  readonly channelId: string;
  readonly storefrontId: string;
  readonly label: string;
  readonly storeDomain: string;
  readonly selectedStatusId: string | null;
  readonly statuses: readonly WarehouseTsoftOrderStatusOption[];
  readonly error?: string | null | undefined;
}

export interface WarehouseTsoftSettingsResponse {
  readonly stores: readonly WarehouseTsoftStoreSetting[];
}

export interface WarehouseTsoftStatusUpdateResponse {
  readonly channelId: string;
  readonly selectedStatusId: string | null;
}

export interface WarehouseHealthResponse {
  readonly service: "omni-commerce-warehouse-hub";
  readonly status: "healthy" | "degraded";
  readonly environment: string;
  readonly phase: "phase_2_packing";
  readonly ordersHubConnected: boolean;
  readonly ordersHubStatus: string;
  readonly readOnlyMode: false;
  readonly checkedAt: string;
}

export interface WarehouseOverviewResponse {
  readonly health: WarehouseHealthResponse;
  readonly counts: OrdersReportCounts;
  readonly channels: readonly string[];
  readonly carriers: readonly string[];
  readonly warnings: readonly string[];
  readonly fetchedAt: string;
}
