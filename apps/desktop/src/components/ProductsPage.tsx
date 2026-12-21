import { useState } from "react";
import type { ProductRowView } from "../types/ui";
import { formatMinorMoney, formatTaxRate } from "../utils/format";

interface ProductsPageProps {
  readonly products: readonly ProductRowView[];
}

export function ProductsPage({ products }: ProductsPageProps) {
  const [search, setSearch] = useState<string>("");

  const query = search.trim().toLowerCase();
  const filtered = query
    ? products.filter(
        (item) =>
          item.sku.toLowerCase().includes(query) || item.title.toLowerCase().includes(query),
      )
    : products;

  return (
    <section className="card">
      <div className="section-header">
        <h2 className="section-title">Ürün & Stok ({filtered.length})</h2>
        <input
          className="input"
          style={{ width: "260px" }}
          type="search"
          value={search}
          placeholder="SKU veya ürün adı ara..."
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          Kayıtlı ürün bulunamadı. Worker senkronizasyonu tamamlandığında ürünler kuruş hassasiyetiyle burada görünür.
        </div>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>SKU</th>
              <th>Ürün Adı</th>
              <th>Fiyat</th>
              <th>KDV</th>
              <th>Stok</th>
              <th>Durum</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((product) => (
              <tr key={product.id}>
                <td>
                  <code>{product.sku}</code>
                </td>
                <td style={{ fontWeight: 500 }}>{product.title}</td>
                <td>{formatMinorMoney(product.priceMinor, product.currency)}</td>
                <td>{formatTaxRate(product.taxRateBps)}</td>
                <td>{product.stockQuantity}</td>
                <td>
                  <span className={product.isActive ? "badge badge-success" : "badge badge-neutral"}>
                    {product.isActive ? "Aktif" : "Pasif"}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
