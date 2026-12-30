import {
  normalizeWarehouseBarcode,
  type WarehouseLookupStatus,
  type WarehouseTsoftSyncStatus,
  type WarehouseVerificationState,
} from "@omni-commerce/shared-contracts";

export interface OpenPackageIdentifiers {
  readonly packageKey: string;
  readonly shipmentPackageId: string;
  readonly trackingNumber: string;
  readonly orderCode: string;
  readonly rawOrderCode: string;
}

export type WarehouseScanDecision =
  | { readonly action: "ignore" }
  | { readonly action: "queue"; readonly code: string }
  | { readonly action: "lookup_package"; readonly code: string }
  | { readonly action: "switch_package"; readonly code: string }
  | { readonly action: "already_open"; readonly message: "Bu paket zaten açık" }
  | { readonly action: "product_scan"; readonly code: string; readonly normalizedBarcode: string };

export interface PackCompleteQueueDecision {
  readonly nextPackageCode: string | null;
  readonly remainingQueue: readonly string[];
  readonly warningMessage: string | null;
}

export type WarehouseBannerTone = "blue" | "green" | "red" | "yellow";

export interface WarehouseBannerState {
  readonly tone: WarehouseBannerTone;
  readonly title: string;
  readonly subtitle: string;
}

export interface WarehouseBannerAlert {
  readonly kind: "wrong_product" | "extra_quantity" | "retry_save" | "missing_items" | "error";
  readonly detail: string;
}

export interface WarehouseBannerInput {
  readonly lookupLoading: boolean;
  readonly completing: boolean;
  readonly justCompleted: boolean;
  readonly scanAlert: WarehouseBannerAlert | null;
  readonly lookupStatus: WarehouseLookupStatus | null;
  readonly lookupError: string | null;
  readonly lookupIsNetworkError?: boolean;
  readonly lookupMessage: string | null;
  readonly verificationState: WarehouseVerificationState | null;
  readonly conflictReason: string | null;
  readonly isPackable: boolean;
  readonly allItemsMatched: boolean;
  readonly totalScannedQty: number;
  readonly totalExpectedQty: number;
}

export const PACK_COMPLETE_QUEUE_CLEARED_WARNING = "Kayıt tamamlanamadı, bekleyen okutmalar silindi";

function matchesOpenPackageIdentifier(rawCode: string, pkg: OpenPackageIdentifiers): boolean {
  const target = rawCode.trim().toLowerCase();
  if (!target) return false;
  const candidates = [
    pkg.packageKey,
    pkg.shipmentPackageId,
    pkg.trackingNumber,
    pkg.orderCode,
    pkg.rawOrderCode,
  ];
  return candidates.some((val) => {
    const cleaned = (val ?? "").trim().toLowerCase();
    return cleaned.length > 0 && cleaned === target;
  });
}

/**
 * Pure decision function for handling a barcode scan in WarehousePage.
 * - While lookupLoading or completing: queue incoming scans without counting as product or logging scan-error.
 * - When a packable package is open:
 *   1) If code matches a product barcode of the open package -> product_scan (takes precedence over package identifiers).
 *   2) If code matches the open package's own packageKey, shipmentPackageId, trackingNumber, orderCode, or rawOrderCode -> already_open ("Bu paket zaten açık", no scan-error).
 *   3) If code starts with "v2|" (a different packageKey) -> switch_package.
 *   4) Otherwise -> product_scan (which reports wrong_product if unmatched).
 * - Otherwise -> lookup_package.
 */
export function classifyWarehouseScan(params: {
  readonly rawCode: string;
  readonly lookupLoading: boolean;
  readonly completing: boolean;
  readonly isPackable: boolean;
  readonly activePackage: OpenPackageIdentifiers | null;
  readonly productNormalizedBarcodes: readonly string[];
}): WarehouseScanDecision {
  const trimmed = params.rawCode.trim();
  if (!trimmed) {
    return { action: "ignore" };
  }

  if (params.lookupLoading || params.completing) {
    return { action: "queue", code: trimmed };
  }

  if (params.isPackable && params.activePackage) {
    const normalized = normalizeWarehouseBarcode(trimmed);
    if (normalized && params.productNormalizedBarcodes.includes(normalized)) {
      return { action: "product_scan", code: trimmed, normalizedBarcode: normalized };
    }
    if (matchesOpenPackageIdentifier(trimmed, params.activePackage)) {
      return { action: "already_open", message: "Bu paket zaten açık" };
    }
    if (trimmed.startsWith("v2|")) {
      return { action: "switch_package", code: trimmed };
    }
    return { action: "product_scan", code: trimmed, normalizedBarcode: normalized };
  }

  return { action: "lookup_package", code: trimmed };
}

/**
 * Pure decision function for Tab key inside the scan input:
 * - Non-empty input: treat Tab like Enter and keep focus in the scan input.
 * - Empty/whitespace input: do not intercept Tab so normal keyboard navigation works.
 */
export function shouldHandleScanInputTab(inputValue: string): boolean {
  return inputValue.trim().length > 0;
}

/**
 * Pure decision function for handling queued scans when pack-complete finishes.
 * - On success (including verified-on-server after network disconnect): pop first code as next package lookup, keep remaining codes queued as product scans.
 * - On failure: clear queue and return warning message when queued items were dropped.
 */
export function resolveQueueAfterPackComplete(
  queue: readonly string[],
  succeeded: boolean,
): PackCompleteQueueDecision {
  if (succeeded) {
    if (queue.length === 0) {
      return { nextPackageCode: null, remainingQueue: [], warningMessage: null };
    }
    return {
      nextPackageCode: queue[0] ?? null,
      remainingQueue: queue.slice(1),
      warningMessage: null,
    };
  }
  return {
    nextPackageCode: null,
    remainingQueue: [],
    warningMessage: queue.length > 0 ? PACK_COMPLETE_QUEUE_CLEARED_WARNING : null,
  };
}

/**
 * Pure guard for async pack-complete / tsoft-retry responses.
 * Prevents a stale response from overwriting status/message/progress of a newly opened package.
 */
export function shouldApplyPackageMutationResponse(
  requestPackageKey: string,
  currentActivePackageKey: string | null | undefined,
): boolean {
  const reqKey = requestPackageKey.trim();
  const activeKey = (currentActivePackageKey ?? "").trim();
  return reqKey.length > 0 && activeKey.length > 0 && reqKey === activeKey;
}

/**
 * Pure decision function for showing the T-Soft retry button.
 * Shown for packed packages in "failed" OR stuck "pending" status; never for "synced", "skipped", or "none".
 */
export function shouldShowTsoftRetryButton(
  isPacked: boolean,
  tsoftSyncStatus: WarehouseTsoftSyncStatus,
): boolean {
  if (!isPacked) return false;
  return tsoftSyncStatus === "failed" || tsoftSyncStatus === "pending";
}

/**
 * Pure selector for the large operator guidance banner (tone, title, subtitle).
 * Covers every state: idle, loading, completing, wrong/extra product alert,
 * blocked/cancelled/conflict/missing-barcode/disconnected-store/not-found,
 * already packed, just completed, ready to complete, and actively scanning.
 */
export function resolveWarehouseBannerState(input: WarehouseBannerInput): WarehouseBannerState {
  if (input.completing) {
    return {
      tone: "blue",
      title: "Kaydediliyor...",
      subtitle: "Paketleme kaydı sunucuya gönderiliyor",
    };
  }

  if (input.lookupLoading) {
    return {
      tone: "blue",
      title: "Paket açılıyor...",
      subtitle: "Paket bilgileri doğrulanıyor",
    };
  }

  if (input.scanAlert) {
    if (input.scanAlert.kind === "wrong_product") {
      return {
        tone: "red",
        title: "Yanlış ürün",
        subtitle: input.scanAlert.detail || "Bu ürün pakette yok, doğru ürünü okutun",
      };
    }
    if (input.scanAlert.kind === "extra_quantity") {
      return {
        tone: "red",
        title: "Fazla ürün",
        subtitle: input.scanAlert.detail || "Bu ürün zaten tamamlandı, fazla ürünü çıkarın",
      };
    }
    if (input.scanAlert.kind === "retry_save") {
      return {
        tone: "yellow",
        title: "Kaydedilemedi, tekrar deneyin",
        subtitle: input.scanAlert.detail || "Okutmalar korundu, Tamamla düğmesine tekrar basın.",
      };
    }
    if (input.scanAlert.kind === "missing_items") {
      return {
        tone: "yellow",
        title: "Eksik ürün var",
        subtitle: input.scanAlert.detail || "Paketlemeyi tamamlamak için tüm ürünleri okutun.",
      };
    }
    return {
      tone: "red",
      title: "Bu paketi paketlemeyin",
      subtitle: input.scanAlert.detail || "İşlem tamamlanamadı, tekrar deneyin",
    };
  }

  if (input.justCompleted) {
    return {
      tone: "green",
      title: "Paket tamam",
      subtitle: "Sıradaki paketin barkodunu okutun",
    };
  }

  if (input.lookupIsNetworkError) {
    return {
      tone: "yellow",
      title: "Bağlantı yok, paketi tekrar okutun",
      subtitle: "Sunucuya ulaşılamadı.",
    };
  }

  if (input.lookupStatus === "ambiguous") {
    return {
      tone: "yellow",
      title: "Paketi seçin",
      subtitle: input.lookupError || input.lookupMessage || "Birden çok paket eşleşti, aşağıdan doğru paketi seçin",
    };
  }

  if (
    input.lookupStatus === "not_found" ||
    input.lookupStatus === "conflict" ||
    input.verificationState === "cancelled_info" ||
    input.verificationState === "blocked_conflict" ||
    input.verificationState === "blocked_missing_barcode" ||
    input.verificationState === "blocked_unverified_items" ||
    input.verificationState === "blocked_channel_unavailable"
  ) {
    const serverReason =
      (input.lookupError || "").trim() ||
      (input.conflictReason || "").trim() ||
      (input.lookupMessage || "").trim() ||
      "Bu paket paketlemeye uygun değil";
    return {
      tone: "red",
      title: "Bu paketi paketlemeyin",
      subtitle: serverReason,
    };
  }

  if (input.verificationState === "already_packed") {
    return {
      tone: "yellow",
      title: "Bu paket zaten paketlenmiş",
      subtitle: "Sıradaki paketin barkodunu okutun",
    };
  }

  if (input.lookupError) {
    return {
      tone: "red",
      title: "Bu paketi paketlemeyin",
      subtitle: input.lookupError.trim(),
    };
  }

  if (input.isPackable) {
    if (input.allItemsMatched) {
      return {
        tone: "green",
        title: "Tamamla düğmesine basın",
        subtitle: `${input.totalScannedQty} / ${input.totalExpectedQty} ürün tamam`,
      };
    }
    return {
      tone: "blue",
      title: "Ürünü okutun",
      subtitle: `${input.totalScannedQty} / ${input.totalExpectedQty} ürün tamam`,
    };
  }

  return {
    tone: "blue",
    title: "Paket barkodunu okutun",
    subtitle: "Kargo takip, paket veya sipariş barkodunu okutun",
  };
}
