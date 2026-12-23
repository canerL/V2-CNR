import { useEffect, useState } from "react";
import type {
  AllOrdersCounts,
  ConnectOverviewStats,
  OrderChannelConnectionSummary,
  UnifiedOrderRow,
} from "@omni-commerce/shared-contracts";
import type {
  ChannelConnectionSummary,
  GatewayStatus,
  NavSection,
  OrderRowView,
  ProductRowView,
} from "../types/ui";
import { apiConnectOverview, apiOrdersFetchAll, apiOrdersFetchReport, apiOrdersListChannels } from "../utils/api";
import {
  getCachedAllOrders,
  getCachedOrderChannels,
  setCachedAllOrders,
  setCachedOrderChannels,
  setCachedWarehouseReport,
} from "../utils/ordersCache";
import {
  IconArrowRight,
  IconChannels,
  IconCheck,
  IconCloud,
  IconOrders,
  IconProducts,
} from "./Icons";

interface OverviewPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
  readonly channels: readonly ChannelConnectionSummary[];
  readonly orders: readonly OrderRowView[];
  readonly products: readonly ProductRowView[];
  readonly gatewayStatus: GatewayStatus;
  readonly onNavigate: (section: NavSection) => void;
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

export function OverviewPage({
  gatewayUrl,
  sessionToken,
  isLiveMode,
  products,
  gatewayStatus,
  onNavigate,
}: OverviewPageProps) {
  const cachedCh = getCachedOrderChannels();
  const cachedOrd = getCachedAllOrders(30, "");
  const [liveChannels, setLiveChannels] = useState<readonly OrderChannelConnectionSummary[]>(cachedCh?.data ?? []);
  const [liveOrders, setLiveOrders] = useState<readonly UnifiedOrderRow[]>(cachedOrd?.data.rows ?? []);
  const [orderCounts, setOrderCounts] = useState<AllOrdersCounts | null>(cachedOrd?.data.counts ?? null);
  const [connectStats, setConnectStats] = useState<ConnectOverviewStats | null>(null);
  const [loading, setLoading] = useState(!cachedOrd);

  useEffect(() => {
    if (!isLiveMode || !sessionToken) return;
    let cancelled = false;
    if (!getCachedAllOrders(30, "")) setLoading(true);

    void Promise.all([
      apiOrdersListChannels(gatewayUrl, sessionToken).catch(() => null),
      apiOrdersFetchAll(gatewayUrl, sessionToken, 30).catch(() => null),
      apiConnectOverview(gatewayUrl, sessionToken).catch(() => null),
      // Pre-warm warehouse pending orders in background so Depo > Siparişler opens instantly
      apiOrdersFetchReport(gatewayUrl, sessionToken, "pending", "").catch(() => null),
    ]).then(([chRes, ordRes, connRes, repRes]) => {
      if (cancelled) return;
      if (chRes?.ok && chRes.data) {
        setLiveChannels(chRes.data);
        setCachedOrderChannels(chRes.data);
      }
      if (ordRes?.ok && ordRes.data) {
        setLiveOrders(ordRes.data.rows);
        setOrderCounts(ordRes.data.counts);
        setCachedAllOrders(30, "", ordRes.data);
      }
      if (connRes?.ok && connRes.data) setConnectStats(connRes.data);
      if (repRes?.ok && repRes.data) setCachedWarehouseReport("pending", "", repRes.data);
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, isLiveMode, sessionToken]);

  const activeChannels = liveChannels.filter((c) => c.isEnabled).length;
  const totalChannels = liveChannels.length;
  const isGatewayReady = gatewayStatus.state === "online";
  const hasChannel = totalChannels > 0;

  const totalSkus = connectStats ? connectStats.totalSkus : products.length;
  const skuHint = connectStats
    ? `${connectStats.inStockSkus.toLocaleString("tr-TR")} stokta · ${connectStats.outOfStockSkus.toLocaleString("tr-TR")} tükenen`
    : "Stoklar dengeli";

  const orderTotal = orderCounts ? orderCounts.total : liveOrders.length;
  const orderHint = orderCounts
    ? `${orderCounts.active} aktif · ${orderCounts.shipped} kargo/teslim · ${orderCounts.cancelled} iptal/iade`
    : "Son 30 gün · tüm süreçler";

  return (
    <div>
      {(!isGatewayReady || (!hasChannel && !loading)) && (
        <div className="setup-grid">
          <button type="button" className="setup-step" onClick={() => onNavigate("settings")}>
            <div>
              <p className="setup-step-title">1. Cloudflare Gateway Bağla</p>
              <p className="setup-step-desc">
                {isGatewayReady ? "Bağlantı doğrulandı" : "Worker API adresini girip test et"}
              </p>
            </div>
            <span className={`badge ${isGatewayReady ? "badge-success" : "badge-neutral"}`}>
              {isGatewayReady ? <IconCheck width={14} height={14} /> : <IconArrowRight width={14} height={14} />}
            </span>
          </button>

          <button type="button" className="setup-step" onClick={() => onNavigate("channels")}>
            <div>
              <p className="setup-step-title">2. İlk Kanalı Ekle</p>
              <p className="setup-step-desc">
                {hasChannel ? `${totalChannels} kanal tanımlı` : "T-Soft, Trendyol, Hepsiburada veya N11 bağla"}
              </p>
            </div>
            <span className={`badge ${hasChannel ? "badge-success" : "badge-neutral"}`}>
              {hasChannel ? <IconCheck width={14} height={14} /> : <IconArrowRight width={14} height={14} />}
            </span>
          </button>

          <button type="button" className="setup-step" onClick={() => onNavigate("orders")}>
            <div>
              <p className="setup-step-title">3. Senkronizasyonu İzle</p>
              <p className="setup-step-desc">Sipariş ve stok akışını tek ekrandan takip et</p>
            </div>
            <span className="badge badge-neutral">
              <IconArrowRight width={14} height={14} />
            </span>
          </button>
        </div>
      )}

      <div className="kpi-grid">
        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Bağlı Kanallar</p>
            <span className="kpi-icon">
              <IconChannels />
            </span>
          </div>
          <p className="kpi-value">
            {loading && totalChannels === 0 ? "…" : `${activeChannels} / ${totalChannels}`}
          </p>
          <p className="kpi-hint">E-ticaret, pazaryeri ve kargo</p>
        </div>

        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Siparişler (30 Gün)</p>
            <span className="kpi-icon">
              <IconOrders />
            </span>
          </div>
          <p className="kpi-value">
            {loading && !orderCounts ? "…" : orderTotal.toLocaleString("tr-TR")}
          </p>
          <p className="kpi-hint">{orderHint}</p>
        </div>

        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Toplam SKU</p>
            <span className="kpi-icon">
              <IconProducts />
            </span>
          </div>
          <p className="kpi-value">
            {loading && !connectStats ? "…" : totalSkus.toLocaleString("tr-TR")}
          </p>
          <p className="kpi-hint">{skuHint}</p>
        </div>

        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Cloudflare Gateway</p>
            <span className="kpi-icon">
              <IconCloud />
            </span>
          </div>
          <p className="kpi-value" style={{ fontSize: "19px", paddingTop: "3px" }}>
            {isGatewayReady
              ? "Çevrimiçi"
              : gatewayStatus.state === "checking"
                ? "Kontrol..."
                : "Bağlı Değil"}
          </p>
          <p className="kpi-hint">{gatewayStatus.message}</p>
        </div>
      </div>

      <div className="two-col">
        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Son Siparişler</h2>
            <button type="button" className="btn" onClick={() => onNavigate("orders")}>
              Tümünü Gör
            </button>
          </div>
          {loading && liveOrders.length === 0 ? (
            <div className="empty-state">Canlı siparişler yükleniyor...</div>
          ) : liveOrders.length === 0 ? (
            <div className="empty-state">
              <span>Henüz aktarılmış sipariş yok. Kanal bağladığında siparişler otomatik düşer.</span>
              <button type="button" className="btn btn-primary" onClick={() => onNavigate("channels")}>
                Kanal Bağla
              </button>
            </div>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>Sipariş No</th>
                  <th>Kanal</th>
                  <th style={{ textAlign: "right" }}>Tutar</th>
                  <th>Süreç</th>
                </tr>
              </thead>
              <tbody>
                {liveOrders.slice(0, 6).map((order) => {
                  const tone = getStatusTone(order.processStatus || "", order.isCancelled);
                  return (
                    <tr key={`${order.channelId}-${order.orderCode}`}>
                      <td className="orders-code-highlight" style={{ fontWeight: 700 }}>
                        {order.orderCode}
                      </td>
                      <td>
                        <span
                          className="orders-channel-pill"
                          style={{
                            borderColor: order.channelColor || "#10b981",
                            color: order.channelColor || "#10b981",
                            backgroundColor: `${order.channelColor || "#10b981"}22`,
                          }}
                        >
                          {order.channelLabel}
                        </span>
                      </td>
                      <td style={{ textAlign: "right", fontWeight: 600, whiteSpace: "nowrap" }}>
                        {formatPrice(order.totalPrice, order.currency)}
                      </td>
                      <td>
                        <span className={`sales-status-pill tone-${tone}`}>
                          {order.processStatus || "—"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Bağlı Kanallar</h2>
            <button type="button" className="btn" onClick={() => onNavigate("channels")}>
              Yönet
            </button>
          </div>
          {loading && liveChannels.length === 0 ? (
            <div className="empty-state">Bağlı kanallar kontrol ediliyor...</div>
          ) : liveChannels.length === 0 ? (
            <div className="empty-state">
              <span>Henüz kanal eklenmedi. T-Soft, Trendyol, Hepsiburada veya N11 bağlantısı ekle.</span>
            </div>
          ) : (
            <div className="channel-list">
              {liveChannels.map((ch) => (
                <div key={ch.id} className="channel-row">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: "13px" }}>{ch.label}</div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      {ch.provider} · {ch.source === "storefront_auto" ? "Connect ERP (Otomatik)" : "Kanallar"}
                    </div>
                  </div>
                  <span
                    className={
                      ch.lastStatus === "error"
                        ? "badge badge-danger"
                        : ch.isEnabled
                          ? "badge badge-success"
                          : "badge badge-warning"
                    }
                  >
                    {ch.lastStatus === "error" ? "Hata" : ch.isEnabled ? "Aktif" : "Pasif"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
