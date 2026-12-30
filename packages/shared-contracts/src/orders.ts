import { z } from "zod";

export const OrderChannelProviderSchema = z.enum([
  "trendyol",
  "hepsiburada",
  "n11",
  "amazon",
  "tsoft_rest",
  "dhl_mng",
  "hepsijet",
]);

export type OrderChannelProvider = z.infer<typeof OrderChannelProviderSchema>;

export const SaveOrderChannelConnectionInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  provider: OrderChannelProviderSchema,
  label: z.string().trim().min(1).max(80),
  codePrefix: z.string().trim().max(16).optional(),
  badgeColor: z.string().trim().max(32).optional(),
  isEnabled: z.boolean().default(true),
  credentials: z.record(z.string(), z.string()),
});

export type SaveOrderChannelConnectionInput = z.infer<typeof SaveOrderChannelConnectionInputSchema>;

export interface OrderChannelConnectionSummary {
  readonly id: string;
  readonly provider: OrderChannelProvider;
  readonly label: string;
  readonly codePrefix: string;
  readonly badgeColor: string;
  readonly isEnabled: boolean;
  readonly source: "orders_hub" | "storefront_auto";
  readonly maskedHint: string;
  readonly lastStatus: string | null;
  readonly lastMessage: string | null;
  readonly updatedAt: string;
}

export type OrderBoardTab = "pending" | "done" | "errors" | "cancelled";

export interface OrderPackageIdentityInput {
  readonly tenantId?: string | null | undefined;
  readonly channelId?: string | null | undefined;
  readonly rawOrderCode?: string | null | undefined;
  readonly orderCode?: string | null | undefined;
  readonly shipmentPackageId?: string | null | undefined;
  readonly trackingNumber?: string | null | undefined;
}

export interface ParsedOrderPackageKey {
  readonly version: "v2";
  readonly tenantId: string;
  readonly channelId: string;
  readonly rawOrderCode: string;
  readonly discriminatorType: "pkg" | "trk" | "ord";
  readonly discriminatorValue: string;
}

/**
 * Canonical unique order/package identity key combining:
 *   tenantId + channelId + rawOrderCode + full shipmentPackageId (or trackingNumber when absent).
 * Never truncates shipmentPackageId (no last-6-digit slicing).
 */
export function buildOrderPackageKey(input: OrderPackageIdentityInput): string {
  const tenantId = (input.tenantId ?? "").trim();
  const channelId = (input.channelId ?? "").trim();
  const rawOrderCode = (input.rawOrderCode ?? "").trim() || (input.orderCode ?? "").trim();
  const shipmentPackageId = (input.shipmentPackageId ?? "").trim();
  const trackingNumber = (input.trackingNumber ?? "").trim();

  const discriminator = shipmentPackageId
    ? `pkg:${encodeURIComponent(shipmentPackageId)}`
    : trackingNumber
      ? `trk:${encodeURIComponent(trackingNumber)}`
      : "ord";

  return `v2|${encodeURIComponent(tenantId)}|${encodeURIComponent(channelId)}|${encodeURIComponent(rawOrderCode)}|${discriminator}`;
}

export function parseOrderPackageKey(key: string | null | undefined): ParsedOrderPackageKey | null {
  const raw = (key ?? "").trim();
  if (!raw.startsWith("v2|")) return null;
  const parts = raw.split("|");
  if (parts.length !== 5) return null;
  const [, encTenant, encChannel, encOrder, discRaw] = parts;
  if (encTenant === undefined || encChannel === undefined || encOrder === undefined || discRaw === undefined) {
    return null;
  }
  try {
    const tenantId = decodeURIComponent(encTenant);
    const channelId = decodeURIComponent(encChannel);
    const rawOrderCode = decodeURIComponent(encOrder);
    let discriminatorType: "pkg" | "trk" | "ord" = "ord";
    let discriminatorValue = "";
    if (discRaw.startsWith("pkg:")) {
      discriminatorType = "pkg";
      discriminatorValue = decodeURIComponent(discRaw.slice(4));
    } else if (discRaw.startsWith("trk:")) {
      discriminatorType = "trk";
      discriminatorValue = decodeURIComponent(discRaw.slice(4));
    } else if (discRaw !== "ord") {
      return null;
    }
    return {
      version: "v2",
      tenantId,
      channelId,
      rawOrderCode,
      discriminatorType,
      discriminatorValue,
    };
  } catch {
    return null;
  }
}

export function getUnifiedOrderKey(row: {
  readonly packageKey?: string | null | undefined;
  readonly channelId?: string | null | undefined;
  readonly rawOrderCode?: string | null | undefined;
  readonly orderCode?: string | null | undefined;
  readonly shipmentPackageId?: string | null | undefined;
  readonly trackingNumber?: string | null | undefined;
}): string {
  const explicit = (row.packageKey ?? "").trim();
  if (explicit) return explicit;
  return buildOrderPackageKey({
    channelId: row.channelId,
    rawOrderCode: row.rawOrderCode || row.orderCode,
    orderCode: row.orderCode,
    shipmentPackageId: row.shipmentPackageId,
    trackingNumber: row.trackingNumber,
  });
}

export interface UnifiedOrderRow {
  readonly packageKey?: string | undefined;
  readonly orderCode: string;
  readonly rawOrderCode: string;
  readonly channelId: string;
  readonly channelLabel: string;
  readonly channelProvider: OrderChannelProvider;
  readonly channelColor: string;
  readonly dateStr: string;
  readonly dateMs: number;
  readonly processStatus: string;
  readonly customerName: string;
  readonly customerSub: string;
  readonly desi: number;
  readonly cargo: string;
  readonly trackingNumber: string;
  readonly shipmentPackageId: string;
  readonly isBayi: boolean;
  readonly isCancelled: boolean;
  readonly canPrintLabel: boolean;
  readonly labelBlockedReason: string;
  readonly labelPrinted: boolean;
  readonly labelPrintLegacy?: boolean;
  readonly labelPrintedAt: string | null;
  readonly labelPrintedBy: string | null;
  readonly labelPrintCount?: number | undefined;
  readonly picklistPrinted: boolean;
  readonly picklistPrintedAt: string | null;
  readonly picklistPrintedBy?: string | null | undefined;
  readonly actor: string | null;
  readonly packedAt: string | null;
  readonly itemCount: number;
  readonly errorMessage: string | null;
  readonly cancelStage: string | null;
  readonly cancelReason?: string | null | undefined;
  readonly cancelAcknowledged: boolean;
  readonly cancelAcknowledgedBy: string | null;
  readonly totalPrice?: number | undefined;
  readonly currency?: string | undefined;
  readonly addressSummary?: string | undefined;
  readonly items?: readonly OrderLineItemDetail[] | undefined;
}

export interface OrdersReportCounts {
  readonly pending: number;
  readonly done: number;
  readonly errors: number;
  readonly cancelled: number;
  readonly unprintedNormal: number;
  readonly unprintedBayi: number;
  readonly unackedCancels: number;
}

export interface OrdersReportResponse {
  readonly tab: OrderBoardTab;
  readonly rows: readonly UnifiedOrderRow[];
  readonly counts: OrdersReportCounts;
  readonly channels: readonly string[];
  readonly carriers: readonly string[];
  readonly warnings: readonly string[];
  readonly fetchedAt: string;
  readonly hasMore: boolean;
}

export interface AllOrdersCounts {
  readonly total: number;
  readonly active: number;
  readonly shipped: number;
  readonly cancelled: number;
}

export interface AllOrdersResponse {
  readonly rows: readonly UnifiedOrderRow[];
  readonly counts: AllOrdersCounts;
  readonly statuses: readonly string[];
  readonly channels: readonly string[];
  readonly carriers: readonly string[];
  readonly warnings: readonly string[];
  readonly days: number;
  readonly fetchedAt: string;
}

export interface OrderLineItemDetail {
  readonly productName: string;
  readonly barcode: string;
  readonly sku: string;
  readonly variant: string;
  readonly qty: number;
  readonly scannedQty: number;
  readonly scannedAt: string | null;
}

export interface OrderDetailResponse {
  readonly packageKey?: string | undefined;
  readonly orderCode: string;
  readonly rawOrderCode?: string | undefined;
  readonly channelId?: string | undefined;
  readonly channelLabel: string;
  readonly customerName: string;
  readonly customerSub: string;
  readonly cargo: string;
  readonly trackingNumber: string;
  readonly shipmentPackageId?: string | undefined;
  readonly addressSummary: string;
  readonly items: readonly OrderLineItemDetail[];
}

export interface CargoLabelMargin {
  readonly offsetXMm: number;
  readonly offsetYMm: number;
  readonly scalePct: number;
}

export interface CargoLabelFallbackData {
  readonly orderCode: string;
  readonly trackingNumber: string;
  readonly cargo: string;
  readonly channelLabel: string;
  readonly customerName: string;
  readonly customerSub: string;
  readonly addressSummary: string;
  readonly phone: string;
  readonly desi: number;
  readonly items: ReadonlyArray<{ readonly name: string; readonly variant: string; readonly qty: number }>;
}

export interface CargoLabelResponse {
  /** Opaque version for checking an open DHL preview immediately before printing. */
  readonly labelVersion?: string;
  /** DHL/MNG carrier identities for this package, separate from shipment tracking. */
  readonly dhlReference?: string;
  readonly dhlPieceBarcode?: string;
  readonly packageKey?: string | undefined;
  readonly orderCode: string;
  readonly rawOrderCode?: string | undefined;
  readonly channelId?: string | undefined;
  readonly shipmentPackageId?: string | undefined;
  readonly source: string;
  readonly format: "zpl" | "png" | "fallback";
  readonly zpl?: string | undefined;
  readonly zplSize?: string | undefined;
  readonly zplRotation?: number | undefined;
  readonly imageDataUrl?: string | undefined;
  readonly fallbackData?: CargoLabelFallbackData | undefined;
  readonly official?: boolean | undefined;
  readonly pendingBranch?: boolean | undefined;
  readonly note?: string | undefined;
  readonly cargo: string;
  readonly trackingNumber: string;
  readonly customerName: string;
  readonly desi: number;
  readonly margin: CargoLabelMargin;
  readonly printedAt: string | null;
  readonly printedBy: string | null;
  readonly printCount?: number | undefined;
}

export interface PicklistItemRow {
  readonly productName: string;
  readonly variant: string;
  readonly barcode: string;
  readonly qty: number;
  readonly orderCodes: readonly string[];
}

export interface PicklistSection {
  readonly title: string;
  readonly totalQty: number;
  readonly items: readonly PicklistItemRow[];
}

export interface BayiPicklistGroup {
  readonly dealerName: string;
  readonly cityDistrict: string;
  readonly orderCodes: readonly string[];
  readonly totalQty: number;
  readonly items: readonly PicklistItemRow[];
}

export interface PicklistIncompletePackage {
  readonly packageKey: string;
  readonly orderCode: string;
  readonly channelLabel: string;
}

export interface PicklistResponse {
  readonly scope: "normal" | "bayi";
  readonly generatedAt: string;
  readonly orderCount: number;
  readonly totalQty: number;
  readonly orderCodes: readonly string[];
  readonly packageKeys?: readonly string[] | undefined;
  readonly sections: readonly PicklistSection[];
  readonly bayiGroups: readonly BayiPicklistGroup[];
  readonly incompletePackages?: readonly PicklistIncompletePackage[] | undefined;
  readonly totalCount?: number | undefined;
  readonly remainingCount?: number | undefined;
  readonly nextCursor?: string | null | undefined;
  readonly warnings?: readonly string[] | undefined;
}

export interface CargoQueryStep {
  readonly title: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly requestPreview: string;
  readonly responsePreview: string;
}

export interface CargoQueryTraceResponse {
  readonly packageKey?: string | undefined;
  readonly orderCode: string;
  readonly rawOrderCode?: string | undefined;
  readonly channelId?: string | undefined;
  readonly channelLabel: string;
  readonly trackingNumber: string;
  readonly shipmentPackageId?: string | undefined;
  readonly cargo: string;
  readonly steps: readonly CargoQueryStep[];
}
