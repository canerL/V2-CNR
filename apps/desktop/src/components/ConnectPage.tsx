import { Fragment, useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  ConnectOverviewStats,
  ErpConnectionSummary,
  ErpGroupedModelRow,
  ErpProviderCode,
  ErpSkuStateRow,
  ErpSyncErrorRow,
  ErpSyncLogRow,
  StorefrontConnectionSummary,
} from "@omni-commerce/shared-contracts";
import {
  apiConnectDeleteConnection,
  apiConnectListConnections,
  apiConnectListErrors,
  apiConnectListLogs,
  apiConnectListModels,
  apiConnectListProducts,
  apiConnectListStorefronts,
  apiConnectLookupBarcode,
  apiConnectOverview,
  apiConnectRunSync,
  apiConnectSaveConnection,
  apiConnectSetAutoSync,
  apiConnectTestConnection,
} from "../utils/api";
import { formatMinorMoney } from "../utils/format";
import { CatalogEditModal } from "./CatalogEditModal";
import { StorefrontTab } from "./StorefrontTab";

interface ConnectPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
}

type ConnectTab = "overview" | "connections" | "storefronts" | "products" | "barcode" | "logs";

export function ConnectPage({ gatewayUrl, sessionToken, isLiveMode }: ConnectPageProps) {
  const [activeTab, setActiveTab] = useState<ConnectTab>("overview");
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
  const [logs, setLogs] = useState<readonly ErpSyncLogRow[]>([]);
  const [errors, setErrors] = useState<readonly ErpSyncErrorRow[]>([]);

  const [productQuery, setProductQuery] = useState<string>("");
  const [onlyInStock, setOnlyInStock] = useState<boolean>(true);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "passive">("all");
  const [hasImageFilter, setHasImageFilter] = useState<"all" | "yes" | "no">("all");
  const [dealerFilter, setDealerFilter] = useState<"all" | "active" | "passive">("all");
  const [editingModel, setEditingModel] = useState<ErpGroupedModelRow | null>(null);
  const [barcodeInput, setBarcodeInput] = useState<string>("");
  const [barcodeMatches, setBarcodeMatches] = useState<readonly ErpSkuStateRow[] | null>(null);

  const [loading, setLoading] = useState<boolean>(false);
  const [syncing, setSyncing] = useState<boolean>(false);
  const [togglingCron, setTogglingCron] = useState<boolean>(false);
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
    const res = await apiConnectListStorefronts(gatewayUrl, sessionToken);
    if (res.ok && res.data) {
      setStorefronts(res.data);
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
    async (connIdOverride?: string): Promise<void> => {
      if (!isLiveMode || !sessionToken) return;
      const targetConnId = connIdOverride ?? selectedConnId;
      setLoading(true);
      setErrorMsg(null);
      try {
        const ovRes = await apiConnectOverview(gatewayUrl, sessionToken, targetConnId || undefined);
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
              productQuery,
              onlyInStock,
              {
                status: statusFilter,
                hasImage: hasImageFilter,
                dealer: dealerFilter,
              },
            );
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
              productQuery,
              onlyInStock,
            );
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
          if (lRes.ok && lRes.data) setLogs(lRes.data);
          if (eRes.ok && eRes.data) setErrors(eRes.data);
        }
      } finally {
        setLoading(false);
      }
    },
    [
      activeTab,
      dealerFilter,
      gatewayUrl,
      hasImageFilter,
      isLiveMode,
      onlyInStock,
      productQuery,
      productViewMode,
      selectedConnId,
      sessionToken,
      statusFilter,
    ],
  );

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
    isLiveMode,
    sessionToken,
    refreshActiveTabData,
  ]);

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

  function toggleModelRow(groupKey: string): void {
    setExpandedModels((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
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

    const locations = locationsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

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
              <button
                type="button"
                className="btn btn-primary"
                disabled={syncing}
                onClick={() => void handleRunSync(selectedConnId)}
              >
                {syncing ? "ERP'den Çekiliyor..." : "Şimdi ERP'den Çek"}
              </button>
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
                </div>
              ) : (
                <span className="badge badge-neutral">Bağlantı Yok</span>
              )}
            </div>

            {!activeConnection ? (
              <div className="empty-state">
                <strong>Henüz ERP / Cari Bağlantısı Eklenmedi</strong>
                <span>
                  "ERP / Cari Bağlantıları" sekmesinden ilk Korgün SOAP bağlantınızı ekleyin. Yarın başka bir cari
                  veya firma eklendiğinde aynı ekrandan yeni profil açabilirsiniz.
                </span>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ marginTop: "10px" }}
                  onClick={() => setActiveTab("connections")}
                >
                  İlk ERP Bağlantısını Ekle
                </button>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "10px", fontSize: "13px" }}>
                <div>
                  <strong>Bağlantı:</strong> {activeConnection.label}{" "}
                  {activeConnection.accountCode ? `(${activeConnection.accountCode})` : ""} —{" "}
                  <code>{activeConnection.endpointMasked}</code>
                </div>
                <div>
                  <strong>Lokasyonlar:</strong> {activeConnection.locations.join(", ")} ·{" "}
                  <strong>Sıfır Stok Koruma Eşiği:</strong> {activeConnection.zeroStockMinCatalogCount} satır ·{" "}
                  <strong>0 TL Koruma:</strong> {activeConnection.protectZeroPrice ? "Aktif" : "Kapalı"}
                </div>
                <div>
                  <strong>Son Senkronizasyon:</strong>{" "}
                  {overview?.lastSync
                    ? `${overview.lastSync.createdAt.replace("T", " ").slice(0, 19)} — ${overview.lastSync.message}`
                    : "Henüz çekim yapılmadı."}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {/* TAB 2: CONNECTIONS & PRICE RULES */}
      {activeTab === "connections" && (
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
          <div className="section-header">
            <h3 className="section-title">
              {productViewMode === "grouped"
                ? `Model Bazlı Ürün & Beden Listesi (${modelsTotal} model · ${productsTotal} barkod)`
                : `Düz Barkod Listesi (${productsTotal})`}
            </h3>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <div style={{ display: "inline-flex", gap: "4px" }}>
                <button
                  type="button"
                  className={`btn ${productViewMode === "grouped" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setProductViewMode("grouped")}
                >
                  Model Bazlı
                </button>
                <button
                  type="button"
                  className={`btn ${productViewMode === "flat" ? "btn-primary" : "btn-secondary"}`}
                  onClick={() => setProductViewMode("flat")}
                >
                  Düz Barkod
                </button>
              </div>
              <input
                className="input"
                style={{ width: "220px" }}
                type="text"
                placeholder="Model kodu, barkod, ad veya renk..."
                value={productQuery}
                onChange={(e) => setProductQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void refreshActiveTabData();
                }}
              />
              {productViewMode === "grouped" && (
                <>
                  <select
                    className="input"
                    style={{ width: "auto", minWidth: "118px", padding: "7px 10px", fontSize: "13px" }}
                    aria-label="Durum filtresi"
                    value={statusFilter}
                    onChange={(e) => setStatusFilter(e.target.value as "all" | "active" | "passive")}
                  >
                    <option value="all">Durum: Tümü</option>
                    <option value="active">Durum: Aktif</option>
                    <option value="passive">Durum: Pasif</option>
                  </select>
                  <select
                    className="input"
                    style={{ width: "auto", minWidth: "118px", padding: "7px 10px", fontSize: "13px" }}
                    aria-label="Görsel filtresi"
                    value={hasImageFilter}
                    onChange={(e) => setHasImageFilter(e.target.value as "all" | "yes" | "no")}
                  >
                    <option value="all">Görsel: Tümü</option>
                    <option value="yes">Görsel: Var</option>
                    <option value="no">Görsel: Yok</option>
                  </select>
                  <select
                    className="input"
                    style={{ width: "auto", minWidth: "124px", padding: "7px 10px", fontSize: "13px" }}
                    aria-label="Bayi filtresi"
                    value={dealerFilter}
                    onChange={(e) => setDealerFilter(e.target.value as "all" | "active" | "passive")}
                  >
                    <option value="all">Bayi: Tümü</option>
                    <option value="active">Bayi: Aktif</option>
                    <option value="passive">Bayi: Pasif</option>
                  </select>
                </>
              )}
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "13px" }}>
                <input
                  type="checkbox"
                  checked={onlyInStock}
                  onChange={(e) => setOnlyInStock(e.target.checked)}
                />
                Sadece Stoklular
              </label>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={loading}
                onClick={() => void refreshActiveTabData()}
              >
                {loading ? "Yükleniyor..." : "Ara / Yenile"}
              </button>
            </div>
          </div>

          {productViewMode === "grouped" ? (
            models.length === 0 ? (
              <div className="empty-state">
                <strong>Gösterilecek model kaydı bulunamadı</strong>
                <span>Bağlantıyı seçip "Şimdi ERP'den Çek" butonuna bastığınızda modeller burada listelenir.</span>
              </div>
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: "32px" }} />
                      <th>Model Kodu / Adı</th>
                      <th>Görsel</th>
                      <th>Renk</th>
                      <th>Bedenler</th>
                      <th>Stok</th>
                      <th>Site (Liste / Satış)</th>
                      <th>Pazaryeri (Liste / Satış)</th>
                      <th>Bayi Fiyatı</th>
                      <th>Durum</th>
                      <th>Bayi</th>
                      <th>İşlem</th>
                    </tr>
                  </thead>
                  <tbody>
                    {models.map((model) => {
                      const isOpen = Boolean(expandedModels[model.groupKey]);
                      const displayTitle = model.customTitle || model.productName || "-";
                      return (
                        <Fragment key={model.groupKey}>
                          <tr
                            style={{ cursor: "pointer" }}
                            onClick={() => toggleModelRow(model.groupKey)}
                          >
                            <td style={{ textAlign: "center", fontWeight: 700, opacity: 0.7 }}>
                              {isOpen ? "▾" : "▸"}
                            </td>
                            <td>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                {model.coverImageUrl && (
                                  <img
                                    src={model.coverImageUrl}
                                    alt={displayTitle}
                                    style={{
                                      width: "34px",
                                      height: "34px",
                                      objectFit: "cover",
                                      borderRadius: "6px",
                                      border: "1px solid var(--border)",
                                      flexShrink: 0,
                                    }}
                                  />
                                )}
                                <div>
                                  <strong>{model.productCode || "-"}</strong>
                                  <div style={{ fontSize: "12px", opacity: 0.8 }}>{displayTitle}</div>
                                  {model.primaryCategoryName && (
                                    <div style={{ fontSize: "11px", color: "var(--accent)" }}>
                                      {model.primaryCategoryName}
                                      {model.categoryCount > 1 ? ` (+${model.categoryCount - 1})` : ""}
                                    </div>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td>
                              <span className={`badge ${model.hasImages ? "badge-success" : "badge-neutral"}`}>
                                {model.hasImages ? `Var (${model.imageCount})` : "Yok"}
                              </span>
                            </td>
                            <td>{model.colorName || model.colorCode || "-"}</td>
                            <td>
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", alignItems: "center" }}>
                                <span className="badge badge-neutral">
                                  {model.inStockVariantCount}/{model.variantCount} beden
                                </span>
                                {model.variants.slice(0, 5).map((v) => (
                                  <span
                                    key={v.barcode}
                                    className={`badge ${v.stockQuantity > 0 ? "badge-success" : "badge-neutral"}`}
                                    style={{ fontSize: "11px", padding: "2px 6px" }}
                                  >
                                    {v.sizeName || v.sizeCode || "STD"}: {v.stockQuantity}
                                  </span>
                                ))}
                                {model.variants.length > 5 && (
                                  <span style={{ fontSize: "11px", opacity: 0.7 }}>
                                    +{model.variants.length - 5}
                                  </span>
                                )}
                              </div>
                            </td>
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
                              <span className={`badge ${model.isPublished ? "badge-success" : "badge-neutral"}`}>
                                {model.isPublished ? "Aktif" : "Pasif"}
                              </span>
                            </td>
                            <td>
                              <span className={`badge ${model.dealerActive ? "badge-success" : "badge-neutral"}`}>
                                {model.dealerActive ? "Bayi Aktif" : "Bayi Pasif"}
                              </span>
                            </td>
                            <td>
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
                                      <th>Site (Liste / Satış)</th>
                                      <th>Pazaryeri (Liste / Satış)</th>
                                      <th>Bayi</th>
                                      <th>Son Çekim</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {model.variants.map((v) => (
                                      <tr key={v.barcode}>
                                        <td><strong>{v.sizeName || v.sizeCode || "-"}</strong></td>
                                        <td><code>{v.barcode}</code></td>
                                        <td>
                                          <span className={`badge ${v.stockQuantity > 0 ? "badge-success" : "badge-neutral"}`}>
                                            {v.stockQuantity}
                                          </span>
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
                                    ))}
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
          ) : products.length === 0 ? (
            <div className="empty-state">
              <strong>Gösterilecek ürün kaydı bulunamadı</strong>
              <span>Bağlantıyı seçip "Şimdi ERP'den Çek" butonuna bastığınızda ürünler burada listelenir.</span>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Barkod</th>
                    <th>Ürün Kodu / Adı</th>
                    <th>Renk / Beden</th>
                    <th>Stok</th>
                    <th>Site (Liste / Satış)</th>
                    <th>Pazaryeri (Liste / Satış)</th>
                    <th>Bayi</th>
                  </tr>
                </thead>
                <tbody>
                  {products.map((item) => (
                    <tr key={item.barcode}>
                      <td>
                        <code>{item.barcode}</code>
                      </td>
                      <td>
                        <strong>{item.productCode || "-"}</strong>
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
                        <strong>{m.productCode}</strong> — {m.productName}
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
                        <td>{log.createdAt.replace("T", " ").slice(0, 19)}</td>
                        <td>{log.triggerSource}</td>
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
                        <td>{err.createdAt.replace("T", " ").slice(0, 19)}</td>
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
      {activeTab === "storefronts" && sessionToken && (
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
          onSaved={(msg) => {
            setEditingModel(null);
            setNotice(msg);
            void refreshActiveTabData();
          }}
        />
      )}
    </div>
  );
}
