import type {
  ChannelConnectionSummary,
  GatewayStatus,
  NavSection,
  OrderRowView,
  ProductRowView,
} from "../types/ui";
import { formatMinorMoney, getOrderStatusBadgeClass, getOrderStatusLabel } from "../utils/format";
import {
  IconArrowRight,
  IconChannels,
  IconCheck,
  IconCloud,
  IconOrders,
  IconProducts,
} from "./Icons";

interface OverviewPageProps {
  readonly channels: readonly ChannelConnectionSummary[];
  readonly orders: readonly OrderRowView[];
  readonly products: readonly ProductRowView[];
  readonly gatewayStatus: GatewayStatus;
  readonly onNavigate: (section: NavSection) => void;
}

export function OverviewPage({
  channels,
  orders,
  products,
  gatewayStatus,
  onNavigate,
}: OverviewPageProps) {
  const connectedChannels = channels.filter((c) => c.status === "connected").length;
  const lowStockCount = products.filter((p) => p.stockQuantity <= 5).length;
  const isGatewayReady = gatewayStatus.state === "online";
  const hasChannel = channels.length > 0;

  return (
    <div>
      {(!isGatewayReady || !hasChannel) && (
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
                {hasChannel ? `${channels.length} kanal tanımlı` : "T-Soft, Shopify veya pazaryeri seç"}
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
            {connectedChannels} / {channels.length}
          </p>
          <p className="kpi-hint">E-ticaret, pazaryeri ve muhasebe</p>
        </div>

        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Siparişler</p>
            <span className="kpi-icon">
              <IconOrders />
            </span>
          </div>
          <p className="kpi-value">{orders.length}</p>
          <p className="kpi-hint">Standart modelde senkron</p>
        </div>

        <div className="card">
          <div className="kpi-top">
            <p className="kpi-label">Toplam SKU</p>
            <span className="kpi-icon">
              <IconProducts />
            </span>
          </div>
          <p className="kpi-value">{products.length}</p>
          <p className="kpi-hint">
            {lowStockCount > 0 ? `${lowStockCount} kritik stok` : "Stoklar dengeli"}
          </p>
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
          {orders.length === 0 ? (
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
                  <th>Tutar</th>
                  <th>Durum</th>
                </tr>
              </thead>
              <tbody>
                {orders.slice(0, 5).map((order) => (
                  <tr key={order.id}>
                    <td style={{ fontWeight: 600 }}>{order.orderNumber}</td>
                    <td>{order.channelLabel}</td>
                    <td>{formatMinorMoney(order.grandTotalMinor, order.currency)}</td>
                    <td>
                      <span className={getOrderStatusBadgeClass(order.status)}>
                        {getOrderStatusLabel(order.status)}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Bağlı Worker Kanalları</h2>
            <button type="button" className="btn" onClick={() => onNavigate("channels")}>
              Yönet
            </button>
          </div>
          {channels.length === 0 ? (
            <div className="empty-state">
              <span>Henüz kanal eklenmedi. T-Soft, Shopify veya muhasebe worker bağlantısı ekle.</span>
            </div>
          ) : (
            <div className="channel-list">
              {channels.map((channel) => (
                <div key={channel.id} className="channel-row">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: "13px" }}>{channel.label}</div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      {channel.providerCode} · {channel.lastSyncText}
                    </div>
                  </div>
                  <span
                    className={
                      channel.status === "connected"
                        ? "badge badge-success"
                        : channel.status === "error"
                          ? "badge badge-danger"
                          : "badge badge-warning"
                    }
                  >
                    {channel.status === "connected"
                      ? "Aktif"
                      : channel.status === "error"
                        ? "Hata"
                        : "Hazır"}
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
