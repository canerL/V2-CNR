import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import {
  getUnifiedOrderKey,
  type AllOrdersCounts,
  type OrderDetailResponse,
  type UnifiedOrderRow,
} from "@omni-commerce/shared-contracts";
import { apiOrdersFetchAll, apiOrdersFetchDetail } from "../utils/api";
import {
  getCachedAllOrders,
  filterOrderChannel,
  getOrderChannelOptions,
  ORDERS_CACHE_FRESH_MS,
  setCachedAllOrders,
} from "../utils/ordersCache";
import type { OrderRowView } from "../types/ui";

interface SalesOrdersPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
  readonly fallbackOrders?: readonly OrderRowView[];
}

type CategoryTab = "all" | "active" | "shipped" | "cancelled";

const EMPTY_COUNTS: AllOrdersCounts = {
  total: 0,
  active: 0,
  shipped: 0,
  cancelled: 0,
};

const DATE_RANGE_OPTIONS: ReadonlyArray<{ readonly days: number; readonly label: string }> = [
  { days: 7, label: "Son 7 Gün" },
  { days: 30, label: "Son 30 Gün" },
  { days: 90, label: "Son 90 Gün" },
  { days: 365, label: "Son 1 Yıl" },
];

function classifyRowBucket(status: string, isCancelled: boolean): "active" | "shipped" | "cancelled" {
  const s = status.toLocaleLowerCase("tr-TR");
  if (isCancelled || s.includes("iptal") || s.includes("iade") || s.includes("cancel") || s.includes("return")) {
    return "cancelled";
  }
  if (s.includes("tamamlanmad") || s.includes("tamamlanmam")) {
    return "active";
  }
  if (
    s.includes("teslim") ||
    s.includes("tamamland") ||
    s.includes("kargoya verildi") ||
    s.includes("kargoda") ||
    s.includes("shipped") ||
    s.includes("delivered")
  ) {
    return "shipped";
  }
  return "active";
}

function getStatusTone(status: string, isCancelled: boolean): "success" | "warn" | "danger" | "info" {
  const s = status.toLocaleLowerCase("tr-TR");
  if (isCancelled || s.includes("iptal") || s.includes("iade")) return "danger";
  if (s.includes("tamamlanmad") || s.includes("ödeme") || s.includes("beklen") || s.includes("onay")) return "warn";
  if (s.includes("teslim") || s.includes("tamamland") || s.includes("kargoya verildi") || s.includes("kargoda")) {
    return "success";
  }
  return "info";
}

function formatPrice(amount?: number, currency?: string): string {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return "—";
  const cur = (currency || "TRY").toUpperCase();
  const formatted = amount.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (cur === "TRY" || cur === "TL") return `${formatted} TL`;
  if (cur === "USD") return `$${formatted}`;
  if (cur === "EUR") return `€${formatted}`;
  return `${formatted} ${cur}`;
}

export function SalesOrdersPage({
  gatewayUrl,
  sessionToken,
  isLiveMode,
  fallbackOrders = [],
}: SalesOrdersPageProps) {
  const initialCache = getCachedAllOrders(30, "");

  const [tab, setTab] = useState<CategoryTab>("all");
  const [days, setDays] = useState<number>(30);
  const [searchInput, setSearchInput] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [channelFilter, setChannelFilter] = useState("all");
  const [carrierFilter, setCarrierFilter] = useState("all");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);

  const [rows, setRows] = useState<readonly UnifiedOrderRow[]>(initialCache?.data.rows ?? []);
  const [counts, setCounts] = useState<AllOrdersCounts>(initialCache?.data.counts ?? EMPTY_COUNTS);
  const [statuses, setStatuses] = useState<readonly string[]>(initialCache?.data.statuses ?? []);
  const [carriers, setCarriers] = useState<readonly string[]>(initialCache?.data.carriers ?? []);
  const [warnings, setWarnings] = useState<readonly string[]>(initialCache?.data.warnings ?? []);
  const [fetchedAt, setFetchedAt] = useState<string | null>(initialCache?.data.fetchedAt ?? null);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [expandedCode, setExpandedCode] = useState<string | null>(null);
  const [detailCache, setDetailCache] = useState<Record<string, OrderDetailResponse>>({});
  const [detailLoading, setDetailLoading] = useState<string | null>(null);

  const loadOrders = useCallback(
    async (targetDays: number = days, query: string = appliedSearch, forceRefresh = false) => {
      if (!isLiveMode || !sessionToken) return;
      const cached = getCachedAllOrders(targetDays, query);
      if (cached && !forceRefresh) {
        setRows(cached.data.rows);
        setCounts(cached.data.counts);
        setStatuses(cached.data.statuses);
        setCarriers(cached.data.carriers);
        setWarnings(cached.data.warnings);
        setFetchedAt(cached.data.fetchedAt);
        if (Date.now() - cached.savedAt < ORDERS_CACHE_FRESH_MS) {
          return;
        }
        setSyncing(true);
      } else {
        setLoading(true);
      }
      setErrorMsg(null);
      try {
        const res = await apiOrdersFetchAll(gatewayUrl, sessionToken, targetDays, query, forceRefresh);
        if (!res.ok || !res.data) {
          setErrorMsg(res.errorMessage ?? "Siparişler alınamadı.");
          return;
        }
        setCachedAllOrders(targetDays, query, res.data);
        setRows(res.data.rows);
        setCounts(res.data.counts);
        setStatuses(res.data.statuses);
        setCarriers(res.data.carriers);
        setWarnings(res.data.warnings);
        setFetchedAt(res.data.fetchedAt);
      } finally {
        setLoading(false);
        setSyncing(false);
      }
    },
    [gatewayUrl, isLiveMode, sessionToken, days, appliedSearch],
  );

  useEffect(() => {
    if (!isLiveMode || !sessionToken) return;
    void loadOrders(days, appliedSearch, false);
  }, [isLiveMode, sessionToken, days, appliedSearch, loadOrders]);

  async function toggleOrderDetail(row: UnifiedOrderRow): Promise<void> {
    const rowIdentity = getUnifiedOrderKey(row);
    if (expandedCode === rowIdentity) {
      setExpandedCode(null);
      return;
    }
    setExpandedCode(rowIdentity);
    if (row.items && row.items.length > 0) {
      setDetailCache((prev) => ({
        ...prev,
        [rowIdentity]: {
          packageKey: rowIdentity,
          orderCode: row.orderCode,
          rawOrderCode: row.rawOrderCode,
          channelId: row.channelId,
          channelLabel: row.channelLabel,
          customerName: row.customerName,
          customerSub: row.customerSub,
          cargo: row.cargo,
          trackingNumber: row.trackingNumber,
          shipmentPackageId: row.shipmentPackageId,
          addressSummary: row.addressSummary || "",
          items: row.items || [],
        },
      }));
      return;
    }
    if (detailCache[rowIdentity] || !isLiveMode || !sessionToken) return;
    setDetailLoading(rowIdentity);
    try {
      const res = await apiOrdersFetchDetail(gatewayUrl, sessionToken, {
        orderCode: row.orderCode,
        packageKey: row.packageKey,
        channelId: row.channelId,
        shipmentPackageId: row.shipmentPackageId,
        trackingNumber: row.trackingNumber,
      });
      if (res.ok && res.data) {
        setDetailCache((prev) => ({ ...prev, [rowIdentity]: res.data! }));
      } else {
        setDetailCache((prev) => ({
          ...prev,
          [rowIdentity]: {
            packageKey: rowIdentity,
            orderCode: row.orderCode,
            rawOrderCode: row.rawOrderCode,
            channelId: row.channelId,
            channelLabel: row.channelLabel,
            customerName: row.customerName,
            customerSub: row.customerSub,
            cargo: row.cargo,
            trackingNumber: row.trackingNumber,
            shipmentPackageId: row.shipmentPackageId,
            addressSummary: row.addressSummary || "",
            items: row.items || [],
          },
        }));
      }
    } finally {
      setDetailLoading(null);
    }
  }

  const channels = useMemo(() => getOrderChannelOptions(rows), [rows]);
  useEffect(() => {
    if (channelFilter !== "all" && !channels.some(ch => ch.id === channelFilter)) {
      setChannelFilter("all");
    }
  }, [channels, channelFilter]);

  const filteredRows = useMemo(() => {
    return filterOrderChannel(rows, channelFilter).filter((row) => {
      if (tab !== "all") {
        const bucket = classifyRowBucket(row.processStatus || "", row.isCancelled);
        if (bucket !== tab) return false;
      }
      if (statusFilter !== "all" && row.processStatus !== statusFilter) return false;
      if (carrierFilter !== "all" && row.cargo !== carrierFilter) return false;
      return true;
    });
  }, [rows, tab, statusFilter, channelFilter, carrierFilter]);

  useEffect(() => {
    setPage(1);
  }, [tab, statusFilter, channelFilter, carrierFilter, appliedSearch, days, pageSize]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pagedRows = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredRows.slice(start, start + pageSize);
  }, [filteredRows, safePage, pageSize]);

  const totalRevenue = useMemo(() => {
    let sum = 0;
    for (const r of rows) {
      if (classifyRowBucket(r.processStatus || "", r.isCancelled) !== "cancelled") {
        sum += r.totalPrice ?? 0;
      }
    }
    return sum;
  }, [rows]);

  if (!isLiveMode) {
    return (
      <section className="card">
        <div className="empty-state">
          <strong>Canlı Gateway Bağlantısı Gerekli</strong>
          <span>
            Siparişleri görüntülemek için Ayarlar sekmesinden Cloudflare Gateway bağlantısını aktif edip giriş yapın.
            {fallbackOrders.length > 0 ? ` (${fallbackOrders.length} yerel önizleme kaydı)` : ""}
          </span>
        </div>
      </section>
    );
  }

  return (
    <div className="sales-orders-root">
      {/* Özet KPI Kartları */}
      <div className="sales-kpi-grid">
        <button
          type="button"
          className={`card sales-kpi-card accent-neutral${tab === "all" ? " active" : ""}`}
          onClick={() => setTab("all")}
        >
          <span className="sales-kpi-label">Toplam Sipariş (Son {days} Gün)</span>
          <strong className="sales-kpi-value">{counts.total.toLocaleString("tr-TR")}</strong>
          <span className="sales-kpi-sub">
            Net Ciro: {totalRevenue > 0 ? formatPrice(totalRevenue, "TRY") : "—"}
          </span>
        </button>

        <button
          type="button"
          className={`card sales-kpi-card accent-info${tab === "active" ? " active" : ""}`}
          onClick={() => setTab("active")}
        >
          <span className="sales-kpi-label">Aktif / Hazırlanan</span>
          <strong className="sales-kpi-value" style={{ color: "var(--accent)" }}>
            {counts.active.toLocaleString("tr-TR")}
          </strong>
          <span className="sales-kpi-sub">Onay, hazırlık & ödeme bekleyen</span>
        </button>

        <button
          type="button"
          className={`card sales-kpi-card accent-success${tab === "shipped" ? " active" : ""}`}
          onClick={() => setTab("shipped")}
        >
          <span className="sales-kpi-label">Kargoda / Teslim</span>
          <strong className="sales-kpi-value" style={{ color: "#16a34a" }}>
            {counts.shipped.toLocaleString("tr-TR")}
          </strong>
          <span className="sales-kpi-sub">Kargoya verilen & tamamlanan</span>
        </button>

        <button
          type="button"
          className={`card sales-kpi-card accent-danger${tab === "cancelled" ? " active" : ""}`}
          onClick={() => setTab("cancelled")}
        >
          <span className="sales-kpi-label">İptal / İade</span>
          <strong className="sales-kpi-value" style={{ color: "#dc2626" }}>
            {counts.cancelled.toLocaleString("tr-TR")}
          </strong>
          <span className="sales-kpi-sub">İptal edilen & iade kayıtları</span>
        </button>
      </div>

      {/* Üst Kontrol & Filtre Kartı */}
      <section className="card sales-toolbar-card">
        <div className="sales-toolbar-row">
          <form
            className="sales-search-form"
            onSubmit={(e) => {
              e.preventDefault();
              setAppliedSearch(searchInput.trim());
            }}
          >
            <input
              type="text"
              className="input"
              placeholder="Sipariş no, müşteri, süreç veya takip no ara..."
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
            <button type="submit" className="btn btn-primary" disabled={loading}>
              Ara
            </button>
            {appliedSearch && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setSearchInput("");
                  setAppliedSearch("");
                }}
              >
                Temizle
              </button>
            )}
          </form>

          <div className="sales-toolbar-meta">
            <label className="sales-filter-item">
              <span>Tarih</span>
              <select
                className="input"
                value={days}
                disabled={loading}
                onChange={(e) => {
                  setDays(Number(e.target.value));
                  setExpandedCode(null);
                }}
              >
                {DATE_RANGE_OPTIONS.map((opt) => (
                  <option key={opt.days} value={opt.days}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            {syncing && <span className="orders-sync-pill">Güncelleniyor...</span>}
            {!syncing && fetchedAt && (
              <span className="sales-updated-text">
                {new Date(fetchedAt).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}
              </span>
            )}
            <button
              type="button"
              className="btn"
              disabled={loading || syncing}
              onClick={() => void loadOrders(days, appliedSearch, true)}
            >
              {loading ? "Yükleniyor..." : "Yenile"}
            </button>
          </div>
        </div>

        <div className="sales-toolbar-row">
          <div className="sales-tabs">
            <button
              type="button"
              className={`sales-tab-btn${tab === "all" ? " active" : ""}`}
              onClick={() => {
                setTab("all");
                setExpandedCode(null);
              }}
            >
              Tümü
              <span className="sales-tab-count">{counts.total}</span>
            </button>
            <button
              type="button"
              className={`sales-tab-btn${tab === "active" ? " active" : ""}`}
              onClick={() => {
                setTab("active");
                setExpandedCode(null);
              }}
            >
              Aktif / Hazırlanan
              <span className="sales-tab-count">{counts.active}</span>
            </button>
            <button
              type="button"
              className={`sales-tab-btn${tab === "shipped" ? " active" : ""}`}
              onClick={() => {
                setTab("shipped");
                setExpandedCode(null);
              }}
            >
              Kargoda / Teslim
              <span className="sales-tab-count">{counts.shipped}</span>
            </button>
            <button
              type="button"
              className={`sales-tab-btn${tab === "cancelled" ? " active" : ""}`}
              onClick={() => {
                setTab("cancelled");
                setExpandedCode(null);
              }}
            >
              İptal / İade
              <span className="sales-tab-count">{counts.cancelled}</span>
            </button>
          </div>

          <div className="sales-filters">
            <label className="sales-filter-item">
              <span>Süreç</span>
              <select
                className="input"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
              >
                <option value="all">Tüm süreçler</option>
                {statuses.map((st) => (
                  <option key={st} value={st}>
                    {st}
                  </option>
                ))}
              </select>
            </label>

            <label className="sales-filter-item">
              <span>Kanal</span>
              <select
                className="input"
                value={channelFilter}
                onChange={(e) => setChannelFilter(e.target.value)}
              >
                <option value="all">Tüm kanallar</option>
                {channels.map((ch) => (
                  <option key={ch.id} value={ch.id}>
                    {ch.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="sales-filter-item">
              <span>Kargo</span>
              <select
                className="input"
                value={carrierFilter}
                onChange={(e) => setCarrierFilter(e.target.value)}
              >
                <option value="all">Tüm kargolar</option>
                {carriers.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      </section>

      {errorMsg && (
        <div className="orders-banner orders-banner-error" role="alert">
          {errorMsg}
        </div>
      )}

      {warnings.length > 0 && (
        <div className="orders-banner orders-banner-warn" role="status">
          {warnings.map((w, idx) => (
            <div key={idx}>{w}</div>
          ))}
        </div>
      )}

      {/* Sipariş Tablosu */}
      <section className="card orders-table-card">
        {loading && filteredRows.length === 0 ? (
          <div className="empty-state">
            <strong>Tüm süreçlerdeki siparişler çekiliyor...</strong>
            <span>Bağlı mağaza ve pazaryerlerinden son {days} günün tüm siparişleri yükleniyor.</span>
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="empty-state">
            <strong>Gösterilecek sipariş bulunamadı</strong>
            <span>Seçili tarih aralığı veya filtrelerde kayıtlı sipariş yok.</span>
          </div>
        ) : (
          <>
            <div className="orders-table-wrap">
              <table className="table orders-table">
                <thead>
                  <tr>
                    <th style={{ width: "160px" }}>Sipariş No</th>
                    <th style={{ width: "150px" }}>Kanal</th>
                    <th style={{ width: "140px" }}>Sipariş Tarihi</th>
                    <th style={{ width: "180px" }}>Süreç</th>
                    <th>Müşteri / Firma</th>
                    <th style={{ width: "120px", textAlign: "right" }}>Tutar</th>
                    <th style={{ width: "70px", textAlign: "center" }}>Ürün</th>
                    <th style={{ width: "185px" }}>Kargo</th>
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const seen = new Map<string, number>();
                    return pagedRows.map((row) => {
                      const baseKey = getUnifiedOrderKey(row);
                      const occ = seen.get(baseKey) ?? 0;
                      seen.set(baseKey, occ + 1);
                      const rowKey = occ === 0 ? baseKey : `${baseKey}#${occ}`;
                      const isExpanded = expandedCode === baseKey;
                      const detail = detailCache[baseKey];
                      const isLoadingDetail = detailLoading === baseKey;
                      const statusTone = getStatusTone(row.processStatus || "", row.isCancelled);

                      return (
                        <Fragment key={rowKey}>
                        <tr
                          className={`sales-order-row${isExpanded ? " expanded" : ""}`}
                          onClick={() => void toggleOrderDetail(row)}
                        >
                          <td>
                            <button
                              type="button"
                              className="orders-expand-btn"
                              onClick={(e) => {
                                e.stopPropagation();
                                void toggleOrderDetail(row);
                              }}
                            >
                              <span className="orders-caret">{isExpanded ? "▼" : "▶"}</span>
                              <span>{row.orderCode}</span>
                            </button>
                          </td>
                          <td>
                            <span
                              className="orders-channel-pill"
                              style={{
                                borderColor: row.channelColor || "var(--accent)",
                                color: row.channelColor || "var(--accent)",
                                backgroundColor: `${row.channelColor || "#4f46e5"}14`,
                              }}
                            >
                              {row.channelLabel}
                            </span>
                          </td>
                          <td className="orders-date-cell tabular-nums">{row.dateStr || "—"}</td>
                          <td>
                            <span className={`sales-status-pill tone-${statusTone}`}>
                              {row.processStatus || "—"}
                            </span>
                          </td>
                          <td>
                            <div className="orders-customer-main">{row.customerName || "—"}</div>
                            {row.customerSub && <div className="orders-customer-sub">{row.customerSub}</div>}
                          </td>
                          <td className="tabular-nums" style={{ textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>
                            {formatPrice(row.totalPrice, row.currency)}
                          </td>
                          <td style={{ textAlign: "center" }}>
                            <span className="sales-qty-pill">{row.itemCount}</span>
                          </td>
                          <td>
                            <div className="orders-cargo-cell">{row.cargo || "—"}</div>
                            {row.trackingNumber && (
                              <div className="sales-tracking-sub">{row.trackingNumber}</div>
                            )}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="sales-detail-tr">
                            <td colSpan={8} className="sales-detail-td">
                              <div className="sales-detail-box">
                                {isLoadingDetail ? (
                                  <div className="sales-detail-empty">Sipariş kalemleri yükleniyor...</div>
                                ) : !detail ? (
                                  <div className="sales-detail-empty">Sipariş detayı bulunamadı.</div>
                                ) : (
                                  <>
                                    {detail.trackingNumber && (
                                      <div className="sales-detail-meta">
                                        <div className="sales-detail-meta-item">
                                          <span className="sales-detail-meta-label">Kargo Takip No</span>
                                          <code className="sales-code-chip">{detail.trackingNumber}</code>
                                        </div>
                                      </div>
                                    )}

                                    {detail.items.length === 0 ? (
                                      <div className="sales-detail-empty">Bu siparişte ürün kalemi görünmüyor.</div>
                                    ) : (
                                      <div className="sales-subtable-wrap">
                                        <table className="table sales-subtable">
                                          <thead>
                                            <tr>
                                              <th>Ürün Adı</th>
                                              <th style={{ width: "160px" }}>Varyant</th>
                                              <th style={{ width: "175px" }}>SKU</th>
                                              <th style={{ width: "160px" }}>Barkod</th>
                                              <th style={{ width: "75px", textAlign: "center" }}>Adet</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {detail.items.map((item, i) => (
                                              <tr key={`${item.sku}-${item.barcode}-${i}`}>
                                                <td style={{ fontWeight: 500 }}>{item.productName || "—"}</td>
                                                <td>{item.variant || "—"}</td>
                                                <td>
                                                  <code className="sales-code-chip">{item.sku || "—"}</code>
                                                </td>
                                                <td>
                                                  <code className="sales-code-chip">{item.barcode || "—"}</code>
                                                </td>
                                                <td style={{ textAlign: "center" }}>
                                                  <span className="sales-qty-pill">{item.qty}</span>
                                                </td>
                                              </tr>
                                            ))}
                                          </tbody>
                                        </table>
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                    });
                  })()}
                </tbody>
              </table>
            </div>

            <div className="orders-pagination">
              <span className="orders-pagination-info tabular-nums">
                {((safePage - 1) * pageSize + 1).toLocaleString("tr-TR")}–
                {Math.min(safePage * pageSize, filteredRows.length).toLocaleString("tr-TR")} /{" "}
                {filteredRows.length.toLocaleString("tr-TR")} sipariş
              </span>
              <div className="orders-pagination-controls">
                <select
                  className="input orders-page-size"
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                >
                  <option value={50}>50 satır</option>
                  <option value={100}>100 satır</option>
                  <option value={250}>250 satır</option>
                </select>
                <button
                  type="button"
                  className="btn"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Önceki
                </button>
                <span className="orders-page-indicator tabular-nums">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  className="btn"
                  disabled={safePage >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  Sonraki
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
