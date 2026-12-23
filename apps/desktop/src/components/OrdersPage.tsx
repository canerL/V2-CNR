import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CargoLabelResponse,
  CargoQueryTraceResponse,
  OrderBoardTab,
  OrderChannelConnectionSummary,
  OrderChannelProvider,
  OrderDetailResponse,
  OrdersReportResponse,
  UnifiedOrderRow,
} from "@omni-commerce/shared-contracts";
import type { OrderRowView } from "../types/ui";
import {
  apiOrdersAckCancellation,
  apiOrdersCargoQuery,
  apiOrdersDeleteCancellation,
  apiOrdersDeleteChannel,
  apiOrdersFetchCargoLabel,
  apiOrdersFetchDetail,
  apiOrdersFetchPicklist,
  apiOrdersFetchReport,
  apiOrdersListChannels,
  apiOrdersMarkLabelPrinted,
  apiOrdersMarkPicklistPrinted,
  apiOrdersRecalcPicklist,
  apiOrdersSaveChannel,
  apiOrdersSaveLabelMargin,
  apiOrdersTestChannel,
  apiOrdersUnmarkLabelPrinted,
  apiOrdersUnmarkPicklistPrinted,
} from "../utils/api";
import {
  getCachedWarehouseReport,
  ORDERS_CACHE_FRESH_MS,
  setCachedWarehouseReport,
} from "../utils/ordersCache";
import { printCargoLabel100x150, printPicklistA5 } from "../utils/ordersPrint";
import { buildCode128Svg, renderZplToDataUrlAsync } from "../utils/zplRenderer";

function getOpsStatusTone(status: string, isCancelled: boolean): "success" | "warn" | "danger" | "info" {
  const s = status.toLocaleLowerCase("tr-TR");
  if (isCancelled || s.includes("iptal") || s.includes("iade") || s.includes("hata")) return "danger";
  if (s.includes("ödeme") || s.includes("beklen") || s.includes("tamamlanmad")) return "warn";
  if (s.includes("kargo hazır") || s.includes("paket") || s.includes("teslim")) return "success";
  return "info";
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
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);

  // Search & Filters
  const [searchInput, setSearchInput] = useState<string>("");
  const [appliedSearch, setAppliedSearch] = useState<string>("");
  const [channelFilter, setChannelFilter] = useState<string>("all");
  const [carrierFilter, setCarrierFilter] = useState<string>("all");
  const [barcodeFilter, setBarcodeFilter] = useState<"all" | "printed" | "unprinted">("all");

  // Inline Expandable Order Detail
  const [expandedCode, setExpandedCode] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<Record<string, OrderDetailResponse>>({});
  const [detailLoadingCode, setDetailLoadingCode] = useState<string | null>(null);

  // Cargo Label Modal
  const labelReqSeqRef = useRef(0);
  const [labelModalOrder, setLabelModalOrder] = useState<string | null>(null);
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
      const targetTab: OrderBoardTab =
        tabOverride ?? (viewMode === "cargo_query" ? "pending" : viewMode);
      const q = searchOverride ?? appliedSearch;
      const cached = getCachedWarehouseReport(targetTab, q);
      if (silent) {
        setSyncing(true);
      } else if (cached && !forceRefresh) {
        setReport(cached.data);
        if (Date.now() - cached.savedAt < ORDERS_CACHE_FRESH_MS) {
          return;
        }
        setSyncing(true);
      } else {
        setLoading(true);
      }
      if (!silent) setBannerError(null);
      const res = await apiOrdersFetchReport(gatewayUrl, sessionToken, targetTab, q, forceRefresh);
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

  // 5 dakikalık sessiz otomatik canlı yenileme
  useEffect(() => {
    if (!canUseLive || viewMode === "cargo_query") return;
    const timer = window.setInterval(() => {
      if (document.hidden || labelModalOrder || channelsModalOpen) return;
      void loadReport(viewMode, appliedSearch, true, true);
    }, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [canUseLive, viewMode, appliedSearch, labelModalOrder, channelsModalOpen, loadReport]);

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

  const handleToggleExpand = async (orderCode: string) => {
    if (expandedCode === orderCode) {
      setExpandedCode(null);
      return;
    }
    setExpandedCode(orderCode);
    if (detailCache[orderCode] || !sessionToken) return;
    setDetailLoadingCode(orderCode);
    const res = await apiOrdersFetchDetail(gatewayUrl, sessionToken, orderCode);
    setDetailLoadingCode((curr) => (curr === orderCode ? null : curr));
    if (res.ok && res.data && res.data.orderCode === orderCode) {
      setDetailCache((prev) => ({ ...prev, [orderCode]: res.data as OrderDetailResponse }));
    }
  };

  const closeLabelModal = () => {
    labelReqSeqRef.current += 1;
    setLabelModalOrder(null);
    setLabelData(null);
    setLabelLoading(false);
    setLabelPrinting(false);
    setLabelPrintFeedback(null);
  };

  const handleOpenLabelModal = async (orderCode: string, refresh = false) => {
    if (!sessionToken) return;
    const seq = ++labelReqSeqRef.current;
    setLabelModalOrder(orderCode);
    setLabelData(null);
    setLabelLoading(true);
    setLabelPrinting(false);
    setLabelPrintFeedback(null);
    setBannerError(null);
    const res = await apiOrdersFetchCargoLabel(gatewayUrl, sessionToken, orderCode, refresh);
    if (labelReqSeqRef.current !== seq) return;
    setLabelLoading(false);
    if (!res.ok || !res.data) {
      setBannerError(res.errorMessage || "Kargo barkodu alınamadı.");
      setLabelModalOrder(null);
      return;
    }
    if (res.data.orderCode !== orderCode) {
      setBannerError(`Barkod uyuşmazlığı: ${orderCode} istendi ancak ${res.data.orderCode} döndü. Yazdırma engellendi.`);
      setLabelModalOrder(null);
      return;
    }
    setLabelData(res.data);
    setMarginX(res.data.margin.offsetXMm);
    setMarginY(res.data.margin.offsetYMm);
    setMarginScale(res.data.margin.scalePct);
  };

  const updateRowLabelPrintState = useCallback(
    (orderCode: string, printed: boolean, printedAt: string | null, printedBy: string | null) => {
      setReport((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) =>
          r.orderCode === orderCode
            ? { ...r, labelPrinted: printed, labelPrintedAt: printedAt, labelPrintedBy: printedBy }
            : r,
        );
        const nextReport: OrdersReportResponse = { ...prev, rows: nextRows };
        const targetTab: OrderBoardTab = viewMode === "cargo_query" ? "pending" : viewMode;
        setCachedWarehouseReport(targetTab, appliedSearch, nextReport);
        return nextReport;
      });
    },
    [appliedSearch, viewMode],
  );

  const handlePrintCurrentLabel = async () => {
    if (!labelData || !labelModalOrder || !sessionToken || labelPrinting || labelLoading) return;
    if (labelData.orderCode !== labelModalOrder) {
      setLabelPrintFeedback({
        type: "error",
        message: `Sipariş kodu uyuşmazlığı (${labelModalOrder} ≠ ${labelData.orderCode}). Yazdırma engellendi.`,
      });
      return;
    }
    setLabelPrinting(true);
    setLabelPrintFeedback(null);
    const adjusted: CargoLabelResponse = {
      ...labelData,
      margin: { offsetXMm: marginX, offsetYMm: marginY, scalePct: marginScale },
    };
    const printRes = await printCargoLabel100x150(adjusted);
    setLabelPrinting(false);
    if (!printRes.ok) {
      const errMsg = printRes.error || "Yazdırma iptal edildi veya tamamlanamadı.";
      if (printRes.error) setBannerError(printRes.error);
      setLabelPrintFeedback({ type: "error", message: errMsg });
      return;
    }
    const nowIso = new Date().toISOString();
    const actorLabel = (currentUserName || "").trim() || labelData.printedBy || "-";
    const printerLabel = printRes.silent && printRes.printer ? printRes.printer : null;
    if (printerLabel) {
      setBannerInfo(`${labelData.orderCode} etiketi ${printerLabel} yazıcısına gönderildi.`);
    }
    setLabelPrintFeedback({
      type: "success",
      message: printerLabel ? "Barkod yazıcıya gönderildi" : "Barkod yazdırıldı",
    });
    updateRowLabelPrintState(labelData.orderCode, true, nowIso, actorLabel);
    setLabelData((prev) => (prev ? { ...prev, printedAt: nowIso, printedBy: actorLabel } : prev));
    const markRes = await apiOrdersMarkLabelPrinted(gatewayUrl, sessionToken, labelData.orderCode);
    if (!markRes.ok) {
      setBannerError(markRes.errorMessage || "Barkod yazdırıldı bilgisi sunucuya kaydedilemedi.");
    }
    void loadReport(undefined, undefined, true, true);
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
      setBannerInfo(`${labelData.cargo} yazıcı marjı kaydedildi.`);
    }
  };

  const handleResetPrintTick = async (orderCode: string) => {
    if (!sessionToken || !isSuperAdmin) return;
    const ok = window.confirm(`${orderCode} siparişinin barkod yazdırıldı işaretini sıfırlamak istiyor musunuz?`);
    if (!ok) return;
    const res = await apiOrdersUnmarkLabelPrinted(gatewayUrl, sessionToken, orderCode);
    if (res.ok) {
      updateRowLabelPrintState(orderCode, false, null, null);
      void loadReport(undefined, undefined, true, true);
    }
  };

  const handlePrintPicklist = async (scope: "normal" | "bayi", includeAll = false) => {
    if (!sessionToken) return;
    setLoading(true);
    setBannerError(null);
    const res = await apiOrdersFetchPicklist(gatewayUrl, sessionToken, scope, includeAll);
    setLoading(false);
    if (!res.ok || !res.data) {
      setBannerError(res.errorMessage || "Toplama listesi hazırlanamadı.");
      return;
    }
    if (res.data.orderCount === 0) {
      setBannerInfo(
        scope === "bayi"
          ? "Yazdırılacak yeni bayi siparişi bulunmuyor."
          : "Yazdırılacak yeni normal sipariş bulunmuyor.",
      );
      return;
    }
    printPicklistA5(res.data);
    await apiOrdersMarkPicklistPrinted(gatewayUrl, sessionToken, res.data.orderCodes, scope);
    void loadReport(undefined, undefined, true, true);
  };

  const updateRowPicklistPrintState = useCallback(
    (orderCode: string, printed: boolean, printedAt: string | null, printedBy: string | null) => {
      setReport((prev) => {
        if (!prev) return prev;
        const nextRows = prev.rows.map((r) =>
          r.orderCode === orderCode
            ? { ...r, picklistPrinted: printed, picklistPrintedAt: printedAt, picklistPrintedBy: printedBy }
            : r,
        );
        const nextReport: OrdersReportResponse = { ...prev, rows: nextRows };
        const targetTab: OrderBoardTab = viewMode === "cargo_query" ? "pending" : viewMode;
        setCachedWarehouseReport(targetTab, appliedSearch, nextReport);
        return nextReport;
      });
    },
    [appliedSearch, viewMode],
  );

  const handleMarkSingleBayiPrinted = async (orderCode: string) => {
    if (!sessionToken) return;
    const nowIso = new Date().toISOString();
    const actorLabel = (currentUserName || "").trim() || "-";
    updateRowPicklistPrintState(orderCode, true, nowIso, actorLabel);
    const res = await apiOrdersMarkPicklistPrinted(gatewayUrl, sessionToken, [orderCode], "bayi");
    if (!res.ok) {
      setBannerError(res.errorMessage || "Yazdırıldı bilgisi kaydedilemedi.");
    }
    void loadReport(undefined, undefined, true, true);
  };

  const handleUnmarkSingleBayiPrinted = async (orderCode: string) => {
    if (!sessionToken || !isSuperAdmin) return;
    const ok = window.confirm(`${orderCode} bayi siparişinin yazdırıldı işaretini kaldırmak istiyor musunuz?`);
    if (!ok) return;
    const res = await apiOrdersUnmarkPicklistPrinted(gatewayUrl, sessionToken, orderCode);
    if (res.ok) {
      updateRowPicklistPrintState(orderCode, false, null, null);
      void loadReport(undefined, undefined, true, true);
    } else {
      setBannerError(res.errorMessage || "Yazdırıldı işareti kaldırılamadı.");
    }
  };

  const handleRecalcPicklist = async () => {
    if (!sessionToken) return;
    const res = await apiOrdersRecalcPicklist(gatewayUrl, sessionToken);
    if (res.ok) {
      setBannerInfo(`Toplama sayacı yenilendi (${res.data?.resetCount ?? 0} kayıt sıfırlandı).`);
      void loadReport();
    } else {
      setBannerError(res.errorMessage || "Tekrar hesaplama başarısız.");
    }
  };

  const handleAckCancel = async (orderCode: string) => {
    if (!sessionToken) return;
    await apiOrdersAckCancellation(gatewayUrl, sessionToken, orderCode);
    void loadReport("cancelled");
  };

  const handleDeleteCancel = async (orderCode?: string, all = false) => {
    if (!sessionToken || !isSuperAdmin) return;
    if (all && !window.confirm("Tüm iptal kayıtlarını listeden temizlemek istiyor musunuz?")) return;
    if (!all && !orderCode) return;
    await apiOrdersDeleteCancellation(gatewayUrl, sessionToken, all ? { all: true } : { orderCode: orderCode as string });
    void loadReport("cancelled");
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
    setBannerInfo(`${newLabel.trim()} bağlantısı şifreli olarak kaydedildi.`);
    void loadChannels();
    void loadReport();
  };

  const handleDeleteChannel = async (id: string, label: string) => {
    if (!sessionToken || !isSuperAdmin) return;
    if (!window.confirm(`"${label}" bağlantısını silmek istiyor musunuz?`)) return;
    await apiOrdersDeleteChannel(gatewayUrl, sessionToken, id);
    void loadChannels();
    void loadReport();
  };

  const handleTestChannel = async (id: string) => {
    if (!sessionToken) return;
    setTestingChannelId(id);
    const res = await apiOrdersTestChannel(gatewayUrl, sessionToken, id);
    setTestingChannelId(null);
    if (res.ok && res.data) {
      setBannerInfo(res.data.message);
    } else {
      setBannerError(res.errorMessage || "Bağlantı testi başarısız.");
    }
    void loadChannels();
  };

  const filteredRows: readonly UnifiedOrderRow[] = useMemo(() => {
    const rows = report?.rows ?? [];
    if (viewMode !== "pending") return rows;
    return rows.filter((row) => {
      if (channelFilter !== "all" && row.channelLabel !== channelFilter) return false;
      if (carrierFilter !== "all" && row.cargo !== carrierFilter) return false;
      if (barcodeFilter === "printed" && !row.labelPrinted) return false;
      if (barcodeFilter === "unprinted" && row.labelPrinted) return false;
      return true;
    });
  }, [report?.rows, viewMode, channelFilter, carrierFilter, barcodeFilter]);

  const [zplPreviewUrl, setZplPreviewUrl] = useState("");
  useEffect(() => {
    let cancelled = false;
    if (labelData?.format === "zpl" && labelData.zpl) {
      void renderZplToDataUrlAsync(labelData.zpl, labelData.zplSize, labelData.zplRotation).then((url) => {
        if (!cancelled) setZplPreviewUrl(url);
      });
    } else {
      setZplPreviewUrl("");
    }
    return () => {
      cancelled = true;
    };
  }, [labelData]);

  // DHL varış şubesi eşleşmesi bekleniyorsa 5 saniye sonra otomatik tekrar dene
  useEffect(() => {
    if (!labelModalOrder || !labelData?.pendingBranch || labelLoading) return;
    const timer = window.setTimeout(() => {
      void handleOpenLabelModal(labelData.orderCode, true);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [labelModalOrder, labelData?.pendingBranch, labelData?.orderCode, labelLoading]);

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
                {(report?.channels ?? []).map((ch) => (
                  <option key={ch} value={ch}>
                    {ch}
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
      {bannerInfo && (
        <div className="orders-alert orders-alert-info">
          <span>{bannerInfo}</span>
          <button type="button" className="btn btn-ghost" onClick={() => setBannerInfo(null)}>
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
                  setBannerInfo("Kargo API sorgu çıktısı panoya kopyalandı.");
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
              <span>İptal edilen siparişler işlem aşamasıyla birlikte izlenir.</span>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void handleDeleteCancel(undefined, true)}
              >
                Tümünü Temizle
              </button>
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
                    <th>Sipariş tarihi</th>
                    <th>Sipariş süreci</th>
                    <th>Ad - Soyad</th>
                    <th>Desi</th>
                    <th>Kargo firması</th>
                    <th>{viewMode === "cancelled" ? "İptal Aşaması / İşlem" : "Kargo barkodu"}</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRows.map((row) => {
                    const isExpanded = expandedCode === row.orderCode;
                    const detail = detailCache[row.orderCode];
                    return (
                      <>
                        <tr key={row.orderCode} className={isExpanded ? "orders-row-expanded" : ""}>
                          <td>
                            <button
                              type="button"
                              className="orders-expand-btn"
                              onClick={() => void handleToggleExpand(row.orderCode)}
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
                            <span className={`sales-status-pill tone-${getOpsStatusTone(row.processStatus || "", row.isCancelled)}`}>
                              {row.processStatus || "—"}
                            </span>
                          </td>
                          <td>
                            <div className="orders-customer-main">{row.customerName}</div>
                            {row.customerSub && <div className="orders-customer-sub">{row.customerSub}</div>}
                            {row.errorMessage && <div className="orders-error-sub">{row.errorMessage}</div>}
                          </td>
                          <td className="orders-desi-cell">
                            <span className="sales-qty-pill">{row.desi > 0 ? row.desi : "—"}</span>
                          </td>
                          <td className="orders-cargo-cell">{row.cargo}</td>
                          <td>
                            {viewMode === "cancelled" ? (
                              <div className="orders-barcode-cell">
                                <span className="orders-stage-badge">{row.cancelStage || "İşlem yapılmadı"}</span>
                                {!row.cancelAcknowledged ? (
                                  <button
                                    type="button"
                                    className="orders-mini-btn ok"
                                    onClick={() => void handleAckCancel(row.orderCode)}
                                  >
                                    ✓ Görüldü
                                  </button>
                                ) : (
                                  <span className="orders-acked-text">Görüldü</span>
                                )}
                                {isSuperAdmin && (
                                  <button
                                    type="button"
                                    className="orders-mini-btn err"
                                    onClick={() => void handleDeleteCancel(row.orderCode, false)}
                                  >
                                    Sil
                                  </button>
                                )}
                              </div>
                            ) : row.isBayi ? (
                              <div className="orders-barcode-cell">
                                <span className="orders-bayi-badge">BAYİ SİPARİŞİ</span>
                                {row.picklistPrinted ? (
                                  <span className="orders-printed-tick-wrap">
                                    <button
                                      type="button"
                                      className="orders-printed-pill"
                                      title={`Siparişler yazdırıldı\nTarih / Saat: ${formatPrintDateTime(row.picklistPrintedAt)}\nKullanıcı: ${row.picklistPrintedBy || "-"}${isSuperAdmin ? "\n(Kaldırmak için tıklayın)" : ""}`}
                                      onClick={() => void handleUnmarkSingleBayiPrinted(row.orderCode)}
                                    >
                                      ✓ Siparişler Yazdırıldı
                                    </button>
                                    <span className="orders-printed-tooltip" role="tooltip">
                                      <strong>Siparişler Yazdırıldı</strong>
                                      <span>Tarih: {formatPrintDateTime(row.picklistPrintedAt)}</span>
                                      <span>Kullanıcı: {row.picklistPrintedBy || "-"}</span>
                                      {isSuperAdmin && <em>Kaldırmak için tıklayın</em>}
                                    </span>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    className="orders-bayi-mark-btn"
                                    onClick={() => void handleMarkSingleBayiPrinted(row.orderCode)}
                                  >
                                    Yazdırıldı İşaretle
                                  </button>
                                )}
                              </div>
                            ) : row.canPrintLabel ? (
                              <div className="orders-barcode-cell">
                                <button
                                  type="button"
                                  className="orders-barcode-btn"
                                  onClick={() => void handleOpenLabelModal(row.orderCode, false)}
                                >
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
                                  <span>Kargo barkodu</span>
                                </button>
                                {row.labelPrinted && (
                                  <span className="orders-printed-tick-wrap">
                                    <button
                                      type="button"
                                      className="orders-printed-tick"
                                      aria-label={`Barkod yazdırıldı: ${formatPrintDateTime(row.labelPrintedAt)} · ${row.labelPrintedBy || "-"}`}
                                      title={`Barkod yazdırıldı\nTarih / Saat: ${formatPrintDateTime(row.labelPrintedAt)}\nKullanıcı: ${row.labelPrintedBy || "-"}${isSuperAdmin ? "\n(Sıfırlamak için tıklayın)" : ""}`}
                                      onClick={() => void handleResetPrintTick(row.orderCode)}
                                    >
                                      ✓
                                    </button>
                                    <span className="orders-printed-tooltip" role="tooltip">
                                      <strong>Barkod Yazdırıldı</strong>
                                      <span>Tarih: {formatPrintDateTime(row.labelPrintedAt)}</span>
                                      <span>Kullanıcı: {row.labelPrintedBy || "-"}</span>
                                      {isSuperAdmin && <em>Sıfırlamak için tıklayın</em>}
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
                        </tr>
                        {isExpanded && (
                          <tr key={`${row.orderCode}-detail`} className="orders-detail-row">
                            <td colSpan={8}>
                              {detailLoadingCode === row.orderCode ? (
                                <div className="orders-detail-loading">Sipariş kalemleri yükleniyor...</div>
                              ) : detail ? (
                                <div className="orders-detail-box">
                                  <div className="orders-detail-header">
                                    <span>
                                      <strong>Takip No:</strong> <code>{detail.trackingNumber || "-"}</code>
                                    </span>
                                  </div>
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
                      </>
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
              <button type="button" className="btn btn-secondary" onClick={closeLabelModal}>
                Kapat
              </button>
            </div>

            <div className="modal-body">
            {labelLoading || !labelData ? (
              <div className="empty-state">Kargo barkodu hazırlanıyor...</div>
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
                      background: labelData.pendingBranch ? "rgba(234,179,8,0.12)" : "rgba(239,68,68,0.08)",
                      border: labelData.pendingBranch
                        ? "1px solid rgba(234,179,8,0.35)"
                        : "1px solid rgba(239,68,68,0.28)",
                    }}
                  >
                    {labelData.note}
                    {labelData.pendingBranch ? " (5 sn sonra otomatik tekrar denenecek...)" : ""}
                  </div>
                )}
                <div className="orders-label-preview">
                  {labelData.format === "png" && labelData.imageDataUrl ? (
                    <img src={labelData.imageDataUrl} alt="Kargo Barkodu" className="orders-label-img" />
                  ) : labelData.format === "zpl" && zplPreviewUrl ? (
                    <img src={zplPreviewUrl} alt="ZPL Kargo Barkodu" className="orders-label-img" />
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

                  <div className="orders-label-btn-row">
                    <button
                      type="button"
                      className={`btn ${labelPrintFeedback?.type === "success" ? "btn-success" : "btn-primary"}`}
                      disabled={labelPrinting}
                      onClick={() => void handlePrintCurrentLabel()}
                    >
                      {labelPrinting
                        ? "Yazdırılıyor..."
                        : labelData.printedAt
                          ? "✓ Tekrar Yazdır (100x150mm)"
                          : "Yazdır (100x150mm)"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={labelPrinting}
                      onClick={() => void handleOpenLabelModal(labelData.orderCode, true)}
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
