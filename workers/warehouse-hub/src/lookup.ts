import {
  buildOrderPackageKey,
  parseOrderPackageKey,
  type OrderBoardTab,
  type UnifiedOrderRow,
  type WarehouseLookupResponse,
  type WarehouseMatchType,
  type WarehousePackageCandidate,
  type WarehouseVerificationState,
} from "@omni-commerce/shared-contracts";

export interface IndexedWarehouseRow {
  readonly row: UnifiedOrderRow;
  readonly boardTab: OrderBoardTab;
  readonly packageKey: string;
  readonly canVerify: boolean;
  readonly verificationState: WarehouseVerificationState;
  readonly conflictReason?: string | null | undefined;
}

export interface PackageLookupResolution {
  readonly status: "matched" | "ambiguous" | "conflict" | "not_found";
  readonly matchType: WarehouseMatchType | null;
  readonly matched: WarehousePackageCandidate | null;
  readonly matchedRow: IndexedWarehouseRow | null;
  readonly candidates: readonly WarehousePackageCandidate[];
  readonly message: string;
}

function cleanBarcodeValue(raw: string | null | undefined): string {
  const v = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  if (!v || v === "-") return "";
  return v;
}

export function resolveCanonicalPackageKey(tenantId: string, row: UnifiedOrderRow): string {
  const explicit = (row.packageKey ?? "").trim();
  if (explicit.startsWith("v2|") && parseOrderPackageKey(explicit)) {
    return explicit;
  }
  return buildOrderPackageKey({
    tenantId,
    channelId: row.channelId,
    rawOrderCode: row.rawOrderCode || row.orderCode,
    orderCode: row.orderCode,
    shipmentPackageId: row.shipmentPackageId,
    trackingNumber: row.trackingNumber,
  });
}

/**
 * Merges rows across board tabs by canonical packageKey WITHOUT blindly keeping the first row.
 * - If the same packageKey appears in both cancelled and pending/done, marks it as blocked_conflict (isCancelled=true, canVerify=false).
 * - If the same packageKey appears in done and pending, treats it as already_packed (canVerify=false).
 */
export function buildWarehousePackagePool(
  tenantId: string,
  sources: readonly { readonly boardTab: OrderBoardTab; readonly rows: readonly UnifiedOrderRow[] }[],
): readonly IndexedWarehouseRow[] {
  const grouped = new Map<string, Array<{ readonly boardTab: OrderBoardTab; readonly row: UnifiedOrderRow }>>();
  for (const source of sources) {
    for (const row of source.rows) {
      const packageKey = resolveCanonicalPackageKey(tenantId, row);
      const list = grouped.get(packageKey) ?? [];
      list.push({ boardTab: source.boardTab, row });
      grouped.set(packageKey, list);
    }
  }

  const result: IndexedWarehouseRow[] = [];
  for (const [packageKey, entries] of grouped.entries()) {
    const cancelEntry = entries.find((e) => e.boardTab === "cancelled" || e.row.isCancelled);
    const doneEntry = entries.find((e) => e.boardTab === "done" || Boolean(e.row.packedAt));
    const pendingEntry = entries.find((e) => e.boardTab === "pending" && !e.row.isCancelled && !e.row.packedAt);

    if (cancelEntry && (pendingEntry || doneEntry)) {
      const base = pendingEntry ?? doneEntry ?? cancelEntry;
      result.push({
        row: { ...base.row, isCancelled: true, processStatus: "İptal Çelişkisi" },
        boardTab: "cancelled",
        packageKey,
        canVerify: false,
        verificationState: "blocked_conflict",
        conflictReason:
          "Bu paket aktif iptal kaydı ile çelişiyor; yanlış işlem önlemek için doğrulama durduruldu.",
      });
    } else if (cancelEntry) {
      result.push({
        row: { ...cancelEntry.row, isCancelled: true },
        boardTab: "cancelled",
        packageKey,
        canVerify: false,
        verificationState: "cancelled_info",
      });
    } else if (doneEntry) {
      result.push({
        row: doneEntry.row,
        boardTab: "done",
        packageKey,
        canVerify: false,
        verificationState: "already_packed",
      });
    } else if (pendingEntry) {
      result.push({
        row: pendingEntry.row,
        boardTab: "pending",
        packageKey,
        canVerify: true,
        verificationState: "verified",
      });
    } else {
      const fallback = entries[0]!;
      result.push({
        row: fallback.row,
        boardTab: fallback.boardTab,
        packageKey,
        canVerify: false,
        verificationState: "cancelled_info",
      });
    }
  }
  return result;
}

/**
 * Projects an IndexedWarehouseRow into a KVKK-minimized WarehousePackageCandidate.
 */
export function toWarehouseCandidate(
  item: IndexedWarehouseRow,
  matchType: WarehouseMatchType,
): WarehousePackageCandidate {
  const { row, boardTab, packageKey, canVerify, verificationState, conflictReason } = item;
  return {
    packageKey,
    orderCode: row.orderCode,
    rawOrderCode: row.rawOrderCode,
    channelId: row.channelId,
    channelLabel: row.channelLabel,
    channelProvider: row.channelProvider,
    channelColor: row.channelColor,
    shipmentPackageId: row.shipmentPackageId,
    trackingNumber: row.trackingNumber,
    cargo: row.cargo,
    processStatus: row.processStatus,
    boardTab,
    dateStr: row.dateStr,
    desi: row.desi,
    itemCount: row.itemCount,
    labelPrinted: row.labelPrinted,
    packedAt: row.packedAt,
    isCancelled: row.isCancelled || boardTab === "cancelled",
    canVerify,
    verificationState,
    ...(conflictReason ? { conflictReason } : {}),
    matchType,
  };
}

function classifyDirectMatch(row: UnifiedOrderRow, normalizedQuery: string): WarehouseMatchType | null {
  const pkgId = cleanBarcodeValue(row.shipmentPackageId).toLowerCase();
  if (pkgId && pkgId === normalizedQuery) return "shipment_package_id";

  const tracking = cleanBarcodeValue(row.trackingNumber).toLowerCase();
  if (tracking && tracking === normalizedQuery) return "tracking_number";

  const orderCode = cleanBarcodeValue(row.orderCode).toLowerCase();
  if (orderCode && orderCode === normalizedQuery) return "order_code";

  const rawOrderCode = cleanBarcodeValue(row.rawOrderCode).toLowerCase();
  if (rawOrderCode && rawOrderCode === normalizedQuery) return "raw_order_code";

  return null;
}

export function resolveWarehousePackageLookup(
  tenantId: string,
  pool: readonly IndexedWarehouseRow[],
  input: { readonly code: string; readonly channelId?: string | undefined },
): PackageLookupResolution {
  const cleanedCode = cleanBarcodeValue(input.code);
  const channelFilter = (input.channelId ?? "").trim();

  if (!cleanedCode) {
    return {
      status: "not_found",
      matchType: null,
      matched: null,
      matchedRow: null,
      candidates: [],
      message: "Sorgulanacak barkod veya sipariş kodu boş olamaz.",
    };
  }

  if (cleanedCode.startsWith("v2|")) {
    const parsed = parseOrderPackageKey(cleanedCode);
    if (!parsed || (parsed.tenantId && parsed.tenantId !== tenantId)) {
      return {
        status: "not_found",
        matchType: null,
        matched: null,
        matchedRow: null,
        candidates: [],
        message: "Belirtilen paket kimliği bu firmaya ait kayıtlar arasında bulunamadı.",
      };
    }
    const exactMatches = pool.filter((item) => {
      if (channelFilter && item.row.channelId !== channelFilter) return false;
      return item.packageKey === cleanedCode;
    });
    if (exactMatches.length === 1) {
      const only = exactMatches[0]!;
      const cand = toWarehouseCandidate(only, "package_key");
      if (only.verificationState === "blocked_conflict") {
        return {
          status: "conflict",
          matchType: "package_key",
          matched: cand,
          matchedRow: only,
          candidates: [cand],
          message: only.conflictReason || "Paket durumunda çelişki tespit edildi; doğrulama durduruldu.",
        };
      }
      return {
        status: "matched",
        matchType: "package_key",
        matched: cand,
        matchedRow: only,
        candidates: [cand],
        message: "Paket kimliği tam eşleşti.",
      };
    }
    return {
      status: "not_found",
      matchType: null,
      matched: null,
      matchedRow: null,
      candidates: [],
      message: "Belirtilen paket kimliği aktif veya kayıtlı siparişlerde bulunamadı.",
    };
  }

  const normalizedQuery = cleanedCode.toLowerCase();
  const matchedPairs: Array<{ readonly item: IndexedWarehouseRow; readonly matchType: WarehouseMatchType }> = [];

  for (const item of pool) {
    if (channelFilter && item.row.channelId !== channelFilter) continue;
    const matchType = classifyDirectMatch(item.row, normalizedQuery);
    if (matchType) {
      matchedPairs.push({ item, matchType });
    }
  }

  if (matchedPairs.length === 0) {
    return {
      status: "not_found",
      matchType: null,
      matched: null,
      matchedRow: null,
      candidates: [],
      message: `"${cleanedCode}" barkodu veya kodu ile eşleşen paket bulunamadı.`,
    };
  }

  if (matchedPairs.length > 1) {
    const candidates = matchedPairs.map(({ item, matchType }) => toWarehouseCandidate(item, matchType));
    return {
      status: "ambiguous",
      matchType: null,
      matched: null,
      matchedRow: null,
      candidates,
      message: `"${cleanedCode}" için ${candidates.length} farklı paket eşleşti. Yanlış paket seçilmesini önlemek için işlem durduruldu; lütfen paket barkodu, takip numarası veya kanal seçerek netleştirin.`,
    };
  }

  const single = matchedPairs[0]!;
  const candidate = toWarehouseCandidate(single.item, single.matchType);
  if (single.item.verificationState === "blocked_conflict") {
    return {
      status: "conflict",
      matchType: single.matchType,
      matched: candidate,
      matchedRow: single.item,
      candidates: [candidate],
      message: single.item.conflictReason || "Paket durumunda çelişki tespit edildi; doğrulama durduruldu.",
    };
  }
  return {
    status: "matched",
    matchType: single.matchType,
    matched: candidate,
    matchedRow: single.item,
    candidates: [candidate],
    message: "Paket doğrulandı.",
  };
}

/**
 * Validates that every packageKey returned by upstream orders-hub belongs to the authenticated tenant
 * and (when queried by explicit v2| packageKey) matches the requested packageKey.
 */
export function verifyUpstreamLookupIntegrity(
  tenantId: string,
  requestedCode: string,
  payload: WarehouseLookupResponse,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  const verifyKey = (key: string | null | undefined): boolean => {
    const trimmed = (key ?? "").trim();
    if (!trimmed) return false;
    if (!trimmed.startsWith("v2|")) return true; // legacy key
    const parsed = parseOrderPackageKey(trimmed);
    if (!parsed) return false;
    if (parsed.tenantId && parsed.tenantId !== tenantId) return false;
    return true;
  };

  if (payload.package) {
    if (!verifyKey(payload.package.packageKey)) {
      return { ok: false, message: "Sipariş servisinden dönen paket kimliği firma doğrulamasından geçemedi." };
    }
    if (requestedCode.startsWith("v2|") && payload.package.packageKey !== requestedCode) {
      return { ok: false, message: "Sipariş servisinden dönen paket kimliği sorgulanan paket kimliğiyle eşleşmiyor." };
    }
  }

  for (const cand of payload.candidates) {
    if (!verifyKey(cand.packageKey)) {
      return { ok: false, message: "Sipariş servisinden dönen aday paket kimliği firma doğrulamasından geçemedi." };
    }
  }

  return { ok: true };
}
