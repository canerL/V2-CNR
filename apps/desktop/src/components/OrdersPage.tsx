import { useState } from "react";
import type { OrderStatus } from "@omni-commerce/shared-contracts";
import type { OrderRowView } from "../types/ui";
import { formatMinorMoney, getOrderStatusBadgeClass, getOrderStatusLabel } from "../utils/format";

interface OrdersPageProps {
  readonly orders: readonly OrderRowView[];
}

const STATUS_TABS: ReadonlyArray<{ readonly value: "all" | OrderStatus; readonly label: string }> = [
  { value: "all", label: "Tümü" },
  { value: "created", label: "Yeni" },
  { value: "preparing", label: "Hazırlanıyor" },
  { value: "shipped", label: "Kargoda" },
  { value: "delivered", label: "Teslim" },
  { value: "cancelled", label: "İptal" },
];

export function OrdersPage({ orders }: OrdersPageProps) {
  const [statusFilter, setStatusFilter] = useState<"all" | OrderStatus>("all");
  const [search, setSearch] = useState<string>("");

  const query = search.trim().toLowerCase();
  const filtered = orders.filter((order) => {
    const matchesStatus = statusFilter === "all" || order.status === statusFilter;
    const matchesQuery =
      !query ||
      order.orderNumber.toLowerCase().includes(query) ||
      order.customerName.toLowerCase().includes(query) ||
      order.channelLabel.toLowerCase().includes(query);
    return matchesStatus && matchesQuery;
  });

  return (
    <section className="card">
      <div className="section-header" style={{ flexWrap: "wrap" }}>
        <div className="pill-tabs" role="tablist" aria-label="Sipariş durumu filtresi">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={statusFilter === tab.value}
              className={`pill-tab${statusFilter === tab.value ? " active" : ""}`}
              onClick={() => setStatusFilter(tab.value)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <input
          className="input"
          style={{ width: "240px" }}
          type="search"
          value={search}
          placeholder="Sipariş no, müşteri veya kanal ara..."
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          Gösterilecek sipariş bulunamadı. Bağlı kanallardan gelen siparişler standart modelle burada listelenir.
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Sipariş No</th>
              <th>Kanal</th>
              <th>Müşteri</th>
              <th>Kalem</th>
              <th>Toplam</th>
              <th>Durum</th>
              <th>Tarih</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((order) => (
              <tr key={order.id}>
                <td style={{ fontWeight: 600 }}>{order.orderNumber}</td>
                <td>{order.channelLabel}</td>
                <td>{order.customerName}</td>
                <td>{order.itemCount}</td>
                <td>{formatMinorMoney(order.grandTotalMinor, order.currency)}</td>
                <td>
                  <span className={getOrderStatusBadgeClass(order.status)}>
                    {getOrderStatusLabel(order.status)}
                  </span>
                </td>
                <td style={{ color: "var(--text-secondary)" }}>{order.orderedAtText}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
