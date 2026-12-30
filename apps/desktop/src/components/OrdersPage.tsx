import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getUnifiedOrderKey,
  type CargoLabelResponse,
  type CargoQueryTraceResponse,
  type OrderBoardTab,
  type OrderChannelConnectionSummary,
  type OrderChannelProvider,
  type OrderDetailResponse,
  type OrdersReportResponse,
  type PicklistResponse,
  type UnifiedOrderRow,
} from "@omni-commerce/shared-contracts";
import type { OrderRowView } from "../types/ui";
import {
  apiOrdersAckCancellation,
  apiOrdersCargoQuery,
  apiOrdersDeleteCancellation,
  apiOrdersDeleteChannel,
  apiOrdersCheckLabelVersion,
  apiOrdersFetchCargoLabel,
  apiOrdersFetchDetail,
  apiOrdersFetchPicklist,
  apiOrdersFetchReport,
  apiOrdersListChannels,
  apiOrdersLabelPrintStatus,
  type LabelPrintStatus,
  apiOrdersMarkLabelPrinted,
  apiOrdersMarkPicklistPrinted,
  apiOrdersRecalcPicklist,
  apiOrdersSaveChannel,
  apiOrdersSaveLabelMargin,
  apiOrdersTestChannel,
  apiOrdersUnmarkLabelPrinted,
  apiOrdersUnmarkPicklistPrinted,
  type OrderPackageRequestTarget,
} from "../utils/api";
import {
  getCachedWarehouseReport,
  invalidateOrdersCaches,
  filterOrderChannel,
  getOrderChannelOptions,
  ORDERS_CACHE_FRESH_MS,
  setCachedWarehouseReport,
} from "../utils/ordersCache";
import { retryPicklistMark, runPicklistPrint } from "../utils/picklistPrintFlow";
import {
  formatPicklistSectionTitle,
  groupPicklistSectionItems,
  isDhlOfficialLabelBlocked,
  printCargoLabel100x150,
  printPicklistA5,
} from "../utils/ordersPrint";
import { buildCode128Svg, buildZplRenderOptionsForLabel, renderZplToResultAsync, resolveZplPrintMargin, type ZplRenderResult } from "../utils/zplRenderer";


function getOrderRowIdentity(r: UnifiedOrderRow): string {
  return getUnifiedOrderKey(r);
}

function toOrderTarget(r: UnifiedOrderRow): OrderPackageRequestTarget {
  return {
    orderCode: r.orderCode,
    packageKey: getOrderRowIdentity(r),
    rawOrderCode: r.rawOrderCode,
    channelId: r.channelId,
    shipmentPackageId: r.shipmentPackageId,
    trackingNumber: r.trackingNumber,
  };
}

function recalcPrintCounts(
  prev: OrdersReportResponse,
  nextRows: UnifiedOrderRow[],
  hasSearchFilter: boolean,
): OrdersReportResponse["counts"] {
  if (!hasSearchFilter && prev.tab === "pending") {
    const unprintedNormal = nextRows.filter((r) => !r.isBayi && !r.picklistPrinted && !r.labelPrinted).length;
    const unprintedBayi = nextRows.filter((r) => r.isBayi && !r.picklistPrinted).length;
    return { ...prev.counts, pending: nextRows.length, unprintedNormal, unprintedBayi };
  }
  const prevMap = new Map(prev.rows.map((r) => [getOrderRowIdentity(r), r]));
  let deltaNormal = 0;
  let deltaBayi = 0;
  for (const nextR of nextRows) {
    const oldR = prevMap.get(getOrderRowIdentity(nextR));
    if (!oldR) continue;
    const oldNormal = !oldR.isBayi && !oldR.picklistPrinted && !oldR.labelPrinted ? 1 : 0;
    const newNormal = !nextR.isBayi && !nextR.picklistPrinted && !nextR.labelPrinted ? 1 : 0;
    deltaNormal += newNormal - oldNormal;
    const oldBayi = oldR.isBayi && !oldR.picklistPrinted ? 1 : 0;
    const newBayi = nextR.isBayi && !nextR.picklistPrinted ? 1 : 0;
    deltaBayi += newBayi - oldBayi;
  }
  return {
    ...prev.counts,
    unprintedNormal: Math.max(0, prev.counts.unprintedNormal + deltaNormal),
    unprintedBayi: Math.max(0, prev.counts.unprintedBayi + deltaBayi),
  };
}

function normalizeActorDisplayName(raw: string | null | undefined): string {
  const cleaned = (raw || "").trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  const words = cleaned.split(" ");
  const deduped: string[] = [];
  for (const w of words) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.toLocaleLowerCase("tr-TR") === w.toLocaleLowerCase("tr-TR")) continue;
    deduped.push(w);
  }
  return deduped.join(" ");
}

function formatPrintDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat("tr-TR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

interface OrdersPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
  readonly isSuperAdmin: boolean;
  readonly currentUserName?: string;
  readonly fallbackOrders: readonly OrderRowView[];
  readonly onOpenChannels?: () => void;
}

type OrdersViewMode = OrderBoardTab | "cargo_query";

const PROVIDER_META: ReadonlyArray<{
  readonly value: OrderChannelProvider;
  readonly label: string;
  readonly defaultPrefix: string;
  readonly defaultColor: string;
  readonly fields: ReadonlyArray<{ readonly key: string; readonly label: string; readonly secret?: boolean; readonly placeholder?: string }>;
}> = [
  {
    value: "trendyol",
    label: "Trendyol",
    defaultPrefix: "TY-",
    defaultColor: "#f59e0b",
    fields: [
      { key: "supplierId", label: "Satıcı ID (Supplier ID)", placeholder: "123456" },
      { key: "apiKey", label: "API Key" },
      { key: "apiSecret", label: "API Secret", secret: true },
    ],
  },
  {
    value: "hepsiburada",
    label: "Hepsiburada",
    defaultPrefix: "HB-",
    defaultColor: "#ef4444",
    fields: [
      { key: "merchantId", label: "Merchant ID" },
      { key: "username", label: "Kullanıcı Adı (boş bırakılırsa Merchant ID)" },
      { key: "password", label: "Servis Anahtarı / Şifre", secret: true },
      { key: "userAgent", label: "User-Agent (Entegratör Adı)", placeholder: "entegrator_dev" },
    ],
  },
  {
    value: "n11",
    label: "N11",
    defaultPrefix: "N11-",
    defaultColor: "#8b5cf6",
    fields: [
      { key: "appKey", label: "App Key" },
      { key: "appSecret", label: "App Secret", secret: true },
    ],
  },
  {
    value: "amazon",
    label: "Amazon SP-API",
    defaultPrefix: "AMZ-",
    defaultColor: "#0ea5e9",
    fields: [
      { key: "clientId", label: "LWA Client ID" },
      { key: "clientSecret", label: "LWA Client Secret", secret: true },
      { key: "refreshToken", label: "LWA Refresh Token", secret: true },
      { key: "marketplaceId", label: "Marketplace ID", placeholder: "A33AVAJ2PDY3EV" },
    ],
  },
  {
    value: "tsoft_rest",
    label: "T-Soft REST v1 (Ek Mağaza)",
    defaultPrefix: "",
    defaultColor: "#10b981",
    fields: [
      { key: "storeDomain", label: "Mağaza Alan Adı", placeholder: "magaza.example.com" },
      { key: "username", label: "REST v1 Kullanıcı Adı" },
      { key: "password", label: "REST v1 Şifre", secret: true },
      {
        key: "dealerGroupCodes",
        label: "Bayi Üye Grubu Kodu (Opsiyonel)",
        placeholder: "Örn. T1 (birden fazla ise T1,T2)",
      },
    ],
  },
];

export function OrdersPage({ gatewayUrl, sessionToken, isLiveMode, isSuperAdmin, currentUserName, onOpenChannels }: OrdersPageProps) {
  const initialCached = getCachedWarehouseReport("pending", "");
  const [viewMode, setViewMode] = useState<OrdersViewMode>("pending");
  const [report, setReport] = useState<OrdersReportResponse | null>(initialCached?.data ?? null);
  const [loading, setLoading] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [bannerError, setBannerError] = useState<string | null>(null);

  // Search & Filters
  const [searchInput, setSearchInput] = useState<string>("");
  const [appliedSearch, setAppliedSearch] = useState<string>("");
  const [channelFilter, setChannelFilter] = useState<string>("all");
  const [carrierFilter, setCarrierFilter] = useState<string>("all");
  const [barcodeFilter, setBarcodeFilter] = useState<"all" | "printed" | "unprinted">("all");

  // Inline Expandable Order Detail
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<Record<string, OrderDetailResponse>>({});
  const [detailLoadingCode, setDetailLoadingCode] = useState<string | null>(null);
  const [busyCancelCode, setBusyCancelCode] = useState<string | null>(null);

  // Request sequencing & Cargo Label Modal
  const reportReqSeqRef = useRef(0);
  const labelReqSeqRef = useRef(0);
  const [labelModalTarget, setLabelModalTarget] = useState<OrderPackageRequestTarget | null>(null);
  const labelModalOrder = labelModalTarget?.orderCode ?? null;
  const [labelLoading, setLabelLoading] = useState<boolean>(false);
  const [labelData, setLabelData] = useState<CargoLabelResponse | null>(null);
  const [labelPrinting, setLabelPrinting] = useState<boolean>(false);
  const [labelPrintFeedback, setLabelPrintFeedback] = useState<{
    readonly type: "success" | "error";
    readonly message: string;
    readonly detail?: string;
  } | null>(null);
  const [marginX, setMarginX] = useState<number>(0);
  const [marginY, setMarginY] = useState<number>(0);
  const [marginScale, setMarginScale] = useState<number>(100);
  const [pendingBarcodeOrders, setPendingBarcodeOrders] = useState<ReadonlyMap<string, OrderPackageRequestTarget>>(() => new Map());

  // A5 Picklist Preview & Print Modal
  const picklistReqSeqRef = useRef(0);
  const [picklistModalScope, setPicklistModalScope] = useState<"normal" | "bayi" | null>(null);
  const [picklistIncludeAll, setPicklistIncludeAll] = useState<boolean>(false);
  const [picklistCursor, setPicklistCursor] = useState<string | undefined>(undefined);
  const [picklistLoading, setPicklistLoading] = useState<boolean>(false);
  const [picklistData, setPicklistData] = useState<PicklistResponse | null>(null);
  const [picklistPrinting, setPicklistPrinting] = useState<boolean>(false);
  const [picklistRetryingMark, setPicklistRetryingMark] = useState<boolean>(false);
  const [picklistPrintedDone, setPicklistPrintedDone] = useState<boolean>(false);
  const [picklistPendingMark, setPicklistPendingMark] = useState<{
    readonly orderCodes: readonly string[];
    readonly packageKeys?: readonly string[] | undefined;
    readonly scope: "normal" | "bayi";
    readonly printer?: string | undefined;
  } | null>(null);
  const [picklistFeedback, setPicklistFeedback] = useState<{
    readonly type: "success" | "error";
    readonly message: string;
    readonly detail?: string;
  } | null>(null);

  // Cargo API Debug Query
  const [cargoQueryInput, setCargoQueryInput] = useState<string>("");
  const [cargoQueryLoading, setCargoQueryLoading] = useState<boolean>(false);
  const [cargoQueryTrace, setCargoQueryTrace] = useState<CargoQueryTraceResponse | null>(null);

  // Channels Settings Modal
  const [channelsModalOpen, setChannelsModalOpen] = useState<boolean>(false);
  const [channels, setChannels] = useState<readonly OrderChannelConnectionSummary[]>([]);
  const [channelsLoading, setChannelsLoading] = useState<boolean>(false);
  const [newProvider, setNewProvider] = useState<OrderChannelProvider>("trendyol");
  const [newLabel, setNewLabel] = useState<string>("Trendyol");
  const [newPrefix, setNewPrefix] = useState<string>("TY-");
  const [newColor, setNewColor] = useState<string>("#f59e0b");
  const [newCreds, setNewCreds] = useState<Record<string, string>>({});
  const [savingChannel, setSavingChannel] = useState<boolean>(false);
  const [testingChannelId, setTestingChannelId] = useState<string | null>(null);

  const canUseLive = isLiveMode && Boolean(sessionToken);

  const loadReport = useCallback(
    async (tabOverride?: OrderBoardTab, searchOverride?: string, forceRefresh = false, silent = false) => {
      if (!canUseLive || !sessionToken) return;
      const reqSeq = ++reportReqSeqRef.current;
      const targetTab: OrderBoardTab =
        tabOverride ?? (viewMode === "cargo_query" ? "pending" : viewMode);
      const q = searchOverride ?? appliedSearch;
      const cached = getCachedWarehouseReport(targetTab, q);
      if (silent) {
        setSyncing(true);
      } else if (cached && !forceRefresh) {
        setReport(cached.data);
        if (Date.now() - cached.savedAt < ORDERS_CACHE_FRESH_MS) {
          setLoading(false);
          setSyncing(false);
          return;
        }
        setSyncing(true);
      } else {
        setLoading(true);
      }
      if (!silent) setBannerError(null);
      const res = await apiOrdersFetchReport(gatewayUrl, sessionToken, targetTab, q, forceRefresh);
      if (reportReqSeqRef.current !== reqSeq) return;
      setLoading(false);
      setSyncing(false);
      if (!res.ok || !res.data) {
        if (!silent) setBannerError(res.errorMessage || "Sipariş listesi yüklenemedi.");
        return;
      }
      setCachedWarehouseReport(targetTab, q, res.data);
      setReport(res.data);
    },
    [appliedSearch, canUseLive, gatewayUrl, sessionToken, viewMode],
  );

  useEffect(() => {
    if (viewMode !== "cargo_query") {
      void loadReport(viewMode, appliedSearch, false, false);
    }
  }, [viewMode, appliedSearch, loadReport]);

  // Update shared ticks without refreshing marketplace orders or downloading labels.
  useEffect(() => {
    if (!canUseLive || !sessionToken || viewMode !== "pending" || report?.tab !== "pending" ||
        labelPrinting || loading || syncing) return;
    const keys = [...new Set(report.rows.filter(r => !r.isBayi).map(getOrderRowIdentity).filter(k => k.startsWith("v2|")))];
    if (!keys.length) return;
    let stopped = false;
    let busy = false;
    const refresh = async () => {
      if (busy || stopped || document.hidden) return;
      busy = true;
      try {
        const statuses = new Map<string, LabelPrintStatus>();
        for (let i = 0; i < keys.length; i += 500) {
          const res = await apiOrdersLabelPrintStatus(gatewayUrl, sessionToken, keys.slice(i, i + 500));
          if (stopped || !res.ok || !Array.isArray(res.data)) return;
          for (const status of res.data) statuses.set(status.packageKey, status);
        }
        let changed = false;
        const rows = report.rows.map(row => {
          const key = getOrderRowIdentity(row);
          if (row.isBayi || !key.startsWith("v2|")) return row;
          const mark = statuses.get(key);
          if (!mark && (!row.labelPrinted || row.labelPrintLegacy)) return row;
          const count = mark ? Math.max(1, mark.printCount || 1) : 0;
          if (mark && row.labelPrinted && !row.labelPrintLegacy && row.labelPrintedAt === mark.printedAt &&
              row.labelPrintedBy === mark.printedBy && row.labelPrintCount === count) return row;
          changed = true;
          return { ...row, labelPrinted: Boolean(mark), labelPrintLegacy: false, labelPrintCount: count,
            labelPrintedAt: mark?.printedAt ?? null, labelPrintedBy: mark?.printedBy ?? null };
        });
        if (!changed || stopped) return;
        const next = { ...report, rows, counts: recalcPrintCounts(report, rows, Boolean(appliedSearch)) };
        invalidateOrdersCaches();
        setReport(prev => prev === report ? next : prev);
      } finally {
        busy = false;
      }
    };
    const run = () => void refresh().catch(() => { /* Keep last known status until the next poll. */ });
    run();
    const timer = window.setInterval(run, 15000);
    document.addEventListener("visibilitychange", run);
    window.addEventListener("focus", run);
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
      window.removeEventListener("focus", run);
    };
  }, [report, appliedSearch, gatewayUrl, sessionToken, canUseLive, viewMode, labelPrinting, loading, syncing]);

  // 5 dakikalık sessiz otomatik canlı yenileme
  useEffect(() => {
    if (!canUseLive || viewMode === "cargo_query") return;
    const timer = window.setInterval(() => {
      if (document.hidden || labelModalOrder || channelsModalOpen || picklistModalScope) return;
      void loadReport(viewMode, appliedSearch, true, true);
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [canUseLive, viewMode, appliedSearch, labelModalOrder, channelsModalOpen, picklistModalScope, loadReport]);

  const loadChannels = useCallback(async () => {
    if (!canUseLive || !sessionToken) return;
    setChannelsLoading(true);
    const res = await apiOrdersListChannels(gatewayUrl, sessionToken);
    setChannelsLoading(false);
    if (res.ok && res.data) {
      setChannels(res.data);
    }
  }, [canUseLive, gatewayUrl, sessionToken]);

  useEffect(() => {
    if (channelsModalOpen) {
      void loadChannels();
    }
  }, [channelsModalOpen, loadChannels]);

  const handleToggleExpand = async (rowKey: string, row: UnifiedOrderRow) => {
    if (expandedRowKey === rowKey) {
      setExpandedRowKey(null);
      return;
    }
    setExpandedRowKey(rowKey);
    if (detailCache[rowKey] || !sessionToken) return;
    setDetailLoadingCode(rowKey);
    const target = toOrderTarget(row);
    const res = await apiOrdersFetchDetail(gatewayUrl, sessionToken, target);
    setDetailLoadingCode((curr) => (curr === rowKey ? null : curr));
    if (
      res.ok &&
      res.data &&
      (!res.data.packageKey || res.data.packageKey === target.packageKey) &&
      res.data.orderCode === row.orderCode
    ) {
      setDetailCache((prev) => ({ ...prev, [rowKey]: res.data as OrderDetailResponse }));
    } else if (!res.ok) {
      setBannerError(res.errorMessage || "Sipariş detayı alınamadı.");
    }
  };

  const closeLabelModal = () => {
    if (labelPrinting) return;
    labelReqSeqRef.current += 1;
    setLabelModalTarget(null);
    setLabelData(null);
    setLabelLoading(false);
    setLabelPrinting(false);
    setLabelPrintFeedback(null);
  };

  const handleOpenLabelModal = async (target: OrderPackageRequestTarget, refresh = false) => {
    if (!sessionToken) return;
    const seq = ++labelReqSeqRef.current;
    const targetKey = target.packageKey || target.orderCode;
    setLabelModalTarget(target);
    setLabelData(null);
    setLabelLoading(true);
    setLabelPrinting(false);
    setLabelPrintFeedback(null);
    setBannerError(null);
    const res = await apiOrdersFetchCargoLabel(gatewayUrl, sessionToken, target, refresh);
    if (labelReqSeqRef.current !== seq) return;
    setLabelLoading(false);
    if (!res.ok || !res.data) {
      setBannerError(res.errorMessage || "Kargo barkodu alınamadı.");
      setLabelModalTarget(null);
      return;
    }
    const pkgMismatch = Boolean(target.packageKey && res.data.packageKey && res.data.packageKey !== target.packageKey);
    if (pkgMismatch || res.data.orderCode !== target.orderCode) {
      setBannerError(
        `Barkod/paket uyuşmazlığı: ${target.orderCode} (${target.shipmentPackageId || targetKey}) istendi ancak ${res.data.orderCode} (${res.data.shipmentPackageId || res.data.packageKey || "-"}) döndü. Yazdırma engellendi.`,
      );
      setLabelModalTarget(null);
      return;
    }
    setLabelData(res.data);
    setMarginX(res.data.margin.offsetXMm);
    setMarginY(res.data.margin.offsetYMm);
    setMarginScale(res.data.margin.scalePct);
    setPendingBarcodeOrders((prev) => {
      const next = new Map(prev);
      if (res.data?.pendingBranch) {
        next.set(targetKey, target);
      } else if (res.data?.official) {
        next.delete(targetKey);
      }
      return next;
    });
  };

  const updateRowLabelPrintState = useCallback(
    (targetKey: string, printed: boolean, printedAt: string | null, printedBy: string | null, printCount?: number) => {
      invalidateOrdersCaches();
      setReport((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) =>
          getOrderRowIdentity(r) === targetKey
            ? {
                ...r,
                labelPrinted: printed,
                labelPrintLegacy: false,
                labelPrintedAt: printedAt,
                labelPrintedBy: printedBy,
                labelPrintCount: printed ? (printCount ?? (r.labelPrintCount ?? 0) + 1) : 0,
              }
            : r,
        );
        const nextCounts = recalcPrintCounts(prev, nextRows, Boolean(appliedSearch));
        const nextReport: OrdersReportResponse = { ...prev, rows: nextRows, counts: nextCounts };
        const targetTab: OrderBoardTab = viewMode === "cargo_query" ? "pending" : viewMode;
        setCachedWarehouseReport(targetTab, appliedSearch, nextReport);
        return nextReport;
      });
    },
    [appliedSearch, viewMode],
  );

  const handlePrintCurrentLabel = async () => {
    if (!labelData || !labelModalTarget || !sessionToken || labelPrinting || labelLoading) return;
    if (isDhlOfficialLabelBlocked(labelData)) {
      setLabelPrintFeedback({
        type: "error",
        message: labelData.note || "Resmi DHL etiketi alınamadığı için basit Code128 referans etiketi yazdırılamaz.",
      });
      return;
    }
    const expectedKey = labelModalTarget.packageKey || labelModalTarget.orderCode;
    const actualKey = labelData.packageKey || labelData.orderCode;
    if (labelData.orderCode !== labelModalTarget.orderCode || (labelModalTarget.packageKey && labelData.packageKey && actualKey !== expectedKey)) {
      setLabelPrintFeedback({
        type: "error",
        message: `Sipariş/paket kimliği uyuşmazlığı (${labelModalTarget.orderCode} ≠ ${labelData.orderCode}). Yazdırma engellendi.`,
      });
      return;
    }
    setLabelPrinting(true);
    setLabelPrintFeedback(null);
    let sent = false;
    try {
      // A second operator may have invalidated this preview since the modal opened.
      if (labelData.labelVersion) {
        const seq = labelReqSeqRef.current;
        const check = await apiOrdersCheckLabelVersion(gatewayUrl, sessionToken, expectedKey, labelData.labelVersion);
        if (seq !== labelReqSeqRef.current) return;
        if (!check.ok || !check.data?.valid) {
          if (check.ok && check.data?.valid === false) {
            setLabelData({
              ...labelData, official: false, format: "fallback", zpl: undefined,
              note: "Bu etiket artık geçerli değil. API'den Yenile ile güncel etiketi alın.",
            });
          }
          setLabelPrintFeedback({
            type: "error",
            message: "Etiketin güncelliği doğrulanamadı. Yazdırma durduruldu. API'den Yenile ile tekrar kontrol edin.",
          });
          return;
        }
      }
      const printRes = await printCargoLabel100x150({
        ...labelData, margin: { offsetXMm: marginX, offsetYMm: marginY, scalePct: marginScale },
      });
      if (!printRes.ok) {
        setLabelPrintFeedback({ type: "error", message: printRes.error || "Yazdırma iptal edildi veya tamamlanamadı." });
        return;
      }
      sent = true;
      const markRes = await apiOrdersMarkLabelPrinted(gatewayUrl, sessionToken, labelModalTarget);
      if (!markRes.ok || !markRes.data?.printed ||
          (markRes.data.packageKey && markRes.data.packageKey !== expectedKey)) {
        const message = "Etiket yazıcıya gönderildi ancak yeşil tik doğrulanamadı. Yeniden yazdırmadan önce listeyi yenileyin.";
        setBannerError(message);
        setLabelPrintFeedback({ type: "error", message, detail: markRes.errorMessage || "" });
        return;
      }
      const nowIso = new Date().toISOString();
      const actorLabel = (currentUserName || "").trim() || "-";
      const count = markRes.data.printCount ?? (labelData.printCount ?? 0) + 1;
      updateRowLabelPrintState(expectedKey, true, nowIso, actorLabel, count);
      setLabelData(prev => prev === labelData ? { ...prev, printedAt: nowIso, printedBy: actorLabel, printCount: count } : prev);
      setLabelPrintFeedback({ type: "success", message: "Barkod yazıcıya gönderildi ve yazdırma kaydedildi." });
    } catch {
      setLabelPrintFeedback({ type: "error", message: sent
        ? "Etiket gönderildi ancak yeşil tik doğrulanamadı. Yeniden yazdırmadan önce listeyi yenileyin."
        : "Yazdırma sonucu alınamadı. Yazıcı kuyruğunu kontrol edin." });
    } finally {
      setLabelPrinting(false);
    }
  };

  const handleSaveLabelMargin = async () => {
    if (!labelData || !sessionToken) return;
    const res = await apiOrdersSaveLabelMargin(gatewayUrl, sessionToken, {
      carrierKey: labelData.cargo || "default",
      offsetXMm: marginX,
      offsetYMm: marginY,
      scalePct: marginScale,
    });
    if (res.ok) {
      setLabelPrintFeedback({ type: "success", message: `${labelData.cargo} yazıcı marjı kaydedildi.` });
    }
  };

  const handleResetPrintTick = async (row: UnifiedOrderRow) => {
    if (!sessionToken) return;
    const ok = window.confirm(`${row.orderCode} paketinin barkod yazdırıldı işaretini sıfırlamak istiyor musunuz?`);
    if (!ok) return;
    const target = toOrderTarget(row);
    const res = await apiOrdersUnmarkLabelPrinted(gatewayUrl, sessionToken, target);
    if (res.ok) {
      updateRowLabelPrintState(getOrderRowIdentity(row), false, null, null, 0);
      void loadReport(undefined, undefined, true, true);
    }
  };

  const closePicklistModal = useCallback(() => {
    if (picklistPendingMark) {
      const confirmed = window.confirm(
        "Yazdırıldı kaydı yapılamadı. Kapatırsanız bu siparişler yeniden listelenir. Kapatılsın mı?",
      );
      if (!confirmed) return;
    }
    picklistReqSeqRef.current += 1;
    setPicklistModalScope(null);
    setPicklistData(null);
    setPicklistCursor(undefined);
    setPicklistLoading(false);
    setPicklistPrinting(false);
    setPicklistRetryingMark(false);
    setPicklistPrintedDone(false);
    setPicklistPendingMark(null);
    setPicklistFeedback(null);
  }, [picklistPendingMark]);

  const applyPicklistMarkedToReport = useCallback(
    (orderCodes: readonly string[], packageKeys: readonly string[] | undefined) => {
      const nowIso = new Date().toISOString();
      const actorLabel = currentUserName || "Kullanıcı";
      invalidateOrdersCaches();
      setReport((prev) => {
        if (!prev) return prev;
        const pkgSet = new Set(packageKeys ?? []);
        const codeSet = new Set(orderCodes);
        const nextRows = prev.rows.map((r) => {
          const matched = pkgSet.size > 0 ? pkgSet.has(getOrderRowIdentity(r)) : codeSet.has(r.orderCode);
          return matched
            ? { ...r, picklistPrinted: true, picklistPrintedAt: nowIso, picklistPrintedBy: actorLabel }
            : r;
        });
        const nextCounts = recalcPrintCounts(prev, nextRows, Boolean(appliedSearch));
        const nextReport: OrdersReportResponse = { ...prev, rows: nextRows, counts: nextCounts };
        const targetTab: OrderBoardTab = viewMode === "cargo_query" ? "pending" : viewMode;
        setCachedWarehouseReport(targetTab, appliedSearch, nextReport);
        return nextReport;
      });
      void loadReport(undefined, undefined, true, true);
    },
    [appliedSearch, currentUserName, loadReport, viewMode],
  );

  const handlePrintPicklist = async (scope: "normal" | "bayi", includeAll = false, cursor?: string) => {
    if (!sessionToken || picklistPendingMark) return;
    const reqSeq = ++picklistReqSeqRef.current;
    setPicklistModalScope(scope);
    setPicklistIncludeAll(includeAll);
    setPicklistCursor(cursor);
    setPicklistLoading(true);
    setPicklistData(null);
    setPicklistPrinting(false);
    setPicklistPrintedDone(false);
    setPicklistPendingMark(null);
    setPicklistRetryingMark(false);
    setPicklistFeedback(null);
    setBannerError(null);
    const res = await apiOrdersFetchPicklist(gatewayUrl, sessionToken, scope, includeAll, cursor);
    if (reqSeq !== picklistReqSeqRef.current) return;
    setPicklistLoading(false);
    if (!res.ok || !res.data) {
      setPicklistFeedback({
        type: "error",
        message: res.errorMessage || "Toplama listesi hazırlanamadı.",
      });
      return;
    }
    setPicklistData(res.data);
  };

  const handleExecutePicklistPrint = async () => {
    if (!sessionToken || !picklistData || !picklistModalScope || picklistPrinting || picklistPendingMark) return;
    if (picklistData.orderCount === 0) return;
    const reqSeq = picklistReqSeqRef.current;
    const snapshotData = picklistData;
    const snapshotScope = picklistModalScope;
    setPicklistPrinting(true);
    setPicklistFeedback(null);
    try {
      const flowResult = await runPicklistPrint({
        print: () => printPicklistA5(snapshotData),
        mark: async () => {
          const markRes = await apiOrdersMarkPicklistPrinted(
            gatewayUrl,
            sessionToken,
            snapshotData.orderCodes,
            snapshotScope,
            snapshotData.packageKeys,
          );
          return { ok: markRes.ok, error: markRes.errorMessage };
        },
      });
      const isStale = reqSeq !== picklistReqSeqRef.current;
      if (flowResult.status === "cancelled") {
        return;
      }
      if (flowResult.status === "print_failed") {
        if (!isStale) {
          setPicklistFeedback({
            type: "error",
            message: flowResult.error || "A5 toplama listesi yazdırılamadı.",
          });
        }
        return;
      }
      if (flowResult.status === "marked") {
        applyPicklistMarkedToReport(snapshotData.orderCodes, snapshotData.packageKeys);
        if (!isStale) {
          setPicklistPendingMark(null);
          setPicklistPrintedDone(true);
          setPicklistFeedback({
            type: "success",
            message: "Yazdırıldı olarak kaydedildi (A5)",
            ...(flowResult.printer ? { detail: `Yazıcı: ${flowResult.printer}` } : {}),
          });
        }
        return;
      }
      const markFailedMessage =
        "Liste yazıcıya gönderildi ama yazdırıldı kaydı yapılamadı. Tekrar yazdırmayın, kaydı yeniden deneyin.";
      if (isStale) {
        setBannerError(markFailedMessage);
      } else {
        setPicklistPendingMark({
          orderCodes: snapshotData.orderCodes,
          packageKeys: snapshotData.packageKeys,
          scope: snapshotScope,
          printer: flowResult.printer,
        });
        setPicklistFeedback({
          type: "error",
          message: markFailedMessage,
          ...(flowResult.printer ? { detail: `Yazıcı: ${flowResult.printer}` } : {}),
        });
      }
    } finally {
      if (reqSeq === picklistReqSeqRef.current) {
        setPicklistPrinting(false);
      }
    }
  };

  const handleRetryPicklistMark = async () => {
    if (!sessionToken || !picklistPendingMark || picklistRetryingMark) return;
    const reqSeq = picklistReqSeqRef.current;
    const pending = picklistPendingMark;
    setPicklistRetryingMark(true);
    try {
      const retryResult = await retryPicklistMark({
        mark: async () => {
          const markRes = await apiOrdersMarkPicklistPrinted(
            gatewayUrl,
            sessionToken,
            pending.orderCodes,
            pending.scope,
            pending.packageKeys,
          );
          return { ok: markRes.ok, error: markRes.errorMessage };
        },
      });
      const isStale = reqSeq !== picklistReqSeqRef.current;
      if (retryResult.status === "marked") {
        applyPicklistMarkedToReport(pending.orderCodes, pending.packageKeys);
        if (!isStale) {
          setPicklistPendingMark(null);
          setPicklistPrintedDone(true);
          setPicklistFeedback({
            type: "success",
            message: "Yazdırıldı olarak kaydedildi (A5)",
            ...(pending.printer ? { detail: `Yazıcı: ${pending.printer}` } : {}),
          });
        }
        return;
      }
      const markFailedMessage =
        "Liste yazıcıya gönderildi ama yazdırıldı kaydı yapılamadı. Tekrar yazdırmayın, kaydı yeniden deneyin.";
      if (isStale) {
        setBannerError(markFailedMessage);
      } else {
        setPicklistFeedback({
          type: "error",
          message: markFailedMessage,
          ...(pending.printer ? { detail: `Yazıcı: ${pending.printer}` } : {}),
        });
      }
    } finally {
      if (reqSeq === picklistReqSeqRef.current) {
        setPicklistRetryingMark(false);
      }
    }
  };

  const updateRowPicklistPrintState = useCallback(
    (targetKey: string, printed: boolean, printedAt: string | null, printedBy: string | null) => {
      invalidateOrdersCaches();
      setReport((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) =>
          getOrderRowIdentity(r) === targetKey
            ? { ...r, picklistPrinted: printed, picklistPrintedAt: printedAt, picklistPrintedBy: printedBy }
            : r,
        );
        const nextCounts = recalcPrintCounts(prev, nextRows, Boolean(appliedSearch));
        const nextReport: OrdersReportResponse = { ...prev, rows: nextRows, counts: nextCounts };
        const targetTab: OrderBoardTab = viewMode === "cargo_query" ? "pending" : viewMode;
        setCachedWarehouseReport(targetTab, appliedSearch, nextReport);
        return nextReport;
      });
    },
    [appliedSearch, viewMode],
  );

  const handleMarkSingleBayiPrinted = async (row: UnifiedOrderRow) => {
    if (!sessionToken) return;
    const nowIso = new Date().toISOString();
    const actorLabel = (currentUserName || "").trim() || "-";
    const rowId = getOrderRowIdentity(row);
    const res = await apiOrdersMarkPicklistPrinted(gatewayUrl, sessionToken, [row.orderCode], "bayi", [rowId]);
    if (res.ok) {
      updateRowPicklistPrintState(rowId, true, nowIso, actorLabel);
    } else {
      setBannerError(res.errorMessage || "Yazdırıldı bilgisi kaydedilemedi.");
    }
    void loadReport(undefined, undefined, true, true);
  };

  const handleUnmarkSingleBayiPrinted = async (row: UnifiedOrderRow) => {
    if (!sessionToken) return;
    const ok = window.confirm(`${row.orderCode} bayi siparişinin yazdırıldı işaretini kaldırmak istiyor musunuz?`);
    if (!ok) return;
    const res = await apiOrdersUnmarkPicklistPrinted(gatewayUrl, sessionToken, toOrderTarget(row));
    if (res.ok) {
      updateRowPicklistPrintState(getOrderRowIdentity(row), false, null, null);
      void loadReport(undefined, undefined, true, true);
    } else {
      setBannerError(res.errorMessage || "Yazdırıldı işareti kaldırılamadı.");
    }
  };

  const handleRecalcPicklist = async () => {
    if (!sessionToken) return;
    const res = await apiOrdersRecalcPicklist(gatewayUrl, sessionToken);
    if (res.ok) {
      invalidateOrdersCaches();
      void loadReport(undefined, undefined, true, false);
    } else {
      setBannerError(res.errorMessage || "Tekrar hesaplama başarısız.");
    }
  };

  const handleAckCancel = async (row: UnifiedOrderRow) => {
    if (!sessionToken || busyCancelCode) return;
    const rowId = getOrderRowIdentity(row);
    setBusyCancelCode(rowId);
    setBannerError(null);
    const res = await apiOrdersAckCancellation(gatewayUrl, sessionToken, toOrderTarget(row));
    setBusyCancelCode(null);
    if (!res.ok) {
      setBannerError(res.errorMessage || "İptal 'Görüldü' olarak işaretlenemedi.");
      return;
    }
    const ackedBy = normalizeActorDisplayName(res.data?.acknowledgedBy || currentUserName) || null;
    invalidateOrdersCaches();
    setReport((prev) => {
      if (!prev) return prev;
      const target = prev.rows.find((r) => getOrderRowIdentity(r) === rowId);
      const wasUnacked = Boolean(target && !target.cancelAcknowledged);
      const nextRows = prev.rows.map((r) =>
        getOrderRowIdentity(r) === rowId
          ? { ...r, cancelAcknowledged: true, cancelAcknowledgedBy: ackedBy }
          : r,
      );
      const unacked = !appliedSearch
        ? nextRows.filter((r) => !r.cancelAcknowledged).length
        : Math.max(0, prev.counts.unackedCancels - (wasUnacked ? 1 : 0));
      const nextReport: OrdersReportResponse = {
        ...prev,
        rows: nextRows,
        counts: { ...prev.counts, unackedCancels: unacked },
      };
      setCachedWarehouseReport("cancelled", appliedSearch, nextReport);
      return nextReport;
    });
  };

  const handleDeleteCancel = async (row?: UnifiedOrderRow, all = false) => {
    if (!sessionToken || !isSuperAdmin || busyCancelCode) return;
    if (all && !window.confirm("Tüm iptal kayıtlarını listeden temizlemek istiyor musunuz?")) return;
    if (!all && !row) return;
    const rowId = row ? getOrderRowIdentity(row) : "";
    setBusyCancelCode(all ? "__ALL__" : rowId);
    setBannerError(null);
    const res = await apiOrdersDeleteCancellation(
      gatewayUrl,
      sessionToken,
      all ? { all: true } : { orderCode: row!.orderCode, packageKey: rowId },
    );
    setBusyCancelCode(null);
    if (!res.ok) {
      setBannerError(res.errorMessage || "İptal kaydı silinemedi.");
      return;
    }
    invalidateOrdersCaches();
    setReport((prev) => {
      if (!prev) return prev;
      const removed = all ? null : prev.rows.find((r) => getOrderRowIdentity(r) === rowId);
      const nextRows = all ? [] : prev.rows.filter((r) => getOrderRowIdentity(r) !== rowId);
      const nextCancelled = all
        ? 0
        : !appliedSearch
          ? nextRows.length
          : Math.max(0, prev.counts.cancelled - (removed ? 1 : 0));
      const nextUnacked = all
        ? 0
        : !appliedSearch
          ? nextRows.filter((r) => !r.cancelAcknowledged).length
          : Math.max(0, prev.counts.unackedCancels - (removed && !removed.cancelAcknowledged ? 1 : 0));
      const nextReport: OrdersReportResponse = {
        ...prev,
        rows: nextRows,
        counts: {
          ...prev.counts,
          cancelled: nextCancelled,
          unackedCancels: nextUnacked,
        },
      };
      setCachedWarehouseReport("cancelled", appliedSearch, nextReport);
      return nextReport;
    });
  };

  const handleRunCargoQuery = async () => {
    if (!sessionToken || !cargoQueryInput.trim()) return;
    setCargoQueryLoading(true);
    setBannerError(null);
    const res = await apiOrdersCargoQuery(gatewayUrl, sessionToken, cargoQueryInput.trim());
    setCargoQueryLoading(false);
    if (!res.ok || !res.data) {
      setCargoQueryTrace(null);
      setBannerError(res.errorMessage || "Kargo API sorgusu başarısız.");
      return;
    }
    setCargoQueryTrace(res.data);
  };

  const handleProviderSelect = (prov: OrderChannelProvider) => {
    setNewProvider(prov);
    const meta = PROVIDER_META.find((p) => p.value === prov);
    if (meta) {
      setNewLabel(meta.label);
      setNewPrefix(meta.defaultPrefix);
      setNewColor(meta.defaultColor);
    }
    setNewCreds({});
  };

  const handleSaveChannel = async () => {
    if (!sessionToken || !newLabel.trim()) return;
    setSavingChannel(true);
    const res = await apiOrdersSaveChannel(gatewayUrl, sessionToken, {
      provider: newProvider,
      label: newLabel.trim(),
      codePrefix: newPrefix.trim(),
      badgeColor: newColor,
      isEnabled: true,
      credentials: newCreds,
    });
    setSavingChannel(false);
    if (!res.ok) {
      setBannerError(res.errorMessage || "Bağlantı kaydedilemedi.");
      return;
    }
    setNewCreds({});
    invalidateOrdersCaches();
    void loadChannels();
    void loadReport(undefined, undefined, true, false);
  };

  const handleDeleteChannel = async (id: string, label: string) => {
    if (!sessionToken || !isSuperAdmin) return;
    if (!window.confirm(`"${label}" bağlantısını silmek istiyor musunuz?`)) return;
    const res = await apiOrdersDeleteChannel(gatewayUrl, sessionToken, id);
    if (!res.ok) {
      setBannerError(res.errorMessage || "Bağlantı silinemedi.");
      return;
    }
    invalidateOrdersCaches();
    void loadChannels();
    void loadReport(undefined, undefined, true, false);
  };

  const handleTestChannel = async (id: string) => {
    if (!sessionToken) return;
    setTestingChannelId(id);
    const res = await apiOrdersTestChannel(gatewayUrl, sessionToken, id);
    setTestingChannelId(null);
    if (!res.ok) {
      setBannerError(res.errorMessage || "Bağlantı testi başarısız.");
    }
    void loadChannels();
  };

  const channelOptions = useMemo(() => getOrderChannelOptions(report?.rows ?? []), [report?.rows]);
  const filteredRows: readonly UnifiedOrderRow[] = useMemo(() => {
    const rows = report?.rows ?? [];
    const base =
      viewMode !== "pending"
        ? rows
        : filterOrderChannel(rows, channelFilter).filter((row) => {
            if (carrierFilter !== "all" && row.cargo !== carrierFilter) return false;
            if (barcodeFilter === "printed" && !row.labelPrinted) return false;
            if (barcodeFilter === "unprinted" && row.labelPrinted) return false;
            return true;
          });
    return [...base].sort((a, b) => (b.dateMs || 0) - (a.dateMs || 0));
  }, [report?.rows, viewMode, channelFilter, carrierFilter, barcodeFilter]);

  useEffect(() => {
    if (!report) return;
    if (viewMode === "pending" && channelFilter !== "all" && !channelOptions.some(ch => ch.id === channelFilter)) {
      setChannelFilter("all");
    }
    if (carrierFilter !== "all" && !report.carriers.includes(carrierFilter)) {
      setCarrierFilter("all");
    }
  }, [report, viewMode, channelOptions, channelFilter, carrierFilter]);

  const keyedFilteredRows = useMemo(() => {
    const seen = new Map<string, number>();
    return filteredRows.map((row) => {
      const baseKey = getOrderRowIdentity(row);
      const occ = seen.get(baseKey) ?? 0;
      seen.set(baseKey, occ + 1);
      const rowKey = occ === 0 ? baseKey : `${baseKey}#${occ}`;
      return { row, rowKey };
    });
  }, [filteredRows]);

  const [zplPreviewUrl, setZplPreviewUrl] = useState("");
  const [zplRenderError, setZplRenderError] = useState("");
  const [zplRenderResult, setZplRenderResult] = useState<ZplRenderResult | null>(null);
  useEffect(() => {
    let cancelled = false;
    setZplPreviewUrl("");
    setZplRenderError("");
    setZplRenderResult(null);
    if (labelData?.format === "zpl" && labelData.zpl) {
      void renderZplToResultAsync(
        labelData.zpl,
        labelData.zplSize,
        labelData.zplRotation,
        buildZplRenderOptionsForLabel(labelData),
      ).then((res) => {
        if (cancelled) return;
        setZplRenderResult(res);
        if (res.ok && res.dataUrl) {
          setZplPreviewUrl(res.dataUrl);
          setZplRenderError("");
        } else {
          setZplPreviewUrl("");
          setZplRenderError(res.error || "ZPL etiketindeki zorunlu barkod çizilemedi.");
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [labelData]);

  const zplFit = labelData?.format === "zpl" && zplRenderResult
    ? resolveZplPrintMargin(zplRenderResult, { offsetXMm: marginX, offsetYMm: marginY, scalePct: marginScale })
    : null;
  const zplEffectiveError = zplRenderError || (zplFit && !zplFit.ok ? zplFit.error || "Etiket basılamıyor." : "");

  // DHL varış şubesi eşleşmesi bekleniyorsa 5 saniye sonra otomatik tekrar dene
  useEffect(() => {
    if (!labelModalTarget || !labelData?.pendingBranch || labelLoading) return;
    const timer = window.setTimeout(() => {
      void handleOpenLabelModal(labelModalTarget, true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [labelModalTarget, labelData?.pendingBranch, labelLoading]);

  // Tabloda 'Barkod oluşturuluyor...' durumundaki siparişleri arka planda kontrol edip resmi barkod çıkınca normal butona çevir
  useEffect(() => {
    if (viewMode !== "pending" || !sessionToken || !isLiveMode || labelModalTarget || pendingBarcodeOrders.size === 0) {
      return;
    }
    const entries = Array.from(pendingBarcodeOrders.entries()).slice(0, 3);
    const timer = window.setTimeout(() => {
      void Promise.all(
        entries.map(async ([key, target]) => {
          const res = await apiOrdersFetchCargoLabel(gatewayUrl, sessionToken, target, true);
          if (res.ok && res.data && res.data.official && !res.data.pendingBranch) {
            setPendingBarcodeOrders((prev) => {
              if (!prev.has(key)) return prev;
              const next = new Map(prev);
              next.delete(key);
              return next;
            });
          }
        }),
      );
    }, 20000);
    return () => window.clearTimeout(timer);
  }, [viewMode, sessionToken, isLiveMode, labelModalTarget, pendingBarcodeOrders, gatewayUrl]);

  const counts = report?.counts ?? {
    pending: 0,
    done: 0,
    errors: 0,
    cancelled: 0,
    unprintedNormal: 0,
    unprintedBayi: 0,
    unackedCancels: 0,
  };

  if (!canUseLive) {
    return (
      <section className="card">
        <div className="empty-state">
          <strong>Siparişler Modülü Canlı Bağlantı Gerektirir</strong>
          <span>
            Çok kanallı sipariş akışı, A5 toplama listeleri ve 100x150mm kargo barkodları için Cloudflare Gateway oturumu ile giriş yapın.
          </span>
        </div>
      </section>
    );
  }

  return (
    <div className="orders-shell">
      {/* Depo Özet KPI Şeridi */}
      <div className="sales-kpi-grid">
        <button
          type="button"
          className={`card sales-kpi-card accent-info${viewMode === "pending" ? " active" : ""}`}
          onClick={() => setViewMode("pending")}
        >
          <span className="sales-kpi-label">Bekleyen Emir</span>
          <strong className="sales-kpi-value" style={{ color: "var(--accent)" }}>
            {counts.pending}
          </strong>
          <span className="sales-kpi-sub">Hazırlanacak & barkod bekleyen</span>
        </button>

        <button
          type="button"
          className="card sales-kpi-card accent-success"
          onClick={() => void handlePrintPicklist("normal", false)}
        >
          <span className="sales-kpi-label">Yazdırılacak Normal</span>
          <strong className="sales-kpi-value" style={{ color: "#16a34a" }}>
            {counts.unprintedNormal}
          </strong>
          <span className="sales-kpi-sub">A5 toplama listesi için hazır</span>
        </button>

        <button
          type="button"
          className="card sales-kpi-card accent-warn"
          onClick={() => void handlePrintPicklist("bayi", false)}
        >
          <span className="sales-kpi-label">Yazdırılacak Bayi</span>
          <strong className="sales-kpi-value" style={{ color: "#d97706" }}>
            {counts.unprintedBayi}
          </strong>
          <span className="sales-kpi-sub">Bayi toplama listesi</span>
        </button>

        <button
          type="button"
          className={`card sales-kpi-card accent-danger${viewMode === "cancelled" ? " active" : ""}`}
          onClick={() => setViewMode("cancelled")}
        >
          <span className="sales-kpi-label">Müşteri İptal</span>
          <strong className="sales-kpi-value" style={{ color: "#dc2626" }}>
            {counts.unackedCancels}
          </strong>
          <span className="sales-kpi-sub">Onay bekleyen iptal uyarısı</span>
        </button>
      </div>

      {/* Üst Arama & Bağlantı Çubuğu */}
      <section className="card orders-toolbar-card">
        <div className="orders-top-row">
          <div className="orders-search-wrap">
            <input
              className="input orders-search-input"
              type="search"
              value={searchInput}
              placeholder="Sipariş no, sipariş ad-soyad veya fatura ad-soyad ara..."
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setAppliedSearch(searchInput.trim());
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setAppliedSearch(searchInput.trim())}
              disabled={loading}
            >
              Ara
            </button>
            {appliedSearch && (
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setSearchInput("");
                  setAppliedSearch("");
                }}
              >
                Temizle
              </button>
            )}
          </div>

          <div className="orders-top-actions">
            {syncing ? (
              <span className="orders-sync-pill">Güncelleniyor...</span>
            ) : (
              <span className="sales-updated-text" title="Siparişler her 5 dakikada bir otomatik güncellenir">
                Otomatik: 5 dk
                {report?.fetchedAt
                  ? ` · ${new Date(report.fetchedAt).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}`
                  : ""}
              </span>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void loadReport(undefined, undefined, true, false)}
              disabled={loading || syncing}
            >
              {loading ? "Yükleniyor..." : "Yenile"}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => (onOpenChannels ? onOpenChannels() : setChannelsModalOpen(true))}
            >
              Mağaza & Pazaryeri Bağlantıları
            </button>
          </div>
        </div>

        {/* Sekmeler & İşlem Butonları */}
        <div className="orders-actions-row">
          <div className="orders-tabs-group">
            <button
              type="button"
              className={`orders-tab-btn${viewMode === "pending" ? " active" : ""}`}
              onClick={() => setViewMode("pending")}
            >
              Bekleyen siparişler ({counts.pending})
            </button>
            <button
              type="button"
              className={`orders-tab-btn${viewMode === "cargo_query" ? " active" : ""}`}
              onClick={() => setViewMode("cargo_query")}
            >
              Kargo API Sorgu
            </button>
          </div>

          <div className="orders-ops-group">
            <button
              type="button"
              className={`orders-op-btn orders-op-print${counts.unprintedNormal > 0 ? " pulse-green" : ""}`}
              onClick={() => void handlePrintPicklist("normal", false)}
              disabled={loading}
              title="Henüz yazdırılmamış normal siparişleri A5 toplama listesi olarak yazdırır"
            >
              Siparişleri Yazdır ({counts.unprintedNormal})
            </button>
            <button
              type="button"
              className={`orders-op-btn orders-op-print${counts.unprintedBayi > 0 ? " pulse-green" : ""}`}
              onClick={() => void handlePrintPicklist("bayi", false)}
              disabled={loading}
              title="Henüz yazdırılmamış bayi siparişlerini A5 toplama listesi olarak yazdırır"
            >
              Bayi Siparişleri Yazdır ({counts.unprintedBayi})
            </button>
            <button
              type="button"
              className="orders-op-btn orders-op-neutral"
              onClick={() => void handleRecalcPicklist()}
              disabled={loading}
              title="Kargo barkodu basılmamış normal siparişlerin toplama sayacını yeniden hesaplar"
            >
              Tekrar Hesapla
            </button>
            <button
              type="button"
              className={`orders-op-btn orders-op-danger${counts.unackedCancels > 0 ? " pulse-red" : ""}${viewMode === "cancelled" ? " active-danger" : ""}`}
              onClick={() => setViewMode("cancelled")}
            >
              Müşteri İptal ({counts.unackedCancels})
            </button>
          </div>
        </div>

        {/* Filtre Çubuğu (Bekleyen Emirler) */}
        {viewMode === "pending" && (
          <div className="orders-filter-bar">
            <label className="orders-filter-item">
              <span>Kanal</span>
              <select className="input" value={channelFilter} onChange={(e) => setChannelFilter(e.target.value)}>
                <option value="all">Tüm kanallar</option>
                {channelOptions.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="orders-filter-item">
              <span>Kargo</span>
              <select className="input" value={carrierFilter} onChange={(e) => setCarrierFilter(e.target.value)}>
                <option value="all">Tüm kargolar</option>
                {(report?.carriers ?? []).map((cr) => (
                  <option key={cr} value={cr}>
                    {cr}
                  </option>
                ))}
              </select>
            </label>

            <label className="orders-filter-item">
              <span>Barkod</span>
              <select
                className="input"
                value={barcodeFilter}
                onChange={(e) => setBarcodeFilter(e.target.value as "all" | "printed" | "unprinted")}
              >
                <option value="all">Tümü</option>
                <option value="unprinted">Barkod Basılmayanlar</option>
                <option value="printed">Barkod Basılanlar</option>
              </select>
            </label>
          </div>
        )}
      </section>

      {/* Uyarı & Bilgi Mesajları */}
      {bannerError && (
        <div className="orders-alert orders-alert-error">
          <span>{bannerError}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setBannerError(null)}>
            Kapat
          </button>
        </div>
      )}

      {(report?.warnings ?? []).length > 0 && (
        <div className="orders-alert orders-alert-warn">
          <span>{(report?.warnings ?? []).join(" | ")}</span>
        </div>
      )}

      {/* KARGO API SORGU PANELİ */}
      {viewMode === "cargo_query" ? (
        <section className="card">
          <div className="orders-query-bar">
            <input
              className="input"
              style={{ flex: 1 }}
              value={cargoQueryInput}
              placeholder="Sipariş kodu girin (örn. TS2312111664, TY-11972969557, HB-4573034683)..."
              onChange={(e) => setCargoQueryInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRunCargoQuery();
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleRunCargoQuery()}
              disabled={cargoQueryLoading}
            >
              {cargoQueryLoading ? "Sorgulanıyor..." : "API Sorgula"}
            </button>
            {cargoQueryTrace && (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  void navigator.clipboard.writeText(JSON.stringify(cargoQueryTrace, null, 2));
                }}
              >
                Tümünü Kopyala
              </button>
            )}
          </div>

          {cargoQueryTrace ? (
            <div className="orders-trace-list">
              <div className="orders-trace-meta">
                <strong>{cargoQueryTrace.orderCode}</strong> · {cargoQueryTrace.channelLabel} · Kargo:{" "}
                <strong>{cargoQueryTrace.cargo}</strong> · Takip:{" "}
                <code>{cargoQueryTrace.trackingNumber || "-"}</code>
              </div>
              {cargoQueryTrace.steps.map((step, idx) => (
                <div key={`${step.title}-${idx}`} className="orders-trace-step">
                  <div className="orders-trace-head">
                    <span className={`orders-status-pill ${step.ok ? "ok" : "err"}`}>
                      {step.method} {step.status}
                    </span>
                    <strong>{step.title}</strong>
                    <span className="muted">{step.durationMs} ms</span>
                  </div>
                  <div className="orders-trace-url">{step.url}</div>
                  <pre className="orders-trace-pre">
                    {`REQUEST:\n${step.requestPreview}\n\nRESPONSE:\n${step.responsePreview}`}
                  </pre>
                </div>
              ))}
            </div>
          ) : (
            <div className="empty-state">
              Bir sipariş kodu girerek pazaryeri ortak barkod veya kargo API yanıt adımlarını canlı inceleyebilirsiniz.
            </div>
          )}
        </section>
      ) : (
        /* SİPARİŞ TABLOSU */
        <section className="card orders-table-card">
          {viewMode === "cancelled" && isSuperAdmin && filteredRows.length > 0 && (
            <div className="orders-cancel-bar">
              <span>
                İptal edilen siparişler işlem aşaması ve iptal nedeniyle izlenir. Görüldü işaretlenenler 2 iş günü (Cmt–Paz hariç) sonra otomatik silinir.
              </span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void handleDeleteCancel(undefined, true)}
              >
                Tümünü Temizle
              </button>
            </div>
          )}

          {viewMode === "cancelled" && report?.hasMore && (
            <div className="orders-alert orders-alert-warn" style={{ display: "block" }}>
              İlk 500 iptal gösteriliyor. Diğerleri için sipariş numarasıyla arayın.
            </div>
          )}

          {filteredRows.length === 0 ? (
            <div className="empty-state">
              {loading
                ? "Siparişler bağlı kanallardan çekiliyor..."
                : "Gösterilecek kayıt bulunamadı. Sağ üstten Mağaza & Pazaryeri Bağlantıları ekleyebilirsiniz."}
            </div>
          ) : (
            <div className="orders-table-wrap">
              <table className="table orders-table">
                <thead>
                  <tr>
                    <th>Sipariş</th>
                    <th>Kanal</th>
                    <th>{viewMode === "cancelled" ? "Tespit zamanı" : "Sipariş tarihi"}</th>
                    <th>Ad - Soyad</th>
                    {viewMode === "cancelled" ? (
                      <>
                        <th>Kargo firması</th>
                        <th>İptal aşaması</th>
                        <th>Onay</th>
                        <th>Sil</th>
                      </>
                    ) : (
                      <>
                        <th>Desi</th>
                        <th>Kargo firması</th>
                        <th>Kargo barkodu</th>
                      </>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {keyedFilteredRows.map(({ row, rowKey }) => {
                    const rowId = getOrderRowIdentity(row);
                    const isExpanded = expandedRowKey === rowKey;
                    const detail = detailCache[rowKey];
                    return (
                      <Fragment key={rowKey}>
                        <tr className={isExpanded ? "orders-row-expanded" : ""}>
                          <td>
                            <button
                              type="button"
                              className="orders-expand-btn"
                              onClick={() => void handleToggleExpand(rowKey, row)}
                            >
                              <span className="orders-caret">{isExpanded ? "▾" : "▸"}</span>
                              <span className="orders-code-text">{row.orderCode}</span>
                            </button>
                          </td>
                          <td>
                            <span
                              className="orders-channel-pill"
                              style={{
                                borderColor: row.channelColor,
                                color: row.channelColor,
                                backgroundColor: `${row.channelColor}18`,
                              }}
                            >
                              {row.channelLabel}
                            </span>
                          </td>
                          <td className="orders-date-cell tabular-nums">{row.dateStr}</td>
                          <td>
                            <div className="orders-customer-main" title={row.customerName}>
                              {row.customerName}
                            </div>
                            {row.customerSub && (
                              <div className="orders-customer-sub" title={row.customerSub}>
                                {row.customerSub}
                              </div>
                            )}
                            {viewMode === "cancelled" && row.cancelReason && (
                              <div className="orders-error-sub">İptal nedeni: {row.cancelReason}</div>
                            )}
                            {row.errorMessage && <div className="orders-error-sub">{row.errorMessage}</div>}
                          </td>
                          {viewMode === "cancelled" ? (
                            <>
                              <td className="orders-cargo-cell">
                                {row.cargo && row.cargo !== "-" ? row.cargo : "—"}
                              </td>
                              <td>
                                <span className="orders-stage-badge">{row.cancelStage || "İşlem yapılmadı"}</span>
                              </td>
                              <td>
                                {!row.cancelAcknowledged ? (
                                  <button
                                    type="button"
                                    className="orders-mini-btn ok"
                                    disabled={busyCancelCode === rowId}
                                    onClick={() => void handleAckCancel(row)}
                                  >
                                    {busyCancelCode === rowId ? "..." : "✓ Görüldü"}
                                  </button>
                                ) : (
                                  <span className="orders-acked-text">
                                    ✓ Görüldü
                                    {normalizeActorDisplayName(row.cancelAcknowledgedBy)
                                      ? ` · ${normalizeActorDisplayName(row.cancelAcknowledgedBy)}`
                                      : ""}
                                  </span>
                                )}
                              </td>
                              <td>
                                {isSuperAdmin ? (
                                  <button
                                    type="button"
                                    className="orders-mini-btn err"
                                    disabled={busyCancelCode === rowId}
                                    onClick={() => void handleDeleteCancel(row, false)}
                                  >
                                    Sil
                                  </button>
                                ) : (
                                  <span className="orders-muted-status">—</span>
                                )}
                              </td>
                            </>
                          ) : (
                            <>
                              <td className="orders-desi-cell">
                                <span className="sales-qty-pill">{row.desi > 0 ? row.desi : "—"}</span>
                              </td>
                              <td className="orders-cargo-cell">{row.cargo}</td>
                              <td>
                                {row.isBayi ? (
                              <div className="orders-barcode-cell">
                                <span className="orders-bayi-badge">BAYİ SİPARİŞİ</span>
                                {row.picklistPrinted ? (
                                  <span className="orders-printed-tick-wrap">
                                    <button
                                      type="button"
                                      className="orders-printed-pill"
                                      title={`Siparişler yazdırıldı\nTarih / Saat: ${formatPrintDateTime(row.picklistPrintedAt)}\nKullanıcı: ${row.picklistPrintedBy || "-"}\n(Kaldırmak için tıklayın)`}
                                      onClick={() => void handleUnmarkSingleBayiPrinted(row)}
                                    >
                                      ✓ Siparişler Yazdırıldı
                                    </button>
                                    <span className="orders-printed-tooltip" role="tooltip">
                                      <strong>Siparişler Yazdırıldı</strong>
                                      <span>Tarih: {formatPrintDateTime(row.picklistPrintedAt)}</span>
                                      <span>Kullanıcı: {row.picklistPrintedBy || "-"}</span>
                                      <em>Kaldırmak için tıklayın</em>
                                    </span>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    className="orders-bayi-mark-btn"
                                    onClick={() => void handleMarkSingleBayiPrinted(row)}
                                  >
                                    Yazdırıldı İşaretle
                                  </button>
                                )}
                              </div>
                            ) : row.canPrintLabel || row.labelPrinted ? (
                              <div className="orders-barcode-cell">
                                {row.canPrintLabel && (() => {
                                  const isGenerating =
                                    (labelLoading && (labelModalTarget?.packageKey || labelModalTarget?.orderCode) === rowId) ||
                                    pendingBarcodeOrders.has(rowId);
                                  return (
                                    <button
                                      type="button"
                                      className={`orders-barcode-btn${isGenerating ? " orders-barcode-btn-pending" : ""}`}
                                      title={
                                        isGenerating
                                          ? "Resmi kargo barkodu DHL/kargo tarafında hazırlanıyor — durumu görmek için tıklayın"
                                          : "Resmi kargo barkodunu aç"
                                      }
                                      onClick={() => void handleOpenLabelModal(toOrderTarget(row), false)}
                                    >
                                      {isGenerating ? (
                                        <svg
                                          className="orders-barcode-spinner"
                                          viewBox="0 0 24 24"
                                          fill="none"
                                          stroke="currentColor"
                                          strokeWidth="2.2"
                                          strokeLinecap="round"
                                          aria-hidden="true"
                                        >
                                          <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                                        </svg>
                                      ) : (
                                        <svg
                                          viewBox="0 0 24 24"
                                          fill="none"
                                          stroke="currentColor"
                                          strokeWidth="2"
                                          strokeLinecap="round"
                                          strokeLinejoin="round"
                                          aria-hidden="true"
                                        >
                                          <polyline points="6 9 6 2 18 2 18 9" />
                                          <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                                          <rect x="6" y="14" width="12" height="8" />
                                        </svg>
                                      )}
                                      <span>{isGenerating ? "Barkod oluşturuluyor..." : "Kargo barkodu"}</span>
                                    </button>
                                  );
                                })()}
                                {row.labelPrinted && (
                                  <span className="orders-printed-tick-wrap">
                                    <button
                                      type="button"
                                      className="orders-printed-tick"
                                      aria-label={`Barkod yazdırıldı: ${formatPrintDateTime(row.labelPrintedAt)} · ${row.labelPrintedBy || "-"}`}
                                      title={`Barkod yazdırıldı\nTarih / Saat: ${formatPrintDateTime(row.labelPrintedAt)}\nKullanıcı: ${row.labelPrintedBy || "-"}\n(Sıfırlamak için tıklayın)`}
                                      onClick={() => void handleResetPrintTick(row)}
                                    >
                                      ✓
                                    </button>
                                    <span className="orders-printed-tooltip" role="tooltip">
                                      <strong>Barkod Yazdırıldı</strong>
                                      <span>Tarih: {formatPrintDateTime(row.labelPrintedAt)}</span>
                                      <span>Kullanıcı: {row.labelPrintedBy || "-"}</span>
                                      <em>Sıfırlamak için tıklayın</em>
                                    </span>
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="orders-muted-status">
                                {row.labelBlockedReason || "Kargo Hazır bekleniyor"}
                              </span>
                            )}
                              </td>
                            </>
                          )}
                        </tr>
                        {isExpanded && (
                          <tr key={`${rowKey}-detail`} className="orders-detail-row">
                            <td colSpan={viewMode === "cancelled" ? 8 : 7}>
                              {detailLoadingCode === rowKey ? (
                                <div className="orders-detail-loading">Sipariş kalemleri yükleniyor...</div>
                              ) : detail ? (
                                <div className="orders-detail-box">
                                  {detail.items.length > 0 ? (
                                    <table className="orders-subtable">
                                      <thead>
                                        <tr>
                                          <th>Ürün Adı</th>
                                          <th>Varyant</th>
                                          <th>Barkod / SKU</th>
                                          <th style={{ textAlign: "right" }}>Adet</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {detail.items.map((it, i) => (
                                          <tr key={`${it.barcode}-${i}`}>
                                            <td>{it.productName}</td>
                                            <td>{it.variant || "-"}</td>
                                            <td>
                                              <code>{it.barcode || it.sku || "-"}</code>
                                            </td>
                                            <td style={{ textAlign: "right", fontWeight: 700 }}>{it.qty}</td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  ) : (
                                    <div className="orders-detail-loading">Bu sipariş için satır kalemi dönmedi.</div>
                                  )}
                                </div>
                              ) : (
                                <div className="orders-detail-loading">Detay bulunamadı.</div>
                              )}
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* KARGO BARKODU ÖNİZLEME & YAZDIRMA MODALI */}
      {labelModalOrder && (
        <div className="modal-backdrop" onClick={closeLabelModal}>
          <div className="modal-panel orders-label-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0, fontSize: "16px" }}>
                  Kargo Barkodu — {labelModalOrder}
                  {labelData?.customerName ? ` · ${labelData.customerName}` : ""}
                </h3>
                {labelData && (
                  <p className="muted" style={{ margin: "4px 0 0", fontSize: "12.5px" }}>
                    {labelData.source} · {labelData.cargo} · Takip: {labelData.trackingNumber || "-"}
                  </p>
                )}
              </div>
              <button type="button" className="btn btn-secondary" disabled={labelPrinting} onClick={closeLabelModal}>
                Kapat
              </button>
            </div>

            <div className="modal-body">
            {labelLoading || !labelData ? (
              <div
                className="empty-state"
                style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: "10px", width: "100%" }}
              >
                <svg
                  className="orders-barcode-spinner"
                  style={{ width: "18px", height: "18px" }}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                </svg>
                <span>Barkod oluşturuluyor...</span>
              </div>
            ) : (
              <div className="orders-label-body">
                {labelData.note && (
                  <div
                    className="alert"
                    style={{
                      marginBottom: "12px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      fontSize: "12.5px",
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "9px",
                      background: labelData.pendingBranch ? "rgba(234,179,8,0.12)" : "rgba(239,68,68,0.08)",
                      border: labelData.pendingBranch
                        ? "1px solid rgba(234,179,8,0.35)"
                        : "1px solid rgba(239,68,68,0.28)",
                    }}
                  >
                    {labelData.pendingBranch && (
                      <svg
                        className="orders-barcode-spinner"
                        style={{ width: "16px", height: "16px", flexShrink: 0, marginTop: "2px" }}
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2.2"
                        strokeLinecap="round"
                        aria-hidden="true"
                      >
                        <path d="M21 12a9 9 0 1 1-6.219-8.56" />
                      </svg>
                    )}
                    <span>
                      {labelData.note}
                      {labelData.pendingBranch ? " (5 sn sonra otomatik tekrar denenecek...)" : ""}
                    </span>
                  </div>
                )}
                <div className="orders-label-preview">
                  {labelData.format === "png" && labelData.imageDataUrl ? (
                    <img src={labelData.imageDataUrl} alt="Kargo Barkodu" className="orders-label-img" />
                  ) : labelData.format === "zpl" && zplEffectiveError ? (
                    <div
                      className="alert-error"
                      style={{ padding: "14px", margin: "10px", borderRadius: "8px", fontSize: "13px" }}
                    >
                      <strong>Barkod Çizim Hatası:</strong> {zplEffectiveError}
                    </div>
                  ) : labelData.format === "zpl" && zplPreviewUrl ? (
                    <img src={zplPreviewUrl} alt="ZPL Kargo Barkodu" className="orders-label-img" />
                  ) : isDhlOfficialLabelBlocked(labelData) ? (
                    <div
                      role="alert"
                      style={{
                        padding: "14px",
                        borderRadius: "8px",
                        background: "rgba(239, 68, 68, 0.14)",
                        border: "1px solid rgba(239, 68, 68, 0.45)",
                        color: "#fecaca",
                        fontSize: "13px",
                        lineHeight: 1.5,
                      }}
                    >
                      <strong>Resmi DHL Barkodu Alınamadı:</strong>{" "}
                      {labelData.note || "Basit Code128 referans etiketi resmi DHL barkodu yerine yazdırılamaz."}
                    </div>
                  ) : labelData.fallbackData ? (
                    <div className="orders-fb-preview">
                      <div className="orders-fb-head">
                        <strong>{labelData.fallbackData.cargo}</strong>
                        <span>DESİ: {labelData.fallbackData.desi}</span>
                      </div>
                      <div
                        className="orders-fb-svg"
                        dangerouslySetInnerHTML={{
                          __html: buildCode128Svg(
                            labelData.fallbackData.trackingNumber || labelData.fallbackData.orderCode,
                            64,
                            2,
                          ),
                        }}
                      />
                      <div className="orders-fb-code">
                        {labelData.fallbackData.trackingNumber || labelData.fallbackData.orderCode}
                      </div>
                      <div className="orders-fb-info">
                        <div>
                          <strong>Alıcı:</strong> {labelData.fallbackData.customerName}
                        </div>
                        {labelData.fallbackData.addressSummary && <div>{labelData.fallbackData.addressSummary}</div>}
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="orders-label-controls">
                  <div className="orders-margin-grid">
                    <label>
                      <span>Yatay (X mm)</span>
                      <input
                        type="number"
                        className="input"
                        value={marginX}
                        onChange={(e) => setMarginX(Number(e.target.value) || 0)}
                      />
                    </label>
                    <label>
                      <span>Dikey (Y mm)</span>
                      <input
                        type="number"
                        className="input"
                        value={marginY}
                        onChange={(e) => setMarginY(Number(e.target.value) || 0)}
                      />
                    </label>
                    <label>
                      <span>Ölçek (%)</span>
                      <input
                        type="number"
                        className="input"
                        min={70}
                        max={130}
                        value={marginScale}
                        onChange={(e) => setMarginScale(Number(e.target.value) || 100)}
                      />
                    </label>
                  </div>

                  {zplFit?.adjusted && (
                    <small role="status">
                      Taşmayı önlemek için bu baskıda X {Number(zplFit.margin.offsetXMm.toFixed(2))} mm,
                      Y {Number(zplFit.margin.offsetYMm.toFixed(2))} mm kullanılacak. Kayıtlı ayarlar değişmedi.
                    </small>
                  )}
                  {labelData.format === "zpl" && zplRenderResult?.warnings && zplRenderResult.warnings.length > 0 && (
                    <div
                      role="status"
                      style={{
                        padding: "8px 10px",
                        borderRadius: "8px",
                        fontSize: "12px",
                        background: "rgba(245, 158, 11, 0.14)",
                        border: "1px solid rgba(245, 158, 11, 0.45)",
                        color: "#fde68a",
                      }}
                    >
                      <strong>Grafik / Logo Uyarısı:</strong> {zplRenderResult.warnings.join(" ")}
                    </div>
                  )}
                  <div className="orders-label-btn-row">
                    {isDhlOfficialLabelBlocked(labelData) ? (
                      <button type="button" className="btn btn-primary" disabled>
                        Resmi DHL Etiketi Gerekli
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={`btn ${labelPrintFeedback?.type === "success" ? "btn-success" : "btn-primary"}`}
                        disabled={labelPrinting || Boolean(labelData.format === "zpl" && zplEffectiveError)}
                        onClick={() => void handlePrintCurrentLabel()}
                      >
                        {labelPrinting
                          ? "Yazdırılıyor..."
                          : labelData.printedAt
                            ? "✓ Tekrar Yazdır (100x150mm)"
                            : "Yazdır (100x150mm)"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={labelPrinting}
                      onClick={() => labelModalTarget && void handleOpenLabelModal(labelModalTarget, true)}
                    >
                      API&apos;den Yenile
                    </button>
                    <button type="button" className="btn btn-ghost" onClick={() => void handleSaveLabelMargin()}>
                      Marjı Kaydet
                    </button>
                  </div>

                  {labelPrintFeedback ? (
                    <div
                      className={`orders-label-feedback ${
                        labelPrintFeedback.type === "success" ? "is-success" : "is-error"
                      }`}
                    >
                      <strong>
                        {labelPrintFeedback.type === "success" ? "✓ " : "! "}
                        {labelPrintFeedback.message}
                      </strong>
                      {labelPrintFeedback.detail && <span>{labelPrintFeedback.detail}</span>}
                    </div>
                  ) : labelData.printedAt ? (
                    <div className="orders-label-feedback is-success">
                      <strong>✓ Bu barkod daha önce yazdırıldı</strong>
                      <span>
                        {formatPrintDateTime(labelData.printedAt)} · {labelData.printedBy || "-"}
                      </span>
                    </div>
                  ) : null}
                </div>
              </div>
            )}
            </div>
          </div>
        </div>
      )}

      {/* SİPARİŞ TOPLAMA LİSTESİ (A5) ÖNİZLEME & YAZDIRMA MODALI */}
      {picklistModalScope && (
        <div className="modal-backdrop" onClick={closePicklistModal}>
          <div className="modal-panel orders-picklist-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h3 className="orders-picklist-modal-title">
                {picklistModalScope === "bayi"
                  ? "Bayi Sipariş Toplama Listesi (A5)"
                  : "Sipariş Toplama Listesi (A5)"}
              </h3>
              <button type="button" className="btn btn-secondary" onClick={closePicklistModal}>
                Kapat
              </button>
            </div>

            <div className="modal-body orders-picklist-body">
              {(() => {
                const incompleteList = picklistData?.incompletePackages ?? [];
                const batchCount = picklistData ? picklistData.orderCount + incompleteList.length : 0;
                const hasNextGroup = Boolean(picklistData?.nextCursor);
                const hasIncomplete = incompleteList.length > 0;
                const hasPendingMark = Boolean(picklistPendingMark);
                const actionLocked = picklistLoading || picklistPrinting || hasPendingMark || picklistRetryingMark;
                return (
                  <>
                    <div className="orders-picklist-toolbar">
                      <div className="orders-picklist-toolbar-row">
                        {picklistData && picklistData.orderCount > 0 && (
                          <button
                            type="button"
                            className={`orders-picklist-print-btn ${picklistPrintedDone ? "is-printed" : ""}`}
                            disabled={actionLocked}
                            onClick={() => void handleExecutePicklistPrint()}
                          >
                            {picklistPrinting
                              ? "Yazdırılıyor..."
                              : picklistPrintedDone
                                ? `✓ Tekrar Yazdır (A5 · ${picklistData.orderCount} sipariş / ${picklistData.totalQty} adet)`
                                : `🖨️ Yazdır (A5 · ${picklistData.orderCount} sipariş / ${picklistData.totalQty} adet)`}
                          </button>
                        )}
                        {hasPendingMark && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={picklistRetryingMark}
                            onClick={() => void handleRetryPicklistMark()}
                          >
                            {picklistRetryingMark ? "Kaydediliyor..." : "Kaydı yeniden dene"}
                          </button>
                        )}
                        {picklistFeedback ? (
                          <span
                            className={`orders-picklist-status ${
                              picklistFeedback.type === "success" ? "is-ok" : "is-err"
                            }`}
                          >
                            {picklistFeedback.type === "success" ? "✓ " : "! "}
                            {picklistFeedback.message}
                            {picklistFeedback.detail ? ` · ${picklistFeedback.detail}` : ""}
                          </span>
                        ) : (
                          <span className="orders-picklist-info">
                            {picklistIncludeAll
                              ? "Tüm bekleyen siparişler gösteriliyor."
                              : picklistModalScope === "bayi"
                                ? "Henüz yazdırılmamış yeni bayi siparişleri."
                                : "Kargo barkodu ve listesi henüz yazdırılmamış yeni siparişler."}
                          </span>
                        )}
                      </div>
                      <div className="orders-picklist-toolbar-row">
                        {!picklistIncludeAll ? (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={actionLocked}
                            onClick={() => void handlePrintPicklist(picklistModalScope, true)}
                          >
                            Önceki yazdırılanları da göster
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={actionLocked}
                            onClick={() => void handlePrintPicklist(picklistModalScope, false)}
                          >
                            Sadece yeni siparişleri göster
                          </button>
                        )}
                        <button type="button" className="btn btn-secondary" onClick={closePicklistModal}>
                          Kapat
                        </button>
                      </div>
                    </div>

                    {!picklistLoading && (picklistData?.warnings ?? []).length > 0 && (
                      <div className="orders-alert orders-alert-warn" style={{ display: "block" }}>
                        <strong>Dikkat:</strong>
                        <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
                          {(picklistData?.warnings ?? []).map((w, idx) => (
                            <li key={idx}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {!picklistLoading && picklistData && hasNextGroup && (
                      <div className="orders-picklist-banner orders-picklist-banner-info">
                        <span>
                          Toplam {picklistData.totalCount ?? batchCount} paket. Bu grupta {batchCount} paket var,{" "}
                          {picklistData.remainingCount ?? 0} paket kaldı.
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={actionLocked}
                          onClick={() =>
                            void handlePrintPicklist(
                              picklistModalScope,
                              picklistIncludeAll,
                              picklistData.nextCursor || undefined,
                            )
                          }
                        >
                          Sonraki grup
                        </button>
                      </div>
                    )}

                    {!picklistLoading && picklistData && hasIncomplete && (
                      <div className="orders-picklist-banner orders-picklist-banner-warn">
                        <div className="orders-picklist-banner-head">
                          <span>
                            {incompleteList.length} siparişin ürün bilgisi alınamadı. Bu siparişler listeye ve
                            yazdırıldı kaydına eklenmedi.
                          </span>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={actionLocked}
                            onClick={() =>
                              void handlePrintPicklist(picklistModalScope, picklistIncludeAll, picklistCursor)
                            }
                          >
                            Yeniden dene
                          </button>
                        </div>
                        <ul className="orders-picklist-incomplete-list">
                          {incompleteList.map((pkg) => (
                            <li key={pkg.packageKey}>
                              <strong>{pkg.orderCode}</strong> ({pkg.channelLabel})
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {picklistLoading ? (
                      <div className="orders-picklist-empty">
                        <h4>Toplama listesi hazırlanıyor...</h4>
                        <p>Bekleyen sipariş kalemleri toplanıyor.</p>
                      </div>
                    ) : !picklistData || (picklistData.orderCount === 0 && !hasIncomplete && !hasNextGroup) ? (
                      <div className="orders-picklist-empty">
                        <h4>Yeni yazdırılacak sipariş yok</h4>
                        <p>
                          {picklistIncludeAll
                            ? "Şu anda bekleyen sipariş bulunmuyor."
                            : "Bekleyen siparişlerin toplama listesi daha önce yazdırılmış. Yeni sipariş geldiğinde yalnızca yeni ürünler burada çıkacaktır."}
                        </p>
                        {!picklistIncludeAll && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={actionLocked}
                            onClick={() => void handlePrintPicklist(picklistModalScope, true)}
                          >
                            Tüm bekleyenleri tekrar göster
                          </button>
                        )}
                      </div>
                    ) : picklistData.orderCount === 0 ? null : (
                      <div className="orders-picklist-paper">
                  {picklistData.scope === "bayi"
                    ? picklistData.bayiGroups.map((grp) => (
                        <section key={grp.dealerName} className="orders-picklist-sheet">
                          <header className="orders-picklist-sheet-head">
                            <div>
                              <h4>{grp.dealerName}</h4>
                              <div className="orders-picklist-sheet-sub">
                                {grp.cityDistrict} · Siparişler: {grp.orderCodes.join(", ")}
                              </div>
                            </div>
                            <div className="orders-picklist-sheet-meta">
                              <span>{picklistData.generatedAt}</span>
                              <strong>Toplam: {grp.totalQty} adet</strong>
                            </div>
                          </header>
                          <table className="orders-picklist-table">
                            <tbody>
                              {grp.items.map((it, idx) => (
                                <tr key={`${grp.dealerName}-${idx}-${it.barcode}`}>
                                  <td className="chk-col">
                                    <span className="chk-box" />
                                  </td>
                                  <td className="name-col">{it.productName}</td>
                                  <td className="var-col">{it.variant || "—"}</td>
                                  <td className="qty-col">{it.qty}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </section>
                      ))
                    : picklistData.sections.map((sec) => {
                        const heading = formatPicklistSectionTitle(sec.title);
                        const buckets = groupPicklistSectionItems(sec);
                        return (
                          <section key={sec.title} className="orders-picklist-sheet">
                            <header className="orders-picklist-sheet-head">
                              <h4>{heading}</h4>
                              <div className="orders-picklist-sheet-meta">
                                <span>{picklistData.generatedAt}</span>
                                <strong>Toplam: {sec.totalQty} adet</strong>
                              </div>
                            </header>
                            <table className="orders-picklist-table">
                              <tbody>
                                {buckets.map((bucket) => (
                                  <Fragment key={`${sec.title}-${bucket.categoryLabel || "all"}`}>
                                    {bucket.categoryLabel && (
                                      <tr className="cat-row">
                                        <td colSpan={4}>{bucket.categoryLabel}</td>
                                      </tr>
                                    )}
                                    {bucket.items.map((it, idx) => (
                                      <tr key={`${sec.title}-${bucket.categoryLabel}-${idx}-${it.barcode}`}>
                                        <td className="chk-col">
                                          <span className="chk-box" />
                                        </td>
                                        <td className="name-col">{it.productName}</td>
                                        <td className="var-col">{it.variant || "—"}</td>
                                        <td className="qty-col">{it.qty}</td>
                                      </tr>
                                    ))}
                                  </Fragment>
                                ))}
                              </tbody>
                            </table>
                          </section>
                        );
                      })}
                    </div>
                  )}
                  </>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* MAĞAZA & PAZARYERİ BAĞLANTILARI MODALI */}
      {channelsModalOpen && (
        <div className="modal-backdrop" onClick={() => setChannelsModalOpen(false)}>
          <div className="modal-panel orders-channels-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <div>
                <h3 style={{ margin: 0, fontSize: "16px" }}>Sipariş Kanalları &amp; Pazaryeri Bağlantıları</h3>
                <p className="muted" style={{ margin: "4px 0 0", fontSize: "12.5px" }}>
                  Connect ERP&apos;de tanımlı T-Soft mağazaları otomatik okunur; Trendyol, Hepsiburada, N11 ve Amazon mağazalarınızı buradan şifreli ekleyebilirsiniz.
                </p>
              </div>
              <button type="button" className="btn btn-secondary" onClick={() => setChannelsModalOpen(false)}>
                Kapat
              </button>
            </div>

            <div className="modal-body orders-channels-body">
              <div className="orders-channels-list">
                <h4>Kayıtlı Bağlantılar ({channels.length})</h4>
                {channelsLoading ? (
                  <div className="muted">Yükleniyor...</div>
                ) : channels.length === 0 ? (
                  <div className="muted">Henüz aktif sipariş kanalı bulunmuyor.</div>
                ) : (
                  channels.map((ch) => (
                    <div key={ch.id} className="orders-channel-card">
                      <div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span
                            className="orders-channel-pill"
                            style={{
                              borderColor: ch.badgeColor,
                              color: ch.badgeColor,
                              backgroundColor: `${ch.badgeColor}18`,
                            }}
                          >
                            {ch.label}
                          </span>
                          {ch.source === "storefront_auto" && (
                            <span className="muted" style={{ fontSize: "11px" }}>
                              (Connect ERP&apos;den otomatik)
                            </span>
                          )}
                        </div>
                        <div className="muted" style={{ fontSize: "12px", marginTop: "4px" }}>
                          {ch.maskedHint}
                          {ch.codePrefix ? ` · Önek: ${ch.codePrefix}` : ""}
                        </div>
                        {ch.lastMessage && (
                          <div
                            style={{
                              fontSize: "11.5px",
                              marginTop: "3px",
                              color:
                                ch.lastStatus === "ok" || ch.lastStatus === "success"
                                  ? "#059669"
                                  : ch.lastStatus === "error"
                                    ? "#dc2626"
                                    : "var(--text-secondary)",
                            }}
                          >
                            {ch.lastMessage}
                          </div>
                        )}
                      </div>
                      <div style={{ display: "flex", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={testingChannelId === ch.id}
                          onClick={() => void handleTestChannel(ch.id)}
                        >
                          {testingChannelId === ch.id ? "Test..." : "Test Et"}
                        </button>
                        {isSuperAdmin && ch.source === "orders_hub" && (
                          <button
                            type="button"
                            className="btn btn-ghost"
                            onClick={() => void handleDeleteChannel(ch.id, ch.label)}
                          >
                            Sil
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>

              {isSuperAdmin && (
                <div className="orders-channel-form">
                  <h4>Yeni Mağaza / Pazaryeri Ekle</h4>
                  <div className="orders-form-grid">
                    <label>
                      <span>Platform</span>
                      <select
                        className="input"
                        value={newProvider}
                        onChange={(e) => handleProviderSelect(e.target.value as OrderChannelProvider)}
                      >
                        {PROVIDER_META.map((p) => (
                          <option key={p.value} value={p.value}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>Kanal Etiketi</span>
                      <input
                        className="input"
                        value={newLabel}
                        onChange={(e) => setNewLabel(e.target.value)}
                        placeholder="Örn. Trendyol Mağaza 1"
                      />
                    </label>
                    <label>
                      <span>Sipariş Öneki</span>
                      <input
                        className="input"
                        value={newPrefix}
                        onChange={(e) => setNewPrefix(e.target.value)}
                        placeholder="Örn. TY-"
                      />
                    </label>
                    <label>
                      <span>Rozet Rengi</span>
                      <input
                        type="color"
                        className="input"
                        style={{ padding: "4px", height: "38px" }}
                        value={newColor}
                        onChange={(e) => setNewColor(e.target.value)}
                      />
                    </label>
                  </div>

                  <div className="orders-form-grid" style={{ marginTop: "10px" }}>
                    {(PROVIDER_META.find((p) => p.value === newProvider)?.fields ?? []).map((f) => (
                      <label key={f.key}>
                        <span>{f.label}</span>
                        <input
                          className="input"
                          type={f.secret ? "password" : "text"}
                          value={newCreds[f.key] || ""}
                          placeholder={f.placeholder || ""}
                          onChange={(e) =>
                            setNewCreds((prev) => ({ ...prev, [f.key]: e.target.value }))
                          }
                        />
                      </label>
                    ))}
                  </div>

                  <div style={{ marginTop: "12px", display: "flex", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={savingChannel}
                      onClick={() => void handleSaveChannel()}
                    >
                      {savingChannel ? "Kaydediliyor..." : "Şifreli Kaydet"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
