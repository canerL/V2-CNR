import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type {
  ConnectOverviewStats,
  ErpConnectionSummary,
  ErpGroupedModelRow,
  ErpProviderCode,
  ErpSkuStateRow,
  ErpSyncErrorRow,
  ErpSyncLogRow,
  StorefrontConnectionSummary,
  StorefrontRepairVariantsResult,
  VariantLastMovementInfo,
  VariantRepairApplyItemResult,
  VariantRepairApprovalSnapshot,
  VariantRepairChangeItem,
  VariantRepairCheckType,
} from "@omni-commerce/shared-contracts";
import {
  apiConnectClearOutbox,
  apiConnectDeleteConnection,
  apiConnectDeleteModel,
  apiConnectDrainOutbox,
  apiConnectFetchLastMovements,
  apiConnectGetLiveStorefrontProduct,
  apiConnectListConnections,
  apiConnectListErrors,
  apiConnectListLogs,
  apiConnectListModels,
  apiConnectListProducts,
  apiConnectGetMarketplaceToggleSetting,
  apiConnectListStorefronts,
  apiConnectLookupBarcode,
  apiConnectOverview,
  apiConnectRepairStorefrontVariants,
  apiConnectRunAutoDrafts,
  apiConnectRunSync,
  apiConnectSaveConnection,
  apiConnectSetAutoSync,
  apiConnectTestConnection,
  apiConnectToggleMarketplaceActive,
  apiConnectToggleStorefrontActive,
  apiConnectToggleStorefrontDealer,
} from "../utils/api";
import { formatMinorMoney } from "../utils/format";
import { CatalogEditModal } from "./CatalogEditModal";
import { StorefrontTab } from "./StorefrontTab";

interface ConnectPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
  readonly isSuperAdmin: boolean;
}

type ConnectTab = "overview" | "connections" | "storefronts" | "products" | "barcode" | "logs";

const TR_DATETIME_FORMATTER = new Intl.DateTimeFormat("tr-TR", {
  timeZone: "Europe/Istanbul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

function formatTrDateTime(raw: string | null | undefined): string {
  if (!raw) return "-";
  const trimmed = raw.trim();
  if (!trimmed) return "-";
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(trimmed)) {
    normalized = trimmed.replace(" ", "T") + "Z";
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    normalized = `${trimmed}Z`;
  }
  const dt = new Date(normalized);
  if (Number.isNaN(dt.getTime())) {
    return trimmed.replace("T", " ").slice(0, 19);
  }
  return TR_DATETIME_FORMATTER.format(dt);
}

function formatLogSource(source: ErpSyncLogRow["triggerSource"]): string {
  switch (source) {
    case "cron":
      return "ERP Cron";
    case "manual":
      return "ERP Manuel";
    case "outbox_cron":
      return "T-Soft Cron";
    case "outbox_manual":
      return "T-Soft Manuel";
    default:
      return source;
  }
}

function formatModelDisplayCode(input: {
  readonly productCode?: string | null | undefined;
  readonly colorCode?: string | null | undefined;
  readonly externalProductCode?: string | null | undefined;
}): string {
  const ext = input.externalProductCode?.trim();
  if (ext) return ext;
  const base = input.productCode?.trim() ?? "";
  const color = input.colorCode?.trim() ?? "";
  if (!base) return "-";
  if (color && color.toUpperCase() !== "STD" && !base.endsWith(`-${color}`)) {
    return `${base}-${color}`;
  }
  return base;
}

interface FormattedMovement {
  readonly primary: string;
  readonly secondary: string;
  readonly isStale: boolean;
}

function formatLastMovement(
  isoDate: string | null | undefined,
  source: string | null | undefined,
): FormattedMovement {
  if (!isoDate) {
    return {
      primary: "2+ yıldır stok girişi yok",
      secondary: "Alış İrsaliye Dahili yok",
      isStale: true,
    };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!match) {
    return {
      primary: "2+ yıldır stok girişi yok",
      secondary: "Alış İrsaliye Dahili yok",
      isStale: true,
    };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (Number.isNaN(dt.getTime())) {
    return {
      primary: "2+ yıldır stok girişi yok",
      secondary: "Alış İrsaliye Dahili yok",
      isStale: true,
    };
  }

  const now = new Date();
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const diffDays = Math.max(0, Math.round((todayUtc - dt.getTime()) / 86_400_000));
  if (diffDays >= 730) {
    return {
      primary: "2+ yıldır stok girişi yok",
      secondary: "Alış İrsaliye Dahili yok",
      isStale: true,
    };
  }

  const dd = String(day).padStart(2, "0");
  const mm = String(month).padStart(2, "0");
  let relText: string;
  if (diffDays === 0) {
    relText = "Bugün";
  } else if (diffDays === 1) {
    relText = "Dün";
  } else if (diffDays < 30) {
    relText = `${diffDays} gün önce`;
  } else if (diffDays < 365) {
    const months = Math.max(1, Math.floor(diffDays / 30));
    relText = `${months} ay önce`;
  } else {
    relText = "1 yıl önce";
  }

  const sourceLabel = source === "storefront" ? "Mağaza Stok" : "Alış İrsaliye Dahili";
  return {
    primary: `${dd}.${mm}.${year}`,
    secondary: `${relText} · ${sourceLabel}`,
    isStale: false,
  };
}

export function ConnectPage({ gatewayUrl, sessionToken, isLiveMode, isSuperAdmin }: ConnectPageProps) {
  const [activeTab, setActiveTab] = useState<ConnectTab>(isSuperAdmin ? "overview" : "products");
  const [connections, setConnections] = useState<readonly ErpConnectionSummary[]>([]);
  const [storefronts, setStorefronts] = useState<readonly StorefrontConnectionSummary[]>([]);
  const [selectedConnId, setSelectedConnId] = useState<string>("");
  const [overview, setOverview] = useState<ConnectOverviewStats | null>(null);
  const [models, setModels] = useState<readonly ErpGroupedModelRow[]>([]);
  const [modelsTotal, setModelsTotal] = useState<number>(0);
  const [products, setProducts] = useState<readonly ErpSkuStateRow[]>([]);
  const [productsTotal, setProductsTotal] = useState<number>(0);
  const [productViewMode, setProductViewMode] = useState<"grouped" | "flat">("grouped");
  const [expandedModels, setExpandedModels] = useState<Readonly<Record<string, boolean>>>({});
  const [variantMovements, setVariantMovements] = useState<Readonly<Record<string, VariantLastMovementInfo>>>({});
  const [loadingMovementsByGroup, setLoadingMovementsByGroup] = useState<Readonly<Record<string, boolean>>>({});
  const [logs, setLogs] = useState<readonly ErpSyncLogRow[]>([]);
  const [errors, setErrors] = useState<readonly ErpSyncErrorRow[]>([]);

  const [productQuery, setProductQuery] = useState<string>("");
  const [debouncedQuery, setDebouncedQuery] = useState<string>("");
  const [searchPending, setSearchPending] = useState<boolean>(false);
  const [stockFilter, setStockFilter] = useState<"all" | "in_stock" | "out_of_stock">("in_stock");
  const onlyInStock = stockFilter === "in_stock";
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "passive">("all");
  const [hasImageFilter, setHasImageFilter] = useState<"all" | "yes" | "no">("all");
  const [dealerFilter, setDealerFilter] = useState<"all" | "active" | "passive">("all");
  type ProductSortKey =
    | "default"
    | "code"
    | "image"
    | "color"
    | "stock"
    | "sitePrice"
    | "marketplacePrice"
    | "dealerPrice"
    | "status"
    | "dealer"
    | "marketplace";
  const [sortBy, setSortBy] = useState<ProductSortKey>("default");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [editingModel, setEditingModel] = useState<ErpGroupedModelRow | null>(null);
  const [barcodeInput, setBarcodeInput] = useState<string>("");
  const [barcodeMatches, setBarcodeMatches] = useState<readonly ErpSkuStateRow[] | null>(null);

  const [loading, setLoading] = useState<boolean>(false);
  const requestSeqRef = useRef<number>(0);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [togglingCron, setTogglingCron] = useState<boolean>(false);
  const [drainingOutbox, setDrainingOutbox] = useState<boolean>(false);
  const [clearingOutbox, setClearingOutbox] = useState<boolean>(false);
  const [togglingActiveKey, setTogglingActiveKey] = useState<string | null>(null);
  const [togglingDealerKey, setTogglingDealerKey] = useState<string | null>(null);
  const [togglingMarketplaceKey, setTogglingMarketplaceKey] = useState<string | null>(null);
  const [marketplaceToggleEnabled, setMarketplaceToggleEnabled] = useState<boolean>(true);
  const [openingSiteKey, setOpeningSiteKey] = useState<string | null>(null);
  const [deletingModelKey, setDeletingModelKey] = useState<string | null>(null);
  const [runningAutoDrafts, setRunningAutoDrafts] = useState(false);
  const [repairModalOpen, setRepairModalOpen] = useState(false);
  const [repairScopeLabel, setRepairScopeLabel] = useState("Toplu Tarama");
  const [repairGroupKey, setRepairGroupKey] = useState<string | undefined>(undefined);
  const [repairOffset, setRepairOffset] = useState(0);
  const [repairCheckTypes, setRepairCheckTypes] = useState<VariantRepairCheckType[]>([
    "color_size",
    "ws_code",
    "missing_sku",
    "invalid_discount",
    "show_with_discount",
  ]);
  const [repairLoading, setRepairLoading] = useState(false);
  const [repairApplying, setRepairApplying] = useState(false);
  const [repairRollingBack, setRepairRollingBack] = useState(false);
  const [repairConfirmOpen, setRepairConfirmOpen] = useState(false);
  const [repairProgress, setRepairProgress] = useState<{ processed: number; total: number } | null>(null);
  const [repairPendingSnapshots, setRepairPendingSnapshots] = useState<VariantRepairApprovalSnapshot[]>([]);
  const [repairActiveBatchId, setRepairActiveBatchId] = useState<string | null>(null);
  const [repairPreview, setRepairPreview] = useState<StorefrontRepairVariantsResult | null>(null);
  const [repairResult, setRepairResult] = useState<StorefrontRepairVariantsResult | null>(null);
  const [repairSelectedKeys, setRepairSelectedKeys] = useState<Set<string>>(() => new Set());
  const [repairError, setRepairError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Connection form state (supports creating multiple ERP / account profiles)
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [label, setLabel] = useState<string>("");
  const [accountCode, setAccountCode] = useState<string>("");
  const [providerCode, setProviderCode] = useState<ErpProviderCode>("korgun_soap");
  const [endpointUrl, setEndpointUrl] = useState<string>("");
  const [soapNamespace, setSoapNamespace] = useState<string>("KorgunWebServis");
  const [cfAccessClientId, setCfAccessClientId] = useState<string>("");
  const [cfAccessClientSecret, setCfAccessClientSecret] = useState<string>("");
  const [locationsText, setLocationsText] = useState<string>("01");
  const [stockOperation, setStockOperation] = useState<string>("GetWeb_Full_info_Stk_in_MevDet");
  const [catalogOperation, setCatalogOperation] = useState<string>("GetWeb_Full_info_Stk");
  const [siteListField, setSiteListField] = useState<string>("Fiyat1");
  const [siteSaleField, setSiteSaleField] = useState<string>("Fiyat2");
  const [mpListField, setMpListField] = useState<string>("Fiyat5");
  const [mpSaleField, setMpSaleField] = useState<string>("Fiyat6");
  const [dealerField, setDealerField] = useState<string>("Fiyat3");
  const [zeroStockMinCatalogCount, setZeroStockMinCatalogCount] = useState<number>(100);
  const [protectZeroPrice, setProtectZeroPrice] = useState<boolean>(true);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState<boolean>(false);
  const [syncIntervalMinutes, setSyncIntervalMinutes] = useState<number>(5);

  const loadStorefronts = useCallback(async (): Promise<void> => {
    if (!isLiveMode || !sessionToken) return;
    const [res, mpSetting] = await Promise.all([
      apiConnectListStorefronts(gatewayUrl, sessionToken),
      apiConnectGetMarketplaceToggleSetting(gatewayUrl, sessionToken),
    ]);
    if (res.ok && res.data) {
      setStorefronts(res.data);
    }
    if (mpSetting.ok && mpSetting.data) {
      setMarketplaceToggleEnabled(mpSetting.data.enabled);
    }
  }, [gatewayUrl, isLiveMode, sessionToken]);

  const loadConnections = useCallback(async (): Promise<string> => {
    if (!isLiveMode || !sessionToken) return "";
    const [res] = await Promise.all([
      apiConnectListConnections(gatewayUrl, sessionToken),
      loadStorefronts(),
    ]);
    if (res.ok && res.data) {
      setConnections(res.data);
      const firstId = res.data[0]?.id ?? "";
      setSelectedConnId((prev) => (prev && res.data!.some((c) => c.id === prev) ? prev : firstId));
      return firstId;
    }
    return "";
  }, [gatewayUrl, isLiveMode, loadStorefronts, sessionToken]);

  const refreshActiveTabData = useCallback(
    async (connIdOverride?: string, queryOverride?: string): Promise<void> => {
      if (!isLiveMode || !sessionToken) return;
      const targetConnId = connIdOverride ?? selectedConnId;
      const effectiveQuery = queryOverride !== undefined ? queryOverride : debouncedQuery;
      const reqId = ++requestSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const ovRes = await apiConnectOverview(gatewayUrl, sessionToken, targetConnId || undefined);
        if (reqId !== requestSeqRef.current) return;
        if (ovRes.ok && ovRes.data) {
          setOverview(ovRes.data);
        } else if (!ovRes.ok) {
          setErrorMsg(ovRes.errorMessage ?? "Connect özeti alınamadı.");
        }

        if (activeTab === "products" && targetConnId) {
          if (productViewMode === "grouped") {
            const mRes = await apiConnectListModels(
              gatewayUrl,
              sessionToken,
              targetConnId,
              effectiveQuery,
              onlyInStock,
              {
                status: statusFilter,
                hasImage: hasImageFilter,
                dealer: dealerFilter,
              },
            );
            if (reqId !== requestSeqRef.current) return;
            if (mRes.ok && mRes.data) {
              setModels(mRes.data.models);
              setModelsTotal(mRes.data.totalModels);
              setProductsTotal(mRes.data.totalSkus);
            }
          } else {
            const pRes = await apiConnectListProducts(
              gatewayUrl,
              sessionToken,
              targetConnId,
              effectiveQuery,
              onlyInStock,
            );
            if (reqId !== requestSeqRef.current) return;
            if (pRes.ok && pRes.data) {
              setProducts(pRes.data.items);
              setProductsTotal(pRes.data.total);
            }
          }
        }

        if (activeTab === "logs") {
          const [lRes, eRes] = await Promise.all([
            apiConnectListLogs(gatewayUrl, sessionToken, targetConnId || undefined),
            apiConnectListErrors(gatewayUrl, sessionToken, targetConnId || undefined),
          ]);
          if (reqId !== requestSeqRef.current) return;
          if (lRes.ok && lRes.data) setLogs(lRes.data);
          if (eRes.ok && eRes.data) setErrors(eRes.data);
        }
      } finally {
        if (reqId === requestSeqRef.current) {
          setLoading(false);
          setSearchPending(false);
        }
      }
    },
    [
      activeTab,
      dealerFilter,
      debouncedQuery,
      gatewayUrl,
      hasImageFilter,
      isLiveMode,
      onlyInStock,
      productViewMode,
      selectedConnId,
      sessionToken,
      statusFilter,
    ],
  );

  useEffect(() => {
    if (productQuery === debouncedQuery) {
      setSearchPending(false);
      return;
    }
    setSearchPending(true);
    const timer = window.setTimeout(() => {
      setDebouncedQuery(productQuery);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [productQuery, debouncedQuery]);

  useEffect(() => {
    if (!isLiveMode || !sessionToken) return;
    void loadConnections().then((firstId) => {
      void refreshActiveTabData(selectedConnId || firstId);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLiveMode, sessionToken]);

  useEffect(() => {
    if (!isLiveMode || !sessionToken) return;
    void refreshActiveTabData();
  }, [
    activeTab,
    selectedConnId,
    onlyInStock,
    productViewMode,
    statusFilter,
    hasImageFilter,
    dealerFilter,
    debouncedQuery,
    isLiveMode,
    sessionToken,
    refreshActiveTabData,
  ]);

  const isStockedNoImageActive =
    activeTab === "products" &&
    productViewMode === "grouped" &&
    stockFilter === "in_stock" &&
    hasImageFilter === "no";

  function handleToggleStockedNoImage(): void {
    if (isStockedNoImageActive) {
      setHasImageFilter("all");
      setStockFilter("all");
    } else {
      setActiveTab("products");
      setProductViewMode("grouped");
      setStockFilter("in_stock");
      setHasImageFilter("no");
    }
  }

  function handleSortColumn(col: ProductSortKey): void {
    if (sortBy === col) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
      return;
    }
    setSortBy(col);
    const descFirst: readonly ProductSortKey[] = [
      "stock",
      "sitePrice",
      "marketplacePrice",
      "dealerPrice",
      "image",
      "status",
      "dealer",
    ];
    setSortDir(descFirst.includes(col) ? "desc" : "asc");
  }

  function getSortIcon(col: ProductSortKey): string {
    if (sortBy !== col) return "↕";
    return sortDir === "asc" ? "↑" : "↓";
  }

  const sortSelectValue = sortBy === "default" ? "default:asc" : `${sortBy}:${sortDir}`;

  function handleSortSelectChange(val: string): void {
    const [key, dir] = val.split(":");
    setSortBy((key as ProductSortKey) || "default");
    setSortDir(dir === "desc" ? "desc" : "asc");
  }

  const sortedModels = useMemo(() => {
    const filtered =
      stockFilter === "out_of_stock" ? models.filter((m) => m.totalStock <= 0) : [...models];
    if (sortBy === "default") return filtered;
    const mul = sortDir === "asc" ? 1 : -1;
    return filtered.sort((a, b) => {
      switch (sortBy) {
        case "code":
          return formatModelDisplayCode(a).localeCompare(formatModelDisplayCode(b), "tr") * mul;
        case "image": {
          const diff = (a.imageCount - b.imageCount) || ((a.hasImages ? 1 : 0) - (b.hasImages ? 1 : 0));
          return diff * mul;
        }
        case "color":
          return (a.colorName || a.colorCode || "").localeCompare(b.colorName || b.colorCode || "", "tr") * mul;
        case "stock":
          return (a.totalStock - b.totalStock) * mul;
        case "sitePrice":
          return ((a.siteSaleMinor || a.siteListMinor) - (b.siteSaleMinor || b.siteListMinor)) * mul;
        case "marketplacePrice":
          return (
            ((a.marketplaceSaleMinor || a.marketplaceListMinor) -
              (b.marketplaceSaleMinor || b.marketplaceListMinor)) *
            mul
          );
        case "dealerPrice":
          return (a.dealerMinor - b.dealerMinor) * mul;
        case "status":
          return ((a.isPublished ? 1 : 0) - (b.isPublished ? 1 : 0)) * mul;
        case "dealer":
          return ((a.dealerActive ? 1 : 0) - (b.dealerActive ? 1 : 0)) * mul;
        case "marketplace":
          return ((a.marketplaceActive ? 1 : 0) - (b.marketplaceActive ? 1 : 0)) * mul;
        default:
          return 0;
      }
    });
  }, [models, sortBy, sortDir, stockFilter]);

  const sortedProducts = useMemo(() => {
    const filtered =
      stockFilter === "out_of_stock" ? products.filter((p) => p.stockQuantity <= 0) : [...products];
    if (sortBy === "default") return filtered;
    const mul = sortDir === "asc" ? 1 : -1;
    return filtered.sort((a, b) => {
      switch (sortBy) {
        case "code":
          return a.barcode.localeCompare(b.barcode, "tr") * mul;
        case "color":
          return (
            `${a.colorName || a.colorCode} ${a.sizeName || a.sizeCode}`.localeCompare(
              `${b.colorName || b.colorCode} ${b.sizeName || b.sizeCode}`,
              "tr",
            ) * mul
          );
        case "stock":
          return (a.stockQuantity - b.stockQuantity) * mul;
        case "sitePrice":
          return ((a.siteSaleMinor || a.siteListMinor) - (b.siteSaleMinor || b.siteListMinor)) * mul;
        case "marketplacePrice":
          return (
            ((a.marketplaceSaleMinor || a.marketplaceListMinor) -
              (b.marketplaceSaleMinor || b.marketplaceListMinor)) *
            mul
          );
        case "dealerPrice":
          return (a.dealerMinor - b.dealerMinor) * mul;
        default:
          return 0;
      }
    });
  }, [products, sortBy, sortDir, stockFilter]);

  function handleExportExcel(): void {
    const esc = (v: unknown): string => {
      const s = String(v ?? "").replace(/"/g, '""');
      return `"${s}"`;
    };
    const fmtPrice = (minor: number): string => (minor / 100).toFixed(2).replace(".", ",");
    let lines: string[];
    if (productViewMode === "grouped") {
      const header = [
        "Model Kodu",
        "Ürün Adı",
        "Renk",
        "Görsel",
        "Stok",
        "Site Liste",
        "Site Satış",
        "Pazaryeri Liste",
        "Pazaryeri Satış",
        "Bayi Fiyatı",
        "Durum",
        "Bayi Durumu",
        "Ana Kategori",
      ];
      lines = [
        header.map(esc).join(";"),
        ...sortedModels.map((m) =>
          [
            formatModelDisplayCode(m),
            m.customTitle || m.productName || "",
            m.colorName || m.colorCode || "",
            m.hasImages ? `Var (${m.imageCount})` : "Yok",
            m.totalStock,
            fmtPrice(m.siteListMinor),
            fmtPrice(m.siteSaleMinor),
            fmtPrice(m.marketplaceListMinor),
            fmtPrice(m.marketplaceSaleMinor),
            fmtPrice(m.dealerMinor),
            m.isPublished ? "Aktif" : "Pasif",
            m.dealerActive ? "Bayi Aktif" : "Bayi Pasif",
            m.primaryCategoryName || "",
          ]
            .map(esc)
            .join(";"),
        ),
      ];
    } else {
      const header = [
        "Barkod",
        "Ürün Kodu",
        "Ürün Adı",
        "Renk",
        "Beden",
        "Stok",
        "Site Liste",
        "Site Satış",
        "Pazaryeri Liste",
        "Pazaryeri Satış",
        "Bayi Fiyatı",
      ];
      lines = [
        header.map(esc).join(";"),
        ...sortedProducts.map((p) =>
          [
            p.barcode,
            formatModelDisplayCode(p),
            p.productName || "",
            p.colorName || p.colorCode || "",
            p.sizeName || p.sizeCode || "",
            p.stockQuantity,
            fmtPrice(p.siteListMinor),
            fmtPrice(p.siteSaleMinor),
            fmtPrice(p.marketplaceListMinor),
            fmtPrice(p.marketplaceSaleMinor),
            fmtPrice(p.dealerMinor),
          ]
            .map(esc)
            .join(";"),
        ),
      ];
    }
    const csv = `\uFEFF${lines.join("\r\n")}`;
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `urun-listesi-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  async function handleToggleAutoSync(conn: ErpConnectionSummary): Promise<void> {
    if (!sessionToken) return;
    setTogglingCron(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const nextEnabled = !conn.autoSyncEnabled;
      const res = await apiConnectSetAutoSync(
        gatewayUrl,
        sessionToken,
        conn.id,
        nextEnabled,
        conn.syncIntervalMinutes || 5,
      );
      if (!res.ok) {
        setErrorMsg(res.errorMessage ?? "Otomatik Cron durumu güncellenemedi.");
        return;
      }
      await loadConnections();
      setNotice(
        nextEnabled
          ? `Otomatik ${conn.syncIntervalMinutes || 5} dakikalık Cron senkronizasyonu açıldı.`
          : "Otomatik Cron senkronizasyonu durduruldu (manuel mod).",
      );
    } finally {
      setTogglingCron(false);
    }
  }

  async function handleDrainOutbox(): Promise<void> {
    if (!sessionToken || !selectedConnId) return;
    setDrainingOutbox(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectDrainOutbox(gatewayUrl, sessionToken, selectedConnId, 20);
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Kuyruk T-Soft'a gönderilemedi.");
        return;
      }
      setNotice(res.data.message);
      await refreshActiveTabData();
    } finally {
      setDrainingOutbox(false);
    }
  }

  async function handleClearOutbox(): Promise<void> {
    if (!sessionToken || !selectedConnId) return;
    const pending = overview?.pendingOutboxCount ?? 0;
    if (pending === 0) {
      setNotice("Gönderim kuyruğu zaten boş.");
      return;
    }
    const confirmed = window.confirm(
      `Kuyrukta bekleyen ${pending} kaydı temizlemek istediğinize emin misiniz? Bundan sonra yalnızca yeni stok/fiyat değişimleri T-Soft'a aktarılacak.`,
    );
    if (!confirmed) return;
    setClearingOutbox(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectClearOutbox(gatewayUrl, sessionToken, selectedConnId);
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Kuyruk temizlenemedi.");
        return;
      }
      setNotice(res.data.message);
      await refreshActiveTabData();
    } finally {
      setClearingOutbox(false);
    }
  }

  const activeStorefront =
    storefronts.find((sf) => sf.erpConnectionId === selectedConnId && sf.isEnabled) ??
    storefronts.find((sf) => sf.erpConnectionId === selectedConnId) ??
    storefronts[0];

  function toggleModelRow(model: ErpGroupedModelRow): void {
    const willOpen = !expandedModels[model.groupKey];
    setExpandedModels((prev) => ({ ...prev, [model.groupKey]: willOpen }));

    if (!willOpen || !isLiveMode || !sessionToken) return;
    const missingBarcodes = model.variants
      .filter((v) => !v.lastMovementAt && variantMovements[v.barcode] === undefined)
      .map((v) => v.barcode);
    if (missingBarcodes.length === 0 || loadingMovementsByGroup[model.groupKey]) return;

    setLoadingMovementsByGroup((prev) => ({ ...prev, [model.groupKey]: true }));
    void apiConnectFetchLastMovements(gatewayUrl, sessionToken, {
      connectionId: model.connectionId,
      barcodes: missingBarcodes,
      ...(activeStorefront?.id ? { storefrontConnectionId: activeStorefront.id } : {}),
    })
      .then((res) => {
        if (res.ok && res.data) {
          setVariantMovements((prev) => {
            const next = { ...prev };
            for (const item of res.data!) {
              next[item.barcode] = item;
            }
            return next;
          });
        }
      })
      .finally(() => {
        setLoadingMovementsByGroup((prev) => ({ ...prev, [model.groupKey]: false }));
      });
  }

  async function handleQuickToggleActive(model: ErpGroupedModelRow): Promise<void> {
    if (!sessionToken) return;
    if (!activeStorefront) {
      setErrorMsg("Önce Mağaza / T-Soft sekmesinden bir mağaza bağlantısı tanımlayın.");
      return;
    }
    const nextPublished = !model.isPublished;
    setTogglingActiveKey(model.groupKey);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectToggleStorefrontActive(gatewayUrl, sessionToken, activeStorefront.id, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        isPublished: nextPublished,
      });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Ürün aktif/pasif durumu güncellenemedi.");
        return;
      }
      const updatedPublished = res.data.isPublished;
      setModels((prev) =>
        prev.map((m) => (m.groupKey === model.groupKey ? { ...m, isPublished: updatedPublished } : m)),
      );
      setNotice(res.data.message);
    } finally {
      setTogglingActiveKey(null);
    }
  }

  async function handleQuickToggleDealer(model: ErpGroupedModelRow): Promise<void> {
    if (!sessionToken) return;
    if (!activeStorefront) {
      setErrorMsg("Önce Mağaza / T-Soft sekmesinden bir mağaza bağlantısı tanımlayın.");
      return;
    }
    const nextActive = !model.dealerActive;
    if (nextActive && model.dealerMinor <= 0) {
      setErrorMsg("Bağlantılı satış fiyatı 0 TL olan üründe bayi görünürlüğü aktif edilemez.");
      return;
    }
    setTogglingDealerKey(model.groupKey);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectToggleStorefrontDealer(gatewayUrl, sessionToken, activeStorefront.id, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        dealerActive: nextActive,
        dealerPriceMinor: model.dealerMinor,
        ...(activeStorefront.defaultDealerGroupId ? { dealerGroupId: activeStorefront.defaultDealerGroupId } : {}),
      });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Bayi görünürlüğü güncellenemedi.");
        return;
      }
      const updatedActive = res.data.dealerActive;
      setModels((prev) =>
        prev.map((m) => (m.groupKey === model.groupKey ? { ...m, dealerActive: updatedActive } : m)),
      );
      setNotice(res.data.message);
    } finally {
      setTogglingDealerKey(null);
    }
  }

  async function handleQuickToggleMarketplace(model: ErpGroupedModelRow): Promise<void> {
    if (!sessionToken) return;
    if (!marketplaceToggleEnabled) {
      setErrorMsg("Pazaryeri aktif/pasif kontrolü Ayarlar ekranından kapatılmış. İşlem yapmak için önce Ayarlar'dan açın.");
      return;
    }
    const nextActive = !model.marketplaceActive;
    if (nextActive && model.marketplaceSaleMinor <= 0) {
      setErrorMsg("Pazaryeri satış fiyatı 0 TL olan ürün pazaryerlerinde aktif edilemez.");
      return;
    }
    setTogglingMarketplaceKey(model.groupKey);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectToggleMarketplaceActive(gatewayUrl, sessionToken, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        marketplaceActive: nextActive,
      });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Pazaryeri aktif/pasif durumu güncellenemedi.");
        return;
      }
      const updatedActive = res.data.marketplaceActive;
      setModels((prev) =>
        prev.map((m) => (m.groupKey === model.groupKey ? { ...m, marketplaceActive: updatedActive } : m)),
      );
      setNotice(res.data.message);
    } finally {
      setTogglingMarketplaceKey(null);
    }
  }

  async function handleOpenProductSite(model: ErpGroupedModelRow): Promise<void> {
    if (!activeStorefront?.storeDomain) {
      setErrorMsg("Mağaza alan adı bulunamadı. Mağaza / T-Soft sekmesini kontrol edin.");
      return;
    }
    const cleanDomain = activeStorefront.storeDomain.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (model.seoSlug?.trim()) {
      const cleanSlug = model.seoSlug.trim().replace(/^\/+/, "");
      window.open(`https://${cleanDomain}/${cleanSlug}`, "_blank", "noopener,noreferrer");
      return;
    }
    if (sessionToken) {
      setOpeningSiteKey(model.groupKey);
      try {
        const res = await apiConnectGetLiveStorefrontProduct(
          gatewayUrl,
          sessionToken,
          activeStorefront.id,
          model.externalProductId || "resolve",
          {
            connectionId: model.connectionId,
            groupKey: model.groupKey,
            productCode: model.productCode,
            colorCode: model.colorCode,
          },
        );
        const liveData = res.ok ? res.data : undefined;
        const liveSlug = liveData?.slug?.trim() ?? "";
        if (liveData) {
          const liveImages = liveData.images ?? [];
          const coverUrl = liveImages.find((img) => img.isCover)?.url ?? liveImages[0]?.url;
          setModels((prev) =>
            prev.map((m) =>
              m.groupKey === model.groupKey
                ? {
                    ...m,
                    ...(liveData.externalProductId ? { externalProductId: liveData.externalProductId } : {}),
                    ...(liveSlug ? { seoSlug: liveSlug } : {}),
                    ...(liveData.dealerActive !== undefined ? { dealerActive: liveData.dealerActive } : {}),
                    ...(liveImages.length > 0
                      ? {
                          hasImages: true,
                          imageCount: liveImages.length,
                          ...(coverUrl ? { coverImageUrl: coverUrl } : {}),
                        }
                      : {}),
                  }
                : m,
            ),
          );
        }
        if (liveSlug) {
          window.open(`https://${cleanDomain}/${liveSlug.replace(/^\/+/, "")}`, "_blank", "noopener,noreferrer");
          return;
        }
      } finally {
        setOpeningSiteKey(null);
      }
    }
    const fallbackQuery = encodeURIComponent(model.productCode || model.productName || "");
    window.open(`https://${cleanDomain}/arama?q=${fallbackQuery}`, "_blank", "noopener,noreferrer");
  }

  async function handleDeleteModel(model: ErpGroupedModelRow): Promise<void> {
    if (!sessionToken || deletingModelKey) return;
    const code = formatModelDisplayCode(model);
    const title = model.customTitle || model.productName || "";
    const confirmed = window.confirm(
      `${code}${title ? ` — ${title}` : ""} (${model.variantCount} beden) Connect ERP listesinden silinsin mi?\n\nBu işlem yerel ERP ve katalog eşleşme kaydını siler (T-Soft mağazasına dokunmaz).`,
    );
    if (!confirmed) return;
    setDeletingModelKey(model.groupKey);
    setErrorMsg(null);
    setNotice(null);
    try {
      const barcodes = model.variants.map((v) => v.barcode).filter(Boolean);
      const res = await apiConnectDeleteModel(gatewayUrl, sessionToken, {
        connectionId: model.connectionId,
        groupKey: model.groupKey,
        productCode: model.productCode,
        colorCode: model.colorCode,
        barcodes,
      });
      if (!res.ok) {
        setErrorMsg(res.errorMessage ?? "Ürün silinemedi.");
        return;
      }
      const barcodeSet = new Set(barcodes);
      setModels((prev) => prev.filter((m) => m.groupKey !== model.groupKey));
      setProducts((prev) => prev.filter((p) => !barcodeSet.has(p.barcode)));
      setExpandedModels((prev) => {
        if (!prev[model.groupKey]) return prev;
        const next = { ...prev };
        delete next[model.groupKey];
        return next;
      });
      const skuCount = res.data?.deletedSkuCount ?? 0;
      const catCount = res.data?.deletedCatalogCount ?? 0;
      setNotice(`"${code}" Connect ERP listesinden silindi (${skuCount} barkod, ${catCount} katalog kaydı).`);
    } finally {
      setDeletingModelKey(null);
    }
  }

  async function handleRunAutoDrafts(): Promise<void> {
    if (!sessionToken || !selectedConnId || runningAutoDrafts) return;
    setRunningAutoDrafts(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectRunAutoDrafts(
        gatewayUrl,
        sessionToken,
        selectedConnId,
        5,
        productQuery.trim() || undefined,
      );
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "T-Soft pasif taslak aktarımı başarısız oldu.");
        return;
      }
      setNotice(res.data.message);
      if (res.data.created > 0 || res.data.linked > 0) {
        await refreshActiveTabData(selectedConnId);
      }
    } finally {
      setRunningAutoDrafts(false);
    }
  }

  const REPAIR_CHECK_OPTIONS: ReadonlyArray<{ readonly key: VariantRepairCheckType; readonly label: string }> = [
    { key: "color_size", label: "Renk ve beden hataları" },
    { key: "ws_code", label: "Webservis kodu hataları" },
    { key: "missing_sku", label: "Eksik Alt Ürün Kodları (SKU)" },
    { key: "invalid_discount", label: "Hatalı indirimli satış fiyatları" },
    { key: "show_with_discount", label: "İndirimli Göster uyumsuzlukları" },
  ];

  const REPAIR_ISSUE_LABELS: Record<VariantRepairCheckType, string> = {
    color_size: "Renk / Beden",
    ws_code: "Webservis Kodu",
    missing_sku: "Eksik SKU",
    invalid_discount: "Hatalı İndirim",
    show_with_discount: "İndirimli Göster",
  };

  function getRepairRowKey(ch: { readonly externalProductId: string; readonly variantId: string; readonly issueType?: VariantRepairCheckType }): string {
    return `${ch.externalProductId}::${ch.variantId}::${ch.issueType ?? "struct"}`;
  }

  function handleOpenVariantRepairPreview(groupKey?: string, scopeLabel?: string, offset = 0): void {
    if (!sessionToken || !selectedConnId || !activeStorefront) return;
    setRepairModalOpen(true);
    setRepairGroupKey(groupKey);
    setRepairOffset(offset);
    setRepairScopeLabel(scopeLabel || "Seçili Mağaza — Tüm Bağlı Ürünler");
    setRepairLoading(false);
    setRepairApplying(false);
    setRepairRollingBack(false);
    setRepairConfirmOpen(false);
    setRepairProgress(null);
    setRepairPendingSnapshots([]);
    setRepairActiveBatchId(null);
    setRepairPreview(null);
    setRepairResult(null);
    setRepairSelectedKeys(new Set());
    setRepairError(null);
  }

  async function handleRunVariantRepairScan(offsetOverride?: number): Promise<void> {
    if (!sessionToken || !selectedConnId || !activeStorefront || repairLoading || repairApplying) return;
    if (repairCheckTypes.length === 0) {
      setRepairError("Tarama için en az bir kontrol türü seçmelisiniz.");
      return;
    }
    const targetOffset = offsetOverride ?? repairOffset;
    setRepairOffset(targetOffset);
    setRepairLoading(true);
    setRepairConfirmOpen(false);
    setRepairProgress(null);
    setRepairPendingSnapshots([]);
    setRepairActiveBatchId(null);
    setRepairResult(null);
    setRepairError(null);
    try {
      const res = await apiConnectRepairStorefrontVariants(gatewayUrl, sessionToken, activeStorefront.id, {
        connectionId: selectedConnId,
        mode: "preview",
        checkTypes: repairCheckTypes,
        ...(repairGroupKey ? { groupKey: repairGroupKey } : { offset: targetOffset, limit: 60 }),
      });
      if (!res.ok || !res.data) {
        setRepairError(res.errorMessage ?? "Salt-okunur tarama önizlemesi alınamadı.");
        return;
      }
      setRepairPreview(res.data);
      setRepairSelectedKeys(new Set(res.data.changes.map((c) => getRepairRowKey(c))));
    } finally {
      setRepairLoading(false);
    }
  }

  async function handleConfirmApplyVariantRepairs(resumeSnapshots?: VariantRepairApprovalSnapshot[]): Promise<void> {
    if (!sessionToken || !selectedConnId || !activeStorefront || !repairPreview || repairApplying) return;
    const isResume = Array.isArray(resumeSnapshots) && resumeSnapshots.length > 0;
    const approvedChanges: VariantRepairApprovalSnapshot[] = isResume
      ? resumeSnapshots
      : repairPreview.changes
          .filter((c) => repairSelectedKeys.has(getRepairRowKey(c)))
          .map((c) => ({
            storefrontId: c.storefrontId || activeStorefront.id,
            externalProductId: c.externalProductId,
            variantId: c.variantId,
            barcode: c.barcode,
            oldColor: c.oldColor,
            newColor: c.newColor,
            oldSize: c.oldSize,
            newSize: c.newSize,
            oldWsCode: c.oldWsCode,
            newWsCode: c.newWsCode,
            needsColorSizeFix: c.needsColorSizeFix,
            needsCodeFix: c.needsCodeFix,
            ...(c.issueType ? { issueType: c.issueType } : {}),
            ...(c.needsDiscountFix ? { needsDiscountFix: true } : {}),
            ...(c.oldSalePrice !== undefined ? { oldSalePrice: c.oldSalePrice } : {}),
            ...(c.oldSalePriceDiscount !== undefined ? { oldSalePriceDiscount: c.oldSalePriceDiscount } : {}),
            ...(c.newSalePrice !== undefined ? { newSalePrice: c.newSalePrice } : {}),
            ...(c.newSalePriceDiscount !== undefined ? { newSalePriceDiscount: c.newSalePriceDiscount } : {}),
            ...(c.needsShowWithDiscountFix ? { needsShowWithDiscountFix: true } : {}),
            ...(c.oldShowWithDiscount !== undefined ? { oldShowWithDiscount: c.oldShowWithDiscount } : {}),
            ...(c.newShowWithDiscount !== undefined ? { newShowWithDiscount: c.newShowWithDiscount } : {}),
          }));
    if (approvedChanges.length === 0) return;

    const batchId = isResume && repairActiveBatchId ? repairActiveBatchId : crypto.randomUUID();
    setRepairActiveBatchId(batchId);
    setRepairConfirmOpen(false);
    setRepairApplying(true);
    setRepairError(null);

    const CHUNK_SIZE = 10;
    let accRepaired = isResume ? (repairResult?.repairedCount ?? 0) : 0;
    let accFailed = isResume ? (repairResult?.failedCount ?? 0) : 0;
    let accSkipped = isResume ? (repairResult?.skippedCount ?? 0) : 0;
    let accResults: VariantRepairApplyItemResult[] = isResume ? [...(repairResult?.results ?? [])] : [];
    let accChanges: VariantRepairChangeItem[] = isResume ? [...(repairResult?.changes ?? [])] : [];
    const totalToProcess = approvedChanges.length;
    let processed = 0;
    setRepairProgress({ processed: 0, total: totalToProcess });

    try {
      for (let i = 0; i < approvedChanges.length; i += CHUNK_SIZE) {
        const chunk = approvedChanges.slice(i, i + CHUNK_SIZE);
        const res = await apiConnectRepairStorefrontVariants(gatewayUrl, sessionToken, activeStorefront.id, {
          connectionId: selectedConnId,
          mode: "apply",
          batchId,
          checkTypes: repairCheckTypes,
          approvedChanges: chunk,
          ...(repairGroupKey ? { groupKey: repairGroupKey } : { offset: repairOffset, limit: 60 }),
        });
        if (!res.ok || !res.data) {
          const remaining = approvedChanges.slice(i);
          setRepairPendingSnapshots(remaining);
          setRepairError(
            `${res.errorMessage ?? "Bağlantı kesildi veya sunucu hatası oluştu."} Tamamlanan kayıtlar korundu; kalan ${remaining.length} kayıtla güvenle devam edebilirsiniz.`,
          );
          if (accResults.length > 0) {
            setRepairResult({
              ...repairPreview,
              mode: "apply",
              ...(accRepaired > 0 ? { batchId } : {}),
              changes: accChanges,
              repairedCount: accRepaired,
              failedCount: accFailed,
              skippedCount: accSkipped,
              results: accResults,
              message: `${accRepaired} doğrulandı, ${accFailed} başarısız, ${accSkipped} atlandı (kalan: ${remaining.length}).`,
            });
          }
          return;
        }
        accRepaired += res.data.repairedCount;
        accFailed += res.data.failedCount;
        accSkipped += res.data.skippedCount ?? 0;
        accResults = [...accResults, ...res.data.results];
        accChanges = [...accChanges, ...res.data.changes];
        processed = Math.min(totalToProcess, i + chunk.length);
        setRepairProgress({ processed, total: totalToProcess });
      }

      setRepairPendingSnapshots([]);
      const finalMsg =
        accFailed === 0 && accRepaired > 0
          ? `${accRepaired} kayıt yerinde güncellendi ve T-Soft'tan geri okuma ile doğrulandı.`
          : `${accRepaired} kayıt doğrulandı, ${Math.max(0, accFailed - accSkipped)} başarısız, ${accSkipped} atlandı.`;
      const mergedResult: StorefrontRepairVariantsResult = {
        ...repairPreview,
        mode: "apply",
        ...(accRepaired > 0 ? { batchId } : {}),
        changes: accChanges,
        repairedCount: accRepaired,
        failedCount: accFailed,
        skippedCount: accSkipped,
        results: accResults,
        message: finalMsg,
      };
      setRepairResult(mergedResult);
      if (accRepaired > 0 && accFailed === 0) {
        setNotice(finalMsg);
      } else if (accFailed > 0) {
        setErrorMsg(finalMsg);
      }
    } catch (err) {
      const remaining = approvedChanges.slice(processed);
      setRepairPendingSnapshots(remaining);
      setRepairError(
        `${err instanceof Error ? err.message : "Bağlantı kesildi."} Kalan ${remaining.length} kayıtla güvenle devam edebilirsiniz.`,
      );
    } finally {
      setRepairApplying(false);
    }
  }

  async function handleRollbackVariantRepairs(batchId: string): Promise<void> {
    if (!sessionToken || !selectedConnId || !activeStorefront || !batchId || repairRollingBack) return;
    setRepairRollingBack(true);
    setRepairError(null);
    try {
      const res = await apiConnectRepairStorefrontVariants(gatewayUrl, sessionToken, activeStorefront.id, {
        connectionId: selectedConnId,
        mode: "rollback",
        batchId,
      });
      if (!res.ok || !res.data) {
        setRepairError(res.errorMessage ?? "Geri alma işlemi başarısız oldu.");
        return;
      }
      setRepairResult(res.data);
      setRepairPendingSnapshots([]);
      if (res.data.failedCount === 0 && res.data.repairedCount > 0) {
        setNotice(res.data.message);
      } else if (res.data.failedCount > 0) {
        setErrorMsg(res.data.message);
      }
    } finally {
      setRepairRollingBack(false);
    }
  }

  function resetForm(): void {
    setEditingId(undefined);
    setLabel("");
    setAccountCode("");
    setProviderCode("korgun_soap");
    setEndpointUrl("");
    setSoapNamespace("KorgunWebServis");
    setCfAccessClientId("");
    setCfAccessClientSecret("");
    setLocationsText("01");
    setStockOperation("GetWeb_Full_info_Stk_in_MevDet");
    setCatalogOperation("GetWeb_Full_info_Stk");
    setSiteListField("Fiyat1");
    setSiteSaleField("Fiyat2");
    setMpListField("Fiyat5");
    setMpSaleField("Fiyat6");
    setDealerField("Fiyat3");
    setZeroStockMinCatalogCount(100);
    setProtectZeroPrice(true);
    setAutoSyncEnabled(false);
    setSyncIntervalMinutes(5);
  }

  function startEditConnection(conn: ErpConnectionSummary): void {
    setEditingId(conn.id);
    setLabel(conn.label);
    setAccountCode(conn.accountCode ?? "");
    setProviderCode(conn.providerCode);
    setEndpointUrl("");
    setSoapNamespace(conn.soapNamespace);
    setCfAccessClientId("");
    setCfAccessClientSecret("");
    setLocationsText(conn.locations.join(", "));
    setStockOperation(conn.stockOperation);
    setCatalogOperation(conn.catalogOperation);
    setSiteListField(conn.priceFieldMapping.siteListField);
    setSiteSaleField(conn.priceFieldMapping.siteSaleField);
    setMpListField(conn.priceFieldMapping.marketplaceListField);
    setMpSaleField(conn.priceFieldMapping.marketplaceSaleField);
    setDealerField(conn.priceFieldMapping.dealerField);
    setZeroStockMinCatalogCount(conn.zeroStockMinCatalogCount);
    setProtectZeroPrice(conn.protectZeroPrice);
    setAutoSyncEnabled(conn.autoSyncEnabled);
    setSyncIntervalMinutes(conn.syncIntervalMinutes);
    setActiveTab("connections");
    setNotice("Düzenleme modundasınız. Güvenlik gereği SOAP URL alanını tekrar girip kaydedin.");
  }

  async function handleSaveConnection(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!sessionToken) return;
    setErrorMsg(null);
    setNotice(null);

    const trimmedLabel = label.trim();
    const trimmedUrl = endpointUrl.trim();
    if (trimmedLabel.length < 2) {
      setErrorMsg("Bağlantı / Cari adı en az 2 karakter olmalıdır.");
      return;
    }
    if (!/^https?:\/\/.+/i.test(trimmedUrl)) {
      setErrorMsg("Geçerli bir ERP SOAP servis adresi girin.");
      return;
    }

    const seenLocations = new Set<string>();
    const locations = locationsText
      .split(",")
      .map((s) => s.trim())
      .filter((s) => {
        if (!s) return false;
        const key = s.toUpperCase();
        if (seenLocations.has(key)) return false;
        seenLocations.add(key);
        return true;
      });

    setSaving(true);
    try {
      const res = await apiConnectSaveConnection(gatewayUrl, sessionToken, {
        ...(editingId ? { id: editingId } : {}),
        label: trimmedLabel,
        ...(accountCode.trim() ? { accountCode: accountCode.trim() } : {}),
        providerCode,
        endpointUrl: trimmedUrl,
        soapNamespace: soapNamespace.trim() || "KorgunWebServis",
        ...(cfAccessClientId.trim() ? { cfAccessClientId: cfAccessClientId.trim() } : {}),
        ...(cfAccessClientSecret.trim() ? { cfAccessClientSecret: cfAccessClientSecret.trim() } : {}),
        locations: locations.length > 0 ? locations : ["01"],
        stockOperation: stockOperation.trim() || "GetWeb_Full_info_Stk_in_MevDet",
        catalogOperation: catalogOperation.trim() || "GetWeb_Full_info_Stk",
        priceFieldMapping: {
          siteListField: siteListField.trim() || "Fiyat1",
          siteSaleField: siteSaleField.trim() || "Fiyat2",
          marketplaceListField: mpListField.trim() || "Fiyat5",
          marketplaceSaleField: mpSaleField.trim() || "Fiyat6",
          dealerField: dealerField.trim() || "Fiyat3",
        },
        currency: "TRY",
        defaultVatRateBps: 1000,
        zeroStockMinCatalogCount: Math.max(0, zeroStockMinCatalogCount),
        protectZeroPrice,
        autoSyncEnabled,
        syncIntervalMinutes: Math.max(5, syncIntervalMinutes),
      });

      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "ERP bağlantısı kaydedilemedi.");
        return;
      }

      setNotice(`"${res.data.label}" AES-256-GCM ile şifrelenerek kaydedildi.`);
      resetForm();
      await loadConnections();
      setSelectedConnId(res.data.id);
    } finally {
      setSaving(false);
    }
  }

  async function handleTestConnection(connId: string): Promise<void> {
    if (!sessionToken) return;
    setTestingId(connId);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectTestConnection(gatewayUrl, sessionToken, connId);
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "ERP bağlantı testi başarısız.");
        return;
      }
      setNotice(res.data.message);
    } finally {
      setTestingId(null);
    }
  }

  async function handleRunSync(connId: string): Promise<void> {
    if (!sessionToken || !connId) return;
    setSyncing(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiConnectRunSync(gatewayUrl, sessionToken, connId);
      if (!res.ok) {
        setErrorMsg(res.errorMessage ?? "ERP senkronizasyonu başarısız oldu.");
      } else if (res.data) {
        setNotice(`${res.data.message} (${(res.data.durationMs / 1000).toFixed(1)} sn)`);
      }
      await loadConnections();
      await refreshActiveTabData(connId);
    } finally {
      setSyncing(false);
    }
  }

  async function handleDeleteConnection(connId: string): Promise<void> {
    if (!sessionToken) return;
    setErrorMsg(null);
    setNotice(null);
    const res = await apiConnectDeleteConnection(gatewayUrl, sessionToken, connId);
    if (!res.ok) {
      setErrorMsg(res.errorMessage ?? "Bağlantı silinemedi.");
      return;
    }
    setNotice("ERP bağlantısı ve bağlı stok kayıtları kaldırıldı.");
    await loadConnections();
    await refreshActiveTabData();
  }

  async function handleBarcodeSearch(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!sessionToken || !barcodeInput.trim()) return;
    setErrorMsg(null);
    const res = await apiConnectLookupBarcode(
      gatewayUrl,
      sessionToken,
      barcodeInput.trim(),
      selectedConnId || undefined,
    );
    if (!res.ok) {
      setErrorMsg(res.errorMessage ?? "Barkod sorgulanamadı.");
      return;
    }
    setBarcodeMatches(res.data ?? []);
  }

  if (!isLiveMode) {
    return (
      <section className="card">
        <div className="empty-state">
          <strong>Connect ERP için Canlı Cloudflare Girişi Gereklidir</strong>
          <span>
            ERP bağlantıları ayrı <code>omni-commerce-erp-connect</code> Worker servisi ve Cloudflare D1 üzerinde çalışır.
            Lütfen canlı Gateway adresiyle 2FA girişi yapın.
          </span>
        </div>
      </section>
    );
  }

  const activeConnection = connections.find((c) => c.id === selectedConnId);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      {/* Top Bar: Multi-Account ERP Selector & Tabs */}
      <section className="card" style={{ padding: "14px 18px" }}>
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
            <button
              type="button"
              className={`btn ${activeTab === "overview" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveTab("overview")}
            >
              Özet & Cron
            </button>
            {isSuperAdmin && (
              <>
                <button
                  type="button"
                  className={`btn ${activeTab === "connections" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setActiveTab("connections")}
                >
                  ERP / Cari Bağlantıları ({connections.length})
                </button>
                <button
                  type="button"
                  className={`btn ${activeTab === "storefronts" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setActiveTab("storefronts")}
                >
                  Mağaza / T-Soft ({storefronts.length})
                </button>
              </>
            )}
            <button
              type="button"
              className={`btn ${activeTab === "products" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveTab("products")}
            >
              Ürün, Stok & Fiyat
            </button>
            <button
              type="button"
              className={`btn ${activeTab === "barcode" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveTab("barcode")}
            >
              Barkod Sorgu
            </button>
            <button
              type="button"
              className={`btn ${activeTab === "logs" ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setActiveTab("logs")}
            >
              Loglar & Hatalar
            </button>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
            {connections.length > 0 && (
              <select
                className="tenant-select"
                aria-label="Aktif ERP veya cari bağlantısı"
                value={selectedConnId}
                onChange={(e) => setSelectedConnId(e.target.value)}
              >
                {connections.map((conn) => (
                  <option key={conn.id} value={conn.id}>
                    {conn.label}
                    {conn.accountCode ? ` (${conn.accountCode})` : ""}
                  </option>
                ))}
              </select>
            )}
            {selectedConnId && (
              <>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={syncing}
                  onClick={() => void handleRunSync(selectedConnId)}
                >
                  {syncing ? "ERP'den Çekiliyor..." : "Şimdi ERP'den Çek"}
                </button>
                <button
                  type="button"
                  className={`btn ${isStockedNoImageActive ? "btn-primary" : "btn-accent-soft"}`}
                  title="ERP stoğu 0'dan büyük olup henüz ana görseli olmayan ürünleri filtreler"
                  onClick={handleToggleStockedNoImage}
                >
                  Stoklu & Görselsiz
                </button>
                {activeStorefront && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={runningAutoDrafts || syncing}
                      title="Cron'u beklemeden T-Soft'ta eksik stoklu yeni ERP ürünlerini hemen Pasif taslak olarak açar"
                      onClick={() => void handleRunAutoDrafts()}
                    >
                      {runningAutoDrafts ? "T-Soft'a Açılıyor..." : "Eksikleri T-Soft'a Aç (Pasif)"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={repairLoading || repairApplying || syncing}
                      title="T-Soft'ta Renk/Beden veya Webservis Kodu hatalı varyantları silmeden önizler ve onayınızla yerinde düzeltir"
                      onClick={() => void handleOpenVariantRepairPreview()}
                    >
                      Hatalı Varyantları Düzelt
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </section>

      {errorMsg && (
        <div
          className="card"
          style={{
            padding: "12px 16px",
            borderColor: "rgba(239, 68, 68, 0.45)",
            color: "#ef4444",
          }}
        >
          {errorMsg}
        </div>
      )}

      {notice && (
        <div
          className="card"
          style={{
            padding: "12px 16px",
            borderColor: "rgba(16, 185, 129, 0.45)",
            color: "#10b981",
          }}
        >
          {notice}
        </div>
      )}

      {/* TAB 1: OVERVIEW */}
      {activeTab === "overview" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          <div className="kpi-grid">
            <div className="kpi-card">
              <span className="kpi-label">Toplam Barkod (SKU)</span>
              <strong className="kpi-value">{overview?.totalSkus ?? 0}</strong>
              <span className="kpi-sub">Seçili ERP / cari bağlantısı</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Stoklu Ürün</span>
              <strong className="kpi-value">{overview?.inStockSkus ?? 0}</strong>
              <span className="kpi-sub">Stoksuz: {overview?.outOfStockSkus ?? 0}</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Toplam Stok Adedi</span>
              <strong className="kpi-value">{overview?.totalStockQuantity ?? 0}</strong>
              <span className="kpi-sub">Tüm seçili lokasyonlar</span>
            </div>
            <div className="kpi-card">
              <span className="kpi-label">Gönderim Kuyruğu (Outbox)</span>
              <strong className="kpi-value">{overview?.pendingOutboxCount ?? 0}</strong>
              <span className="kpi-sub">Hata sayısı: {overview?.recentErrorCount ?? 0}</span>
              {isSuperAdmin && activeConnection && (
                <div style={{ display: "flex", gap: "6px", marginTop: "8px", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ padding: "5px 10px", fontSize: "12px" }}
                    disabled={drainingOutbox || clearingOutbox || (overview?.pendingOutboxCount ?? 0) === 0}
                    onClick={() => void handleDrainOutbox()}
                  >
                    {drainingOutbox ? "Gönderiliyor..." : "Kuyruğu Şimdi Gönder"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ padding: "5px 10px", fontSize: "12px" }}
                    disabled={clearingOutbox || drainingOutbox || (overview?.pendingOutboxCount ?? 0) === 0}
                    onClick={() => void handleClearOutbox()}
                  >
                    {clearingOutbox ? "Temizleniyor..." : "Kuyruğu Temizle"}
                  </button>
                </div>
              )}
            </div>
          </div>

          <section className="card">
            <div className="section-header">
              <h3 className="section-title">Aktif Bağlantı & Otomatik Cron Durumu</h3>
              {activeConnection ? (
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <span className={`badge ${activeConnection.autoSyncEnabled ? "badge-success" : "badge-neutral"}`}>
                    {activeConnection.autoSyncEnabled
                      ? `Otomatik Cron Aktif (${activeConnection.syncIntervalMinutes} dk)`
                      : "Manuel Çekim Modu"}
                  </span>
                  {isSuperAdmin && (
                    <button
                      type="button"
                      className={`btn ${activeConnection.autoSyncEnabled ? "btn-secondary" : "btn-primary"}`}
                      disabled={togglingCron}
                      onClick={() => void handleToggleAutoSync(activeConnection)}
                    >
                      {togglingCron
                        ? "Güncelleniyor..."
                        : activeConnection.autoSyncEnabled
                          ? "Otomatik Cron'u Durdur"
                          : `Otomatik ${activeConnection.syncIntervalMinutes || 5} dk Cron'u Aç`}
                    </button>
                  )}
                </div>
              ) : (
                <span className="badge badge-neutral">Bağlantı Yok</span>
              )}
            </div>

            {!activeConnection ? (
              <div className="empty-state">
                <strong>Henüz ERP / Cari Bağlantısı Eklenmedi</strong>
                <span>
                  {isSuperAdmin
                    ? "\"ERP / Cari Bağlantıları\" sekmesinden ilk Korgün SOAP bağlantınızı ekleyin. Yarın başka bir cari veya firma eklendiğinde aynı ekrandan yeni profil açabilirsiniz."
                    : "Henüz aktif bir ERP bağlantısı tanımlanmamış. Yönetici ile iletişime geçin."}
                </span>
                {isSuperAdmin && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ marginTop: "10px" }}
                    onClick={() => setActiveTab("connections")}
                  >
                    İlk ERP Bağlantısını Ekle
                  </button>
                )}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px" }}>
                <div>
                  <strong>Bağlantı:</strong> {activeConnection.label}{" "}
                  {activeConnection.accountCode ? `(${activeConnection.accountCode})` : ""}
                  {isSuperAdmin && (
                    <>
                      {" "}— <code>{activeConnection.endpointMasked}</code>
                    </>
                  )}
                </div>
                <div>
                  <strong>Lokasyonlar:</strong> {activeConnection.locations.join(", ")} ·{" "}
                  <strong>Sıfır Stok Koruma Eşiği:</strong> {activeConnection.zeroStockMinCatalogCount} satır ·{" "}
                  <strong>0 TL Koruma:</strong> {activeConnection.protectZeroPrice ? "Aktif" : "Kapalı"}
                </div>
                <div>
                  <strong>Son Senkronizasyon (TR):</strong>{" "}
                  {overview?.lastSync
                    ? `${formatTrDateTime(overview.lastSync.createdAt)} — ${overview.lastSync.message}`
                    : "Henüz çekim yapılmadı."}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: CONNECTIONS & PRICE RULES */}
      {isSuperAdmin && activeTab === "connections" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
          <section className="card">
            <div className="section-header">
              <h3 className="section-title">
                {editingId ? "ERP / Cari Bağlantısını Güncelle" : "Yeni ERP / Cari Bağlantısı Ekle"}
              </h3>
              <span className="badge badge-success">AES-256-GCM Şifreli · Çoklu Cari Destekli</span>
            </div>

            <form
              onSubmit={(e) => void handleSaveConnection(e)}
              style={{ display: "flex", flexDirection: "column", gap: "14px" }}
            >
              <div className="settings-grid">
                <div>
                  <label className="field-label" htmlFor="erp-label">
                    Bağlantı / Firma Adı
                  </label>
                  <input
                    id="erp-label"
                    className="input"
                    type="text"
                    value={label}
                    placeholder="Örn: Ana Cari - Korgün Merkez"
                    onChange={(e) => setLabel(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-account-code">
                    Cari / Profil Kodu (Opsiyonel)
                  </label>
                  <input
                    id="erp-account-code"
                    className="input"
                    type="text"
                    value={accountCode}
                    placeholder="Örn: CARI-01"
                    onChange={(e) => setAccountCode(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-provider">
                    ERP Altyapısı
                  </label>
                  <select
                    id="erp-provider"
                    className="input"
                    value={providerCode}
                    onChange={(e) => setProviderCode(e.target.value as ErpProviderCode)}
                  >
                    <option value="korgun_soap">Korgün ERP (SOAP Web Servisi)</option>
                    <option value="logo_rest" disabled>
                      Logo ERP (Yakında)
                    </option>
                    <option value="mikro_api" disabled>
                      Mikro ERP (Yakında)
                    </option>
                    <option value="nebim_v3" disabled>
                      Nebim V3 (Yakında)
                    </option>
                  </select>
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-url">
                    SOAP Servis Adresi (.asmx)
                  </label>
                  <input
                    id="erp-url"
                    className="input"
                    type="url"
                    value={endpointUrl}
                    placeholder="ERP SOAP web servis adresi"
                    onChange={(e) => setEndpointUrl(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-ns">
                    SOAP Namespace
                  </label>
                  <input
                    id="erp-ns"
                    className="input"
                    type="text"
                    value={soapNamespace}
                    onChange={(e) => setSoapNamespace(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-locs">
                    Depo / Lokasyon Kodları (virgülle)
                  </label>
                  <input
                    id="erp-locs"
                    className="input"
                    type="text"
                    value={locationsText}
                    placeholder="01, 02"
                    onChange={(e) => setLocationsText(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-cf-id">
                    CF-Access-Client-Id (Tunnel varsa)
                  </label>
                  <input
                    id="erp-cf-id"
                    className="input"
                    type="text"
                    value={cfAccessClientId}
                    placeholder="Opsiyonel Cloudflare Access ID"
                    onChange={(e) => setCfAccessClientId(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-cf-secret">
                    CF-Access-Client-Secret (Tunnel varsa)
                  </label>
                  <input
                    id="erp-cf-secret"
                    className="input"
                    type="password"
                    value={cfAccessClientSecret}
                    placeholder="Opsiyonel Cloudflare Access Secret"
                    onChange={(e) => setCfAccessClientSecret(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-op-stock">
                    Stok & Fiyat Metodu
                  </label>
                  <input
                    id="erp-op-stock"
                    className="input"
                    type="text"
                    value={stockOperation}
                    onChange={(e) => setStockOperation(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="erp-op-cat">
                    Katalog Metodu
                  </label>
                  <input
                    id="erp-op-cat"
                    className="input"
                    type="text"
                    value={catalogOperation}
                    onChange={(e) => setCatalogOperation(e.target.value)}
                  />
                </div>
              </div>

              <div className="settings-grid">
                <div>
                  <label className="field-label" htmlFor="map-s1">Site Liste Fiyatı</label>
                  <input id="map-s1" className="input" value={siteListField} onChange={(e) => setSiteListField(e.target.value)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="map-s2">Site İndirimli Fiyat</label>
                  <input id="map-s2" className="input" value={siteSaleField} onChange={(e) => setSiteSaleField(e.target.value)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="map-m1">Pazaryeri Liste</label>
                  <input id="map-m1" className="input" value={mpListField} onChange={(e) => setMpListField(e.target.value)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="map-m2">Pazaryeri Satış</label>
                  <input id="map-m2" className="input" value={mpSaleField} onChange={(e) => setMpSaleField(e.target.value)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="map-d1">Bayi Fiyatı</label>
                  <input id="map-d1" className="input" value={dealerField} onChange={(e) => setDealerField(e.target.value)} />
                </div>
                <div>
                  <label className="field-label" htmlFor="zero-guard">Sıfır Stok Koruma Eşiği (Min Satır)</label>
                  <input
                    id="zero-guard"
                    className="input"
                    type="number"
                    min={0}
                    value={zeroStockMinCatalogCount}
                    onChange={(e) => setZeroStockMinCatalogCount(Number(e.target.value) || 0)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="sync-int">Otomatik Çekim Aralığı (dk)</label>
                  <input
                    id="sync-int"
                    className="input"
                    type="number"
                    min={5}
                    value={syncIntervalMinutes}
                    onChange={(e) => setSyncIntervalMinutes(Math.max(5, Number(e.target.value) || 5))}
                  />
                </div>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: "18px", fontSize: "13px" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={protectZeroPrice}
                    onChange={(e) => setProtectZeroPrice(e.target.checked)}
                  />
                  0 TL Fiyat Koruması (ERP 0 dönerse mevcut fiyatı koru)
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={autoSyncEnabled}
                    onChange={(e) => setAutoSyncEnabled(e.target.checked)}
                  />
                  5 Dakikalık Otomatik Cron Senkronizasyonu Aktif
                </label>
              </div>

              <div style={{ display: "flex", gap: "10px" }}>
                <button type="submit" className="btn btn-primary" disabled={saving}>
                  {saving ? "Kaydediliyor..." : editingId ? "Değişiklikleri Kaydet" : "ERP Bağlantısını Kaydet"}
                </button>
                {editingId && (
                  <button type="button" className="btn btn-secondary" onClick={resetForm}>
                    İptal
                  </button>
                )}
              </div>
            </form>
          </section>

          <section className="card">
            <div className="section-header">
              <h3 className="section-title">Kayıtlı ERP / Cari Profilleri</h3>
              <span className="badge badge-neutral">{connections.length} kayıt</span>
            </div>
            {connections.length === 0 ? (
              <div className="empty-state">
                <strong>Henüz kayıtlı ERP bağlantısı yok.</strong>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Bağlantı / Cari</th>
                      <th>Adres (Maskeli)</th>
                      <th>Lokasyon</th>
                      <th>Cron</th>
                      <th>Son Durum</th>
                      <th>İşlem</th>
                    </tr>
                  </thead>
                  <tbody>
                    {connections.map((conn) => (
                      <tr key={conn.id}>
                        <td>
                          <strong>{conn.label}</strong>
                          {conn.accountCode && <div style={{ fontSize: "12px", opacity: 0.7 }}>{conn.accountCode}</div>}
                        </td>
                        <td>
                          <code>{conn.endpointMasked}</code>
                          {conn.hasCfAccessSecret && (
                            <span className="badge badge-success" style={{ marginLeft: "6px" }}>
                              CF Tunnel
                            </span>
                          )}
                        </td>
                        <td>{conn.locations.join(", ")}</td>
                        <td>{conn.autoSyncEnabled ? `${conn.syncIntervalMinutes} dk` : "Manuel"}</td>
                        <td>
                          <span className={`badge ${conn.lastSyncStatus === "error" ? "badge-neutral" : "badge-success"}`}>
                            {conn.lastSyncStatus ?? "Hazır"}
                          </span>
                        </td>
                        <td style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={testingId === conn.id}
                            onClick={() => void handleTestConnection(conn.id)}
                          >
                            {testingId === conn.id ? "Test..." : "Test Et"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={syncing}
                            onClick={() => void handleRunSync(conn.id)}
                          >
                            Çek
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => startEditConnection(conn)}
                          >
                            Düzenle
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            onClick={() => void handleDeleteConnection(conn.id)}
                          >
                            Sil
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 3: PRODUCTS, STOCK & PRICES */}
      {activeTab === "products" && (
        <section className="card">
          <div style={{ display: "flex", flexDirection: "column", gap: "12px", marginBottom: "16px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <div style={{ position: "relative", flex: "1 1 320px", minWidth: "260px" }}>
                {loading || searchPending ? (
                  <span
                    className="spinner"
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: "13px",
                      top: "50%",
                      marginTop: "-8px",
                      width: "16px",
                      height: "16px",
                      borderWidth: "2.5px",
                      pointerEvents: "none",
                    }}
                  />
                ) : (
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: "13px",
                      top: "50%",
                      transform: "translateY(-50%)",
                      color: "var(--accent)",
                      pointerEvents: "none",
                    }}
                  >
                    <circle cx="11" cy="11" r="8" />
                    <path d="m21 21-4.35-4.35" />
                  </svg>
                )}
                <input
                  className="input"
                  style={{
                    width: "100%",
                    padding: "10px 36px 10px 38px",
                    fontSize: "14px",
                    fontWeight: 500,
                    borderWidth: "1.5px",
                    borderColor: "var(--accent)",
                    boxShadow: "0 0 0 3px rgba(91, 61, 245, 0.08)",
                  }}
                  type="text"
                  placeholder="Ürün adı, model kodu, barkod veya renk ara..."
                  value={productQuery}
                  onChange={(e) => setProductQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      setDebouncedQuery(productQuery);
                      void refreshActiveTabData(undefined, productQuery);
                    }
                  }}
                />
                {productQuery && (
                  <button
                    type="button"
                    aria-label="Aramayı temizle"
                    onClick={() => {
                      setProductQuery("");
                      setDebouncedQuery("");
                      void refreshActiveTabData(undefined, "");
                    }}
                    style={{
                      position: "absolute",
                      right: "10px",
                      top: "50%",
                      transform: "translateY(-50%)",
                      border: "none",
                      background: "transparent",
                      cursor: "pointer",
                      fontSize: "16px",
                      lineHeight: 1,
                      opacity: 0.65,
                      color: "inherit",
                      padding: "4px",
                    }}
                  >
                    ×
                  </button>
                )}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                style={{
                  padding: "10px 18px",
                  fontSize: "14px",
                  fontWeight: 600,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "8px",
                }}
                disabled={loading || searchPending}
                onClick={() => {
                  setDebouncedQuery(productQuery);
                  void refreshActiveTabData(undefined, productQuery);
                }}
              >
                {(loading || searchPending) && (
                  <span className="spinner spinner-white" style={{ width: "14px", height: "14px", borderWidth: "2px" }} />
                )}
                {loading || searchPending ? "Aranıyor..." : "Ara / Yenile"}
              </button>
            </div>

            <div className="filter-toolbar-box">
              <div className="filter-toolbar-group">
                <div style={{ display: "inline-flex", gap: "4px" }}>
                  <button
                    type="button"
                    className={`btn ${productViewMode === "grouped" ? "btn-primary" : "btn-secondary"}`}
                    style={{ padding: "6px 11px", fontSize: "12px" }}
                    onClick={() => setProductViewMode("grouped")}
                  >
                    Model Bazlı
                  </button>
                  <button
                    type="button"
                    className={`btn ${productViewMode === "flat" ? "btn-primary" : "btn-secondary"}`}
                    style={{ padding: "6px 11px", fontSize: "12px" }}
                    onClick={() => setProductViewMode("flat")}
                  >
                    Düz Barkod
                  </button>
                </div>

                {productViewMode === "grouped" && (
                  <>
                    <label className="filter-inline-field">
                      <span>Durum:</span>
                      <select
                        className="input"
                        style={{ width: "auto", minWidth: "96px", padding: "6px 10px", fontSize: "12px" }}
                        aria-label="Durum filtresi"
                        value={statusFilter}
                        onChange={(e) => setStatusFilter(e.target.value as "all" | "active" | "passive")}
                      >
                        <option value="all">Tümü</option>
                        <option value="active">Aktif</option>
                        <option value="passive">Pasif</option>
                      </select>
                    </label>
                    <label className="filter-inline-field">
                      <span>Görsel:</span>
                      <select
                        className="input"
                        style={{ width: "auto", minWidth: "92px", padding: "6px 10px", fontSize: "12px" }}
                        aria-label="Görsel filtresi"
                        value={hasImageFilter}
                        onChange={(e) => setHasImageFilter(e.target.value as "all" | "yes" | "no")}
                      >
                        <option value="all">Tümü</option>
                        <option value="yes">Var</option>
                        <option value="no">Yok</option>
                      </select>
                    </label>
                  </>
                )}

                <label className="filter-inline-field">
                  <span>Stok:</span>
                  <select
                    className="input"
                    style={{ width: "auto", minWidth: "108px", padding: "6px 10px", fontSize: "12px" }}
                    aria-label="Stok filtresi"
                    value={stockFilter}
                    onChange={(e) => setStockFilter(e.target.value as "all" | "in_stock" | "out_of_stock")}
                  >
                    <option value="all">Tümü</option>
                    <option value="in_stock">Stoklu (&gt;0)</option>
                    <option value="out_of_stock">Stoksuz (0)</option>
                  </select>
                </label>

                {productViewMode === "grouped" && (
                  <label className="filter-inline-field">
                    <span>Bayi:</span>
                    <select
                      className="input"
                      style={{ width: "auto", minWidth: "92px", padding: "6px 10px", fontSize: "12px" }}
                      aria-label="Bayi filtresi"
                      value={dealerFilter}
                      onChange={(e) => setDealerFilter(e.target.value as "all" | "active" | "passive")}
                    >
                      <option value="all">Tümü</option>
                      <option value="active">Aktif</option>
                      <option value="passive">Pasif</option>
                    </select>
                  </label>
                )}

                <label className="filter-inline-field">
                  <span>Sıralama:</span>
                  <select
                    className="input"
                    style={{ width: "auto", minWidth: "175px", padding: "6px 10px", fontSize: "12px" }}
                    aria-label="Sıralama"
                    value={sortSelectValue}
                    onChange={(e) => handleSortSelectChange(e.target.value)}
                  >
                    <option value="default:asc">Varsayılan (Kod A→Z)</option>
                    <option value="stock:desc">Stok: Çoktan Aza</option>
                    <option value="stock:asc">Stok: Azdan Çoğa</option>
                    <option value="sitePrice:desc">Site Fiyatı: Yüksekten Düşüğe</option>
                    <option value="sitePrice:asc">Site Fiyatı: Düşükten Yükseğe</option>
                    <option value="marketplacePrice:desc">Pazaryeri: Yüksekten Düşüğe</option>
                    <option value="dealerPrice:desc">Bayi Fiyatı: Yüksekten Düşüğe</option>
                    {productViewMode === "grouped" && (
                      <>
                        <option value="image:desc">Görsel: Var Önce</option>
                        <option value="image:asc">Görsel: Yok Önce</option>
                        <option value="status:desc">Durum: Aktif Önce</option>
                        <option value="dealer:desc">Bayi: Aktif Önce</option>
                      </>
                    )}
                    <option value="code:asc">Ürün Kodu: A→Z</option>
                    <option value="code:desc">Ürün Kodu: Z→A</option>
                  </select>
                </label>
              </div>

              <button
                type="button"
                className="btn btn-accent-soft"
                style={{ padding: "6px 12px", fontSize: "12px", display: "inline-flex", alignItems: "center", gap: "6px" }}
                disabled={productViewMode === "grouped" ? sortedModels.length === 0 : sortedProducts.length === 0}
                onClick={handleExportExcel}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                Excel İndir
              </button>
            </div>
          </div>

          {loading || searchPending ? (
            <div className="search-loading-box" role="status" aria-live="polite">
              <div className="search-loading-bar" />
              <span className="spinner" style={{ width: "40px", height: "40px", borderWidth: "4px" }} />
              <strong style={{ fontSize: "16px", color: "var(--accent)" }}>
                {productQuery.trim()
                  ? `"${productQuery.trim()}" için sonuçlar aranıyor...`
                  : "Ürün listesi yükleniyor..."}
              </strong>
              <span style={{ fontSize: "13px", opacity: 0.72 }}>
                Arama tamamlandığında sonuç listesi otomatik olarak açılacaktır.
              </span>
            </div>
          ) : productViewMode === "grouped" ? (
            sortedModels.length === 0 ? (
              <div className="empty-state">
                <strong>Gösterilecek model kaydı bulunamadı</strong>
                <span>Filtreleri değiştirin veya "Şimdi ERP'den Çek" butonuna basarak listeyi güncelleyin.</span>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: "32px" }} />
                      <th
                        className={`th-sortable${sortBy === "code" ? " active" : ""}`}
                        onClick={() => handleSortColumn("code")}
                      >
                        Model Kodu / Adı
                        <span className="th-sort-icon">{getSortIcon("code")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "image" ? " active" : ""}`}
                        onClick={() => handleSortColumn("image")}
                      >
                        Görsel
                        <span className="th-sort-icon">{getSortIcon("image")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "color" ? " active" : ""}`}
                        onClick={() => handleSortColumn("color")}
                      >
                        Renk
                        <span className="th-sort-icon">{getSortIcon("color")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "stock" ? " active" : ""}`}
                        onClick={() => handleSortColumn("stock")}
                      >
                        Stok
                        <span className="th-sort-icon">{getSortIcon("stock")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "sitePrice" ? " active" : ""}`}
                        onClick={() => handleSortColumn("sitePrice")}
                      >
                        Site (Liste / Satış)
                        <span className="th-sort-icon">{getSortIcon("sitePrice")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "marketplacePrice" ? " active" : ""}`}
                        onClick={() => handleSortColumn("marketplacePrice")}
                      >
                        Pazaryeri (Liste / Satış)
                        <span className="th-sort-icon">{getSortIcon("marketplacePrice")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "dealerPrice" ? " active" : ""}`}
                        onClick={() => handleSortColumn("dealerPrice")}
                      >
                        Bayi Fiyatı
                        <span className="th-sort-icon">{getSortIcon("dealerPrice")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "status" ? " active" : ""}`}
                        onClick={() => handleSortColumn("status")}
                      >
                        Durum
                        <span className="th-sort-icon">{getSortIcon("status")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "dealer" ? " active" : ""}`}
                        onClick={() => handleSortColumn("dealer")}
                      >
                        Bayi
                        <span className="th-sort-icon">{getSortIcon("dealer")}</span>
                      </th>
                      <th
                        className={`th-sortable${sortBy === "marketplace" ? " active" : ""}`}
                        onClick={() => handleSortColumn("marketplace")}
                      >
                        Pazaryeri
                        <span className="th-sort-icon">{getSortIcon("marketplace")}</span>
                      </th>
                      <th>İşlem</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedModels.map((model) => {
                      const isOpen = Boolean(expandedModels[model.groupKey]);
                      const displayTitle = model.customTitle || model.productName || "-";
                      return (
                        <Fragment key={model.groupKey}>
                          <tr
                            style={{ cursor: "pointer" }}
                            onClick={() => toggleModelRow(model)}
                          >
                            <td style={{ textAlign: "center", fontWeight: 700, opacity: 0.7 }}>
                              {isOpen ? "▾" : "▸"}
                            </td>
                            <td>
                              <strong>{formatModelDisplayCode(model)}</strong>
                              <div style={{ fontSize: "12px", opacity: 0.8 }}>{displayTitle}</div>
                              {model.primaryCategoryName && (
                                <div style={{ fontSize: "11px", color: "var(--accent)" }}>
                                  {model.primaryCategoryName}
                                  {model.categoryCount > 1 ? ` (+${model.categoryCount - 1})` : ""}
                                </div>
                              )}
                            </td>
                            <td>
                              <span className={`badge ${model.hasImages ? "badge-success" : "badge-neutral"}`}>
                                {model.hasImages ? `Var (${model.imageCount})` : "Yok"}
                              </span>
                            </td>
                            <td>{model.colorName || model.colorCode || "-"}</td>
                            <td>
                              <span className={`badge ${model.totalStock > 0 ? "badge-success" : "badge-neutral"}`}>
                                {model.totalStock}
                              </span>
                            </td>
                            <td>
                              {formatMinorMoney(model.siteListMinor, model.currency)} /{" "}
                              <strong>{formatMinorMoney(model.siteSaleMinor, model.currency)}</strong>
                            </td>
                            <td>
                              {formatMinorMoney(model.marketplaceListMinor, model.currency)} /{" "}
                              <strong>{formatMinorMoney(model.marketplaceSaleMinor, model.currency)}</strong>
                            </td>
                            <td>{formatMinorMoney(model.dealerMinor, model.currency)}</td>
                            <td>
                              <button
                                type="button"
                                className={`badge ${model.isPublished ? "badge-success" : "badge-neutral"}`}
                                disabled={togglingActiveKey === model.groupKey}
                                title={
                                  model.isPublished
                                    ? "Tıklayarak ürünü T-Soft'ta pasif yap"
                                    : "Tıklayarak ürünü T-Soft'ta aktif yap"
                                }
                                style={{
                                  cursor: togglingActiveKey === model.groupKey ? "wait" : "pointer",
                                  border: model.isPublished
                                    ? "1px solid rgba(22, 163, 74, 0.35)"
                                    : "1px solid rgba(100, 116, 139, 0.28)",
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                  whiteSpace: "nowrap",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleQuickToggleActive(model);
                                }}
                              >
                                {togglingActiveKey === model.groupKey && (
                                  <span className="spinner" style={{ width: "11px", height: "11px", borderWidth: "2px" }} />
                                )}
                                {togglingActiveKey === model.groupKey
                                  ? "Güncelleniyor..."
                                  : model.isPublished
                                    ? "Aktif"
                                    : "Pasif"}
                              </button>
                            </td>
                            <td>
                              <button
                                type="button"
                                className={`badge ${model.dealerActive ? "badge-success" : "badge-neutral"}`}
                                disabled={togglingDealerKey === model.groupKey}
                                title={
                                  !model.dealerActive && model.dealerMinor <= 0
                                    ? "Bayi fiyatı 0 TL olduğu için aktif edilemez"
                                    : model.dealerActive
                                      ? "Tıklayarak bayi görünürlüğünü pasif yap"
                                      : "Tıklayarak bayi görünürlüğünü aktif yap"
                                }
                                style={{
                                  cursor:
                                    togglingDealerKey === model.groupKey
                                      ? "wait"
                                      : !model.dealerActive && model.dealerMinor <= 0
                                        ? "not-allowed"
                                        : "pointer",
                                  border: model.dealerActive
                                    ? "1px solid rgba(22, 163, 74, 0.35)"
                                    : "1px solid rgba(100, 116, 139, 0.28)",
                                  opacity: !model.dealerActive && model.dealerMinor <= 0 ? 0.65 : 1,
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                  whiteSpace: "nowrap",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleQuickToggleDealer(model);
                                }}
                              >
                                {togglingDealerKey === model.groupKey && (
                                  <span className="spinner" style={{ width: "11px", height: "11px", borderWidth: "2px" }} />
                                )}
                                {togglingDealerKey === model.groupKey
                                  ? "Güncelleniyor..."
                                  : model.dealerActive
                                    ? "Bayi Aktif"
                                    : "Bayi Pasif"}
                              </button>
                            </td>
                            <td>
                              <button
                                type="button"
                                className={`badge ${model.marketplaceActive ? "badge-success" : "badge-neutral"}`}
                                disabled={togglingMarketplaceKey === model.groupKey}
                                title={
                                  !marketplaceToggleEnabled
                                    ? "Ayarlar ekranından kapatılmış — açmak için Ayarlar'a gidin"
                                    : !model.marketplaceActive && model.marketplaceSaleMinor <= 0
                                      ? "Pazaryeri satış fiyatı 0 TL olduğu için aktif edilemez"
                                      : model.marketplaceActive
                                        ? "Tıklayarak ürünü tüm bağlı pazaryerlerinde (Trendyol, Hepsiburada, N11) satışa kapat"
                                        : "Tıklayarak ürünü tüm bağlı pazaryerlerinde (Trendyol, Hepsiburada, N11) satışa aç"
                                }
                                style={{
                                  cursor:
                                    togglingMarketplaceKey === model.groupKey
                                      ? "wait"
                                      : !marketplaceToggleEnabled || (!model.marketplaceActive && model.marketplaceSaleMinor <= 0)
                                        ? "not-allowed"
                                        : "pointer",
                                  border: model.marketplaceActive
                                    ? "1px solid rgba(22, 163, 74, 0.35)"
                                    : "1px solid rgba(100, 116, 139, 0.28)",
                                  opacity: !marketplaceToggleEnabled || (!model.marketplaceActive && model.marketplaceSaleMinor <= 0) ? 0.65 : 1,
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: "5px",
                                  whiteSpace: "nowrap",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleQuickToggleMarketplace(model);
                                }}
                              >
                                {togglingMarketplaceKey === model.groupKey && (
                                  <span className="spinner" style={{ width: "11px", height: "11px", borderWidth: "2px" }} />
                                )}
                                {togglingMarketplaceKey === model.groupKey
                                  ? "Güncelleniyor..."
                                  : model.marketplaceActive
                                    ? "Pazaryeri Aktif"
                                    : "Pazaryeri Pasif"}
                              </button>
                            </td>
                            <td>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  style={{ padding: "5px 10px", fontSize: "12px" }}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setEditingModel(model);
                                  }}
                                >
                                  Düzenle
                                </button>
                                {activeStorefront && model.externalProductId && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary"
                                    style={{ padding: "5px 10px", fontSize: "12px", whiteSpace: "nowrap" }}
                                    disabled={repairLoading || repairApplying}
                                    title="Bu ürünün hatalı varyantlarını (Renk/Beden/Webservis Kodu) silmeden önizle ve yerinde düzelt"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleOpenVariantRepairPreview(
                                        model.groupKey,
                                        `Tekil Ürün: ${model.productCode} — ${model.customTitle || model.productName}`,
                                      );
                                    }}
                                  >
                                    Varyant Onar
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  style={{ padding: "5px 10px", fontSize: "12px", whiteSpace: "nowrap" }}
                                  disabled={openingSiteKey === model.groupKey || !activeStorefront}
                                  title="Ürünü mağaza sitesinde aç"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleOpenProductSite(model);
                                  }}
                                >
                                  {openingSiteKey === model.groupKey ? "..." : "Site ↗"}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-secondary"
                                  style={{
                                    padding: "5px 10px",
                                    fontSize: "12px",
                                    whiteSpace: "nowrap",
                                    color: "#dc2626",
                                    borderColor: "rgba(220, 38, 38, 0.35)",
                                  }}
                                  disabled={deletingModelKey === model.groupKey}
                                  title="Ürünü Connect ERP listesinden sil"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleDeleteModel(model);
                                  }}
                                >
                                  {deletingModelKey === model.groupKey ? "..." : "Sil"}
                                </button>
                              </div>
                            </td>
                          </tr>
                          {isOpen && (
                            <tr>
                              <td colSpan={12} style={{ padding: "10px 18px 16px 42px", background: "rgba(128,128,128,0.05)" }}>
                                <table className="table" style={{ margin: 0 }}>
                                  <thead>
                                    <tr>
                                      <th>Beden</th>
                                      <th>Barkod</th>
                                      <th>Stok</th>
                                      <th>Son Hareket ( Stok )</th>
                                      <th>Site (Liste / Satış)</th>
                                      <th>Pazaryeri (Liste / Satış)</th>
                                      <th>Bayi</th>
                                      <th>Son Çekim</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {model.variants.map((v) => {
                                      const fetchedMove = variantMovements[v.barcode];
                                      const moveIso = fetchedMove !== undefined ? fetchedMove.lastMovementAt : (v.lastMovementAt ?? null);
                                      const moveSource = fetchedMove !== undefined ? fetchedMove.source : (v.lastMovementSource ?? null);
                                      const isMoveLoading =
                                        !moveIso && fetchedMove === undefined && Boolean(loadingMovementsByGroup[model.groupKey]);
                                      const formattedMove = formatLastMovement(moveIso, moveSource);
                                      return (
                                        <tr key={v.barcode}>
                                          <td><strong>{v.sizeName || v.sizeCode || "-"}</strong></td>
                                          <td><code>{v.barcode}</code></td>
                                          <td>
                                            <span className={`badge ${v.stockQuantity > 0 ? "badge-success" : "badge-neutral"}`}>
                                              {v.stockQuantity}
                                            </span>
                                          </td>
                                          <td>
                                            {isMoveLoading ? (
                                              <span style={{ fontSize: "12px", opacity: 0.65 }}>Kontrol ediliyor...</span>
                                            ) : (
                                              <div style={{ lineHeight: 1.3 }}>
                                                <div
                                                  style={{
                                                    fontSize: "12.5px",
                                                    fontWeight: formattedMove.isStale ? 600 : 500,
                                                    color: formattedMove.isStale ? "#b45309" : "inherit",
                                                  }}
                                                >
                                                  {formattedMove.primary}
                                                </div>
                                                <div style={{ fontSize: "11px", opacity: 0.65 }}>
                                                  {formattedMove.secondary}
                                                </div>
                                              </div>
                                            )}
                                          </td>
                                          <td>
                                            {formatMinorMoney(v.siteListMinor, model.currency)} /{" "}
                                            <strong>{formatMinorMoney(v.siteSaleMinor, model.currency)}</strong>
                                          </td>
                                          <td>
                                            {formatMinorMoney(v.marketplaceListMinor, model.currency)} /{" "}
                                            <strong>{formatMinorMoney(v.marketplaceSaleMinor, model.currency)}</strong>
                                          </td>
                                          <td>{formatMinorMoney(v.dealerMinor, model.currency)}</td>
                                          <td style={{ fontSize: "12px", opacity: 0.75 }}>
                                            {v.lastSyncedAt.replace("T", " ").slice(0, 19)}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </tbody>
                                </table>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )
          ) : sortedProducts.length === 0 ? (
            <div className="empty-state">
              <strong>Gösterilecek ürün kaydı bulunamadı</strong>
              <span>Filtreleri değiştirin veya "Şimdi ERP'den Çek" butonuna basarak listeyi güncelleyin.</span>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th
                      className={`th-sortable${sortBy === "code" ? " active" : ""}`}
                      onClick={() => handleSortColumn("code")}
                    >
                      Barkod
                      <span className="th-sort-icon">{getSortIcon("code")}</span>
                    </th>
                    <th>Ürün Kodu / Adı</th>
                    <th
                      className={`th-sortable${sortBy === "color" ? " active" : ""}`}
                      onClick={() => handleSortColumn("color")}
                    >
                      Renk / Beden
                      <span className="th-sort-icon">{getSortIcon("color")}</span>
                    </th>
                    <th
                      className={`th-sortable${sortBy === "stock" ? " active" : ""}`}
                      onClick={() => handleSortColumn("stock")}
                    >
                      Stok
                      <span className="th-sort-icon">{getSortIcon("stock")}</span>
                    </th>
                    <th
                      className={`th-sortable${sortBy === "sitePrice" ? " active" : ""}`}
                      onClick={() => handleSortColumn("sitePrice")}
                    >
                      Site (Liste / Satış)
                      <span className="th-sort-icon">{getSortIcon("sitePrice")}</span>
                    </th>
                    <th
                      className={`th-sortable${sortBy === "marketplacePrice" ? " active" : ""}`}
                      onClick={() => handleSortColumn("marketplacePrice")}
                    >
                      Pazaryeri (Liste / Satış)
                      <span className="th-sort-icon">{getSortIcon("marketplacePrice")}</span>
                    </th>
                    <th
                      className={`th-sortable${sortBy === "dealerPrice" ? " active" : ""}`}
                      onClick={() => handleSortColumn("dealerPrice")}
                    >
                      Bayi
                      <span className="th-sort-icon">{getSortIcon("dealerPrice")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {sortedProducts.map((item) => (
                    <tr key={item.barcode}>
                      <td>
                        <code>{item.barcode}</code>
                      </td>
                      <td>
                        <strong>{formatModelDisplayCode(item)}</strong>
                        <div style={{ fontSize: "12px", opacity: 0.75 }}>{item.productName || "-"}</div>
                      </td>
                      <td>
                        {item.colorName || item.colorCode || "-"} / {item.sizeName || item.sizeCode || "-"}
                      </td>
                      <td>
                        <span className={`badge ${item.stockQuantity > 0 ? "badge-success" : "badge-neutral"}`}>
                          {item.stockQuantity}
                        </span>
                      </td>
                      <td>
                        {formatMinorMoney(item.siteListMinor, item.currency)} /{" "}
                        <strong>{formatMinorMoney(item.siteSaleMinor, item.currency)}</strong>
                      </td>
                      <td>
                        {formatMinorMoney(item.marketplaceListMinor, item.currency)} /{" "}
                        <strong>{formatMinorMoney(item.marketplaceSaleMinor, item.currency)}</strong>
                      </td>
                      <td>{formatMinorMoney(item.dealerMinor, item.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* TAB 4: BARCODE LOOKUP */}
      {activeTab === "barcode" && (
        <section className="card">
          <div className="section-header">
            <h3 className="section-title">Hızlı Barkod / Ürün Kodu Sorgu</h3>
          </div>
          <form
            onSubmit={(e) => void handleBarcodeSearch(e)}
            style={{ display: "flex", gap: "10px", marginBottom: "16px" }}
          >
            <input
              className="input"
              style={{ maxWidth: "360px" }}
              type="text"
              placeholder="Barkod okutun veya ürün kodu yazın..."
              value={barcodeInput}
              onChange={(e) => setBarcodeInput(e.target.value)}
            />
            <button type="submit" className="btn btn-primary">
              Sorgula
            </button>
          </form>

          {barcodeMatches !== null && barcodeMatches.length === 0 && (
            <div className="empty-state">
              <strong>Eşleşen barkod bulunamadı.</strong>
            </div>
          )}

          {barcodeMatches && barcodeMatches.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Barkod</th>
                    <th>Ürün</th>
                    <th>Renk / Beden</th>
                    <th>Stok</th>
                    <th>Site Satış</th>
                    <th>Pazaryeri Satış</th>
                    <th>Son Çekim</th>
                  </tr>
                </thead>
                <tbody>
                  {barcodeMatches.map((m) => (
                    <tr key={`${m.connectionId}_${m.barcode}`}>
                      <td><code>{m.barcode}</code></td>
                      <td>
                        <strong>{formatModelDisplayCode(m)}</strong> — {m.productName}
                      </td>
                      <td>{m.colorName || m.colorCode} / {m.sizeName || m.sizeCode}</td>
                      <td><strong>{m.stockQuantity}</strong></td>
                      <td>{formatMinorMoney(m.siteSaleMinor, m.currency)}</td>
                      <td>{formatMinorMoney(m.marketplaceSaleMinor, m.currency)}</td>
                      <td>{m.lastSyncedAt.replace("T", " ").slice(0, 19)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* TAB 5: LOGS & ERRORS */}
      {activeTab === "logs" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
          <section className="card">
            <div className="section-header">
              <h3 className="section-title">Son Senkronizasyon Logları</h3>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={loading}
                onClick={() => void refreshActiveTabData()}
              >
                Yenile
              </button>
            </div>
            {logs.length === 0 ? (
              <div className="empty-state">
                <strong>Henüz senkronizasyon kaydı yok.</strong>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Tarih</th>
                      <th>Kaynak</th>
                      <th>Durum</th>
                      <th>Okunan / Değişen / Sıfırlanan</th>
                      <th>Süre</th>
                      <th>Mesaj</th>
                    </tr>
                  </thead>
                  <tbody>
                    {logs.map((log) => (
                      <tr key={log.id}>
                        <td>{formatTrDateTime(log.createdAt)}</td>
                        <td>{formatLogSource(log.triggerSource)}</td>
                        <td>
                          <span className={`badge ${log.status === "success" ? "badge-success" : "badge-neutral"}`}>
                            {log.status}
                          </span>
                        </td>
                        <td>
                          {log.fetchedRows} / {log.changedRows} / {log.zeroedRows}
                        </td>
                        <td>{(log.durationMs / 1000).toFixed(1)} sn</td>
                        <td>{log.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {errors.length > 0 && (
            <section className="card">
              <div className="section-header">
                <h3 className="section-title">Son Hata Kayıtları ({errors.length})</h3>
              </div>
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Tarih</th>
                      <th>Aşama</th>
                      <th>Kod</th>
                      <th>Barkod</th>
                      <th>Hata Mesajı</th>
                    </tr>
                  </thead>
                  <tbody>
                    {errors.map((err) => (
                      <tr key={err.id}>
                        <td>{formatTrDateTime(err.createdAt)}</td>
                        <td>{err.stage}</td>
                        <td><code>{err.errorCode}</code></td>
                        <td>{err.barcode ?? "-"}</td>
                        <td>{err.errorMessage}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {/* TAB 6: STOREFRONT / T-SOFT V3 */}
      {isSuperAdmin && activeTab === "storefronts" && sessionToken && (
        <StorefrontTab
          gatewayUrl={gatewayUrl}
          sessionToken={sessionToken}
          connections={connections}
          selectedErpConnectionId={selectedConnId}
          storefronts={storefronts}
          onRefreshStorefronts={loadStorefronts}
          onNotice={setNotice}
          onError={setErrorMsg}
        />
      )}

      {editingModel && sessionToken && (
        <CatalogEditModal
          gatewayUrl={gatewayUrl}
          sessionToken={sessionToken}
          model={editingModel}
          storefront={storefronts.find((s) => s.erpConnectionId === editingModel.connectionId)}
          onClose={() => setEditingModel(null)}
          onUpdated={() => {
            void refreshActiveTabData();
          }}
          onSaved={(msg) => {
            setEditingModel(null);
            setNotice(msg);
            void refreshActiveTabData();
          }}
        />
      )}

      {repairModalOpen && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 90,
            background: "rgba(15, 23, 42, 0.65)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
          onClick={() => {
            if (!repairApplying && !repairRollingBack && !repairLoading) setRepairModalOpen(false);
          }}
        >
          <div
            className="card"
            style={{
              width: "min(1220px, 100%)",
              maxHeight: "90vh",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
              overflow: "hidden",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="section-header" style={{ marginBottom: 0, flexWrap: "wrap", gap: "8px" }}>
              <div style={{ minWidth: 0 }}>
                <h3 className="section-title">
                  {repairGroupKey ? "Tekil Ürün Varyant Onarımı" : "Toplu Varyant Onarımı"} (Silmeden Güncelleme)
                </h3>
                <p className="section-subtitle" style={{ margin: "4px 0 0" }}>
                  {repairScopeLabel} · Yalnızca seçilen kayıtların seçilen alanları güncellenir; ürün/varyant silinmez, geçerli manuel kampanyalar korunur.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={repairApplying || repairRollingBack || repairLoading}
                onClick={() => setRepairModalOpen(false)}
              >
                Kapat
              </button>
            </div>

            {/* Kontrol Türleri (Checkbox) + Salt-Okunur Tarama */}
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "10px 12px",
                borderRadius: "8px",
                border: "1px solid var(--border-subtle, rgba(148, 163, 184, 0.25))",
                background: "var(--surface-muted, rgba(15, 23, 42, 0.03))",
              }}
            >
              <div style={{ display: "flex", flexWrap: "wrap", gap: "10px 16px", alignItems: "center" }}>
                {REPAIR_CHECK_OPTIONS.map((opt) => {
                  const checked = repairCheckTypes.includes(opt.key);
                  return (
                    <label
                      key={opt.key}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        fontSize: "12.5px",
                        cursor: repairLoading || repairApplying || repairRollingBack ? "not-allowed" : "pointer",
                        userSelect: "none",
                      }}
                    >
                      <input
                        type="checkbox"
                        disabled={repairLoading || repairApplying || repairRollingBack}
                        checked={checked}
                        onChange={(e) => {
                          setRepairCheckTypes((prev) =>
                            e.target.checked
                              ? Array.from(new Set([...prev, opt.key]))
                              : prev.filter((k) => k !== opt.key),
                          );
                        }}
                      />
                      <span>{opt.label}</span>
                    </label>
                  );
                })}
              </div>
              <button
                type="button"
                className="btn btn-primary"
                disabled={repairLoading || repairApplying || repairRollingBack || repairCheckTypes.length === 0}
                onClick={() => void handleRunVariantRepairScan(0)}
              >
                {repairLoading ? "Taranıyor..." : "Ürünleri Tara"}
              </button>
            </div>

            {(repairLoading || repairProgress) && (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <div style={{ fontSize: "12.5px", color: "var(--text-muted)", display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "6px" }}>
                  <span>
                    {repairLoading
                      ? "T-Soft kayıtları ve ERP verileri salt-okunur olarak karşılaştırılıyor..."
                      : `Küçük gruplar halinde güncelleniyor ve T-Soft'tan doğrulanıyor (${repairProgress?.processed ?? 0} / ${repairProgress?.total ?? 0})...`}
                  </span>
                  {repairProgress && repairProgress.total > 0 && (
                    <strong>{Math.round((repairProgress.processed / repairProgress.total) * 100)}%</strong>
                  )}
                </div>
                <div style={{ height: "6px", borderRadius: "999px", background: "rgba(148, 163, 184, 0.25)", overflow: "hidden" }}>
                  <div
                    style={{
                      height: "100%",
                      width: repairLoading
                        ? "45%"
                        : repairProgress && repairProgress.total > 0
                          ? `${Math.min(100, Math.round((repairProgress.processed / repairProgress.total) * 100))}%`
                          : "0%",
                      background: "var(--accent, #2563eb)",
                      transition: "width 0.2s ease",
                    }}
                  />
                </div>
              </div>
            )}

            {repairError && (
              <div
                style={{
                  padding: "10px 14px",
                  borderRadius: "8px",
                  border: "1px solid rgba(239, 68, 68, 0.45)",
                  color: "#ef4444",
                  fontSize: "13px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px",
                }}
              >
                <span>{repairError}</span>
                {repairPendingSnapshots.length > 0 && !repairApplying && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleConfirmApplyVariantRepairs(repairPendingSnapshots)}
                  >
                    Kalanlarla Devam Et ({repairPendingSnapshots.length})
                  </button>
                )}
              </div>
            )}

            {!repairLoading && !repairPreview && !repairError && (
              <div style={{ padding: "28px 16px", textAlign: "center", color: "var(--text-muted)", fontSize: "13px" }}>
                Kontrol türlerini seçin ve salt-okunur önizleme için <strong>“Ürünleri Tara”</strong> butonuna tıklayın.
              </div>
            )}

            {!repairLoading && repairPreview && (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px", overflow: "hidden", flex: 1 }}>
                {/* Genel Özet + Hata Türü Adetleri */}
                <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", fontSize: "12px", alignItems: "center" }}>
                  <span className="badge badge-neutral">
                    Taranan: {repairPreview.scannedProducts} / {repairPreview.totalLinkedProducts}
                  </span>
                  <span className="badge badge-warning">Etkilenen Ürün: {repairPreview.affectedProducts}</span>
                  <span className="badge badge-success">Sağlıklı: {repairPreview.untouchedHealthyProducts}</span>
                  {repairPreview.issueCounts &&
                    REPAIR_CHECK_OPTIONS.filter((opt) => (repairPreview.issueCounts?.[opt.key] ?? 0) > 0).map((opt) => (
                      <span key={opt.key} className="badge badge-info">
                        {REPAIR_ISSUE_LABELS[opt.key]}: {repairPreview.issueCounts?.[opt.key] ?? 0}
                      </span>
                    ))}
                  {repairPreview.unreadableProducts > 0 && (
                    <span className="badge badge-danger">Okunamadı: {repairPreview.unreadableProducts}</span>
                  )}
                  {repairPreview.unmatchedProducts > 0 && (
                    <span className="badge badge-warning">Eşleşmedi: {repairPreview.unmatchedProducts}</span>
                  )}
                  {repairPreview.skippedConflictedVariants > 0 && (
                    <span className="badge badge-danger">Çakışma/Uyuşmazlık: {repairPreview.skippedConflictedVariants}</span>
                  )}
                </div>

                {repairResult && (
                  <div
                    style={{
                      padding: "10px 14px",
                      borderRadius: "8px",
                      border:
                        repairResult.failedCount === 0
                          ? "1px solid rgba(16, 185, 129, 0.45)"
                          : "1px solid rgba(239, 68, 68, 0.45)",
                      color: repairResult.failedCount === 0 ? "#10b981" : "#ef4444",
                      fontSize: "13px",
                    }}
                  >
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                      <strong>{repairResult.message}</strong>
                      <span className="badge badge-success">Başarılı: {repairResult.repairedCount}</span>
                      <span className="badge badge-danger">
                        Başarısız: {Math.max(0, repairResult.failedCount - (repairResult.skippedCount ?? 0))}
                      </span>
                      <span className="badge badge-warning">Atlanan: {repairResult.skippedCount ?? 0}</span>
                    </div>
                    {repairResult.results.some((r) => !r.verified) && (
                      <ul style={{ margin: "8px 0 0 18px", padding: 0, fontSize: "12px" }}>
                        {repairResult.results
                          .filter((r) => !r.verified)
                          .slice(0, 15)
                          .map((r, idx) => (
                            <li key={`${r.externalProductId}-${r.variantId}-${r.issueType ?? idx}`}>
                              <code>{r.barcode}</code> (#{r.variantId}): {r.error ?? "Doğrulanamadı"}
                            </li>
                          ))}
                      </ul>
                    )}
                  </div>
                )}

                {repairConfirmOpen && !repairResult && (
                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: "8px",
                      border: "1px solid rgba(245, 158, 11, 0.55)",
                      background: "rgba(245, 158, 11, 0.08)",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "10px",
                      fontSize: "13px",
                    }}
                  >
                    <div>
                      <strong>Açık Kullanıcı Onayı:</strong> Seçili <strong>{repairSelectedKeys.size}</strong> kaydın yalnızca seçilen alanları T-Soft üzerinde yerinde güncellenecek, eski değerler geri alma için kaydedilecektir.
                    </div>
                    <div style={{ display: "flex", gap: "8px" }}>
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={repairApplying}
                        onClick={() => setRepairConfirmOpen(false)}
                      >
                        Vazgeç
                      </button>
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={repairApplying}
                        onClick={() => void handleConfirmApplyVariantRepairs()}
                      >
                        Onayla ve Uygula ({repairSelectedKeys.size})
                      </button>
                    </div>
                  </div>
                )}

                {repairPreview.changes.length === 0 ? (
                  <div style={{ padding: "22px 12px", textAlign: "center", color: "var(--text-muted)" }}>
                    {repairPreview.message}
                  </div>
                ) : (
                  <>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", fontSize: "12.5px" }}>
                      <span className="badge badge-info">
                        Seçili: {repairSelectedKeys.size} / {repairPreview.changes.length}
                      </span>
                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={repairApplying || repairRollingBack || Boolean(repairResult)}
                          onClick={() => setRepairSelectedKeys(new Set(repairPreview.changes.map((c) => getRepairRowKey(c))))}
                        >
                          Tümünü Seç
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={repairApplying || repairRollingBack || Boolean(repairResult) || repairSelectedKeys.size === 0}
                          onClick={() => setRepairSelectedKeys(new Set())}
                        >
                          Seçimi Kaldır
                        </button>
                      </div>
                    </div>

                    <div className="table-wrap" style={{ overflowY: "auto", overflowX: "auto", flex: 1 }}>
                      <table className="table" style={{ minWidth: "820px" }}>
                        <thead>
                          <tr>
                            <th style={{ width: "36px" }}>
                              <input
                                type="checkbox"
                                aria-label="Tümünü seç"
                                disabled={repairApplying || repairRollingBack || Boolean(repairResult)}
                                checked={
                                  repairPreview.changes.length > 0 &&
                                  repairSelectedKeys.size === repairPreview.changes.length
                                }
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setRepairSelectedKeys(new Set(repairPreview.changes.map((c) => getRepairRowKey(c))));
                                  } else {
                                    setRepairSelectedKeys(new Set());
                                  }
                                }}
                              />
                            </th>
                            <th>Ürün Adı / Kodu</th>
                            <th>Renk / Beden</th>
                            <th>Barkod</th>
                            <th>Hata Türü</th>
                            <th>Mevcut Değer</th>
                            <th>Önerilen Yeni Değer</th>
                            <th>Durum</th>
                          </tr>
                        </thead>
                        <tbody>
                          {repairPreview.changes.map((ch) => {
                            const rowKey = getRepairRowKey(ch);
                            const isChecked = repairSelectedKeys.has(rowKey);
                            const applyStatus = repairResult?.results.find(
                              (r) =>
                                r.variantId === ch.variantId &&
                                r.externalProductId === ch.externalProductId &&
                                (!ch.issueType || !r.issueType || r.issueType === ch.issueType),
                            );
                            const issueTags = ch.issueTypes && ch.issueTypes.length > 0
                              ? ch.issueTypes
                              : ch.issueType
                                ? [ch.issueType]
                                : [];
                            const fallbackCurrent = ch.needsCodeFix && !ch.needsColorSizeFix
                              ? (ch.oldWsCode || "(boş)")
                              : `${ch.oldColor || "(boş)"} / ${ch.oldSize || "(boş)"}`;
                            const fallbackProposed = ch.needsCodeFix && !ch.needsColorSizeFix
                              ? ch.newWsCode
                              : `${ch.newColor || "(boş)"} / ${ch.newSize || "(boş)"}`;
                            return (
                              <tr key={rowKey} style={{ opacity: !isChecked && !repairResult ? 0.55 : 1 }}>
                                <td>
                                  <input
                                    type="checkbox"
                                    aria-label={`${ch.barcode} seç`}
                                    disabled={repairApplying || repairRollingBack || Boolean(repairResult)}
                                    checked={isChecked}
                                    onChange={(e) => {
                                      setRepairSelectedKeys((prev) => {
                                        const next = new Set(prev);
                                        if (e.target.checked) next.add(rowKey);
                                        else next.delete(rowKey);
                                        return next;
                                      });
                                    }}
                                  />
                                </td>
                                <td>
                                  <div style={{ fontWeight: 600, fontSize: "12.5px" }}>{ch.productName || ch.productCode}</div>
                                  <div style={{ fontSize: "11.5px", color: "var(--text-muted)" }}>{ch.productCode}</div>
                                </td>
                                <td style={{ fontSize: "12px" }}>
                                  <div>{ch.oldColor || ch.newColor || "-"}</div>
                                  <div style={{ color: "var(--text-muted)" }}>{ch.oldSize || ch.newSize || "-"}</div>
                                </td>
                                <td>
                                  <code style={{ fontSize: "11.5px" }}>{ch.barcode}</code>
                                </td>
                                <td>
                                  <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                                    {issueTags.length > 0 ? (
                                      issueTags.map((t) => (
                                        <span key={t} className="badge badge-info" style={{ fontSize: "11px" }}>
                                          {REPAIR_ISSUE_LABELS[t]}
                                        </span>
                                      ))
                                    ) : (
                                      <span className="badge badge-neutral" style={{ fontSize: "11px" }}>Varyant</span>
                                    )}
                                  </div>
                                </td>
                                <td style={{ fontSize: "12px", color: "#ef4444" }}>
                                  {ch.currentValue || fallbackCurrent}
                                </td>
                                <td style={{ fontSize: "12px", fontWeight: 600, color: "#10b981" }}>
                                  {ch.proposedValue || fallbackProposed}
                                </td>
                                <td>
                                  {applyStatus ? (
                                    applyStatus.verified ? (
                                      <span className="badge badge-success">
                                        {repairResult?.mode === "rollback" ? "Geri Alındı" : "Doğrulandı"}
                                      </span>
                                    ) : applyStatus.status === "skipped" ? (
                                      <span className="badge badge-warning" title={applyStatus.error}>
                                        Atlandı
                                      </span>
                                    ) : (
                                      <span className="badge badge-danger" title={applyStatus.error}>
                                        Başarısız
                                      </span>
                                    )
                                  ) : isChecked ? (
                                    <span className="badge badge-neutral">Onay Bekliyor</span>
                                  ) : (
                                    <span className="badge badge-neutral">Seçilmedi</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", paddingTop: "6px", flexWrap: "wrap" }}>
                  <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                    {!repairGroupKey && repairPreview.totalLinkedProducts > repairPreview.limit && (
                      <>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={repairLoading || repairApplying || repairRollingBack || repairOffset <= 0}
                          onClick={() => void handleRunVariantRepairScan(Math.max(0, repairOffset - repairPreview.limit))}
                        >
                          ← Önceki Sayfa
                        </button>
                        <span style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                          {repairPreview.offset + 1}–{Math.min(repairPreview.offset + repairPreview.scannedProducts, repairPreview.totalLinkedProducts)} / {repairPreview.totalLinkedProducts}
                        </span>
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={repairLoading || repairApplying || repairRollingBack || !repairPreview.hasMore}
                          onClick={() => void handleRunVariantRepairScan(repairOffset + repairPreview.limit)}
                        >
                          Sonraki Sayfa →
                        </button>
                      </>
                    )}
                  </div>

                  <div style={{ display: "flex", gap: "10px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={repairApplying || repairRollingBack}
                      onClick={() => setRepairModalOpen(false)}
                    >
                      {repairResult ? "Kapat" : "Vazgeç"}
                    </button>
                    {repairResult?.mode === "apply" && repairResult.batchId && repairResult.repairedCount > 0 && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        disabled={repairRollingBack || repairApplying}
                        onClick={() => void handleRollbackVariantRepairs(repairResult.batchId ?? "")}
                      >
                        {repairRollingBack
                          ? "Geri Alınıyor..."
                          : `Geri Al (${repairResult.repairedCount} Kayıt)`}
                      </button>
                    )}
                    {!repairResult && repairPreview.changes.length > 0 && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={repairApplying || repairSelectedKeys.size === 0 || repairConfirmOpen}
                        onClick={() => setRepairConfirmOpen(true)}
                      >
                        {repairApplying
                          ? "Güncelleniyor..."
                          : `Seçilenleri Düzelt (${repairSelectedKeys.size})`}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
