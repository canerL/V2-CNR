import { useState, type FormEvent } from "react";
import type { ErpConnectionSummary, StorefrontConnectionSummary } from "@omni-commerce/shared-contracts";
import {
  apiConnectDeleteStorefront,
  apiConnectPullStorefrontCategories,
  apiConnectPullStorefrontProducts,
  apiConnectSaveStorefront,
  apiConnectSetStorefrontDealerGroup,
  apiConnectTestStorefront,
} from "../utils/api";

interface StorefrontTabProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string;
  readonly connections: readonly ErpConnectionSummary[];
  readonly selectedErpConnectionId: string;
  readonly storefronts: readonly StorefrontConnectionSummary[];
  readonly onRefreshStorefronts: () => Promise<void>;
  readonly onNotice: (msg: string | null) => void;
  readonly onError: (msg: string | null) => void;
}

export function StorefrontTab({
  gatewayUrl,
  sessionToken,
  connections,
  selectedErpConnectionId,
  storefronts,
  onRefreshStorefronts,
  onNotice,
  onError,
}: StorefrontTabProps) {
  const [label, setLabel] = useState<string>("");
  const [erpConnId, setErpConnId] = useState<string>(selectedErpConnectionId || connections[0]?.id || "");
  const [storeDomain, setStoreDomain] = useState<string>("");
  const [apiVersion, setApiVersion] = useState<string>("2026-01");
  const [clientId, setClientId] = useState<string>("");
  const [clientSecret, setClientSecret] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [pullProgress, setPullProgress] = useState<string | null>(null);

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    onError(null);
    onNotice(null);

    const targetErpId = erpConnId || selectedErpConnectionId || connections[0]?.id || "";
    if (!targetErpId) {
      onError("Önce en az bir ERP / Cari bağlantısı eklemelisiniz.");
      return;
    }
    if (label.trim().length < 2 || !storeDomain.trim() || !clientId.trim() || !clientSecret.trim()) {
      onError("Mağaza adı, alan adı, Client ID ve Client Secret alanlarının tümü zorunludur.");
      return;
    }

    setSaving(true);
    try {
      const res = await apiConnectSaveStorefront(gatewayUrl, sessionToken, {
        erpConnectionId: targetErpId,
        label: label.trim(),
        providerCode: "tsoft_v3",
        storeDomain: storeDomain.trim(),
        apiVersion: apiVersion.trim() || "2026-01",
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      });
      if (!res.ok || !res.data) {
        onError(res.errorMessage ?? "Mağaza bağlantısı kaydedilemedi.");
        return;
      }
      setLabel("");
      setStoreDomain("");
      setClientId("");
      setClientSecret("");
      await onRefreshStorefronts();
      onNotice(`"${res.data.label}" AES-256-GCM ile şifrelenerek kaydedildi. Şimdi 'Test Et' ile doğrulayabilirsiniz.`);
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(sf: StorefrontConnectionSummary): Promise<void> {
    setBusyId(sf.id);
    onError(null);
    onNotice(null);
    try {
      const res = await apiConnectTestStorefront(gatewayUrl, sessionToken, sf.id);
      if (!res.ok || !res.data) {
        onError(res.errorMessage ?? "Mağaza bağlantı testi başarısız.");
        return;
      }
      await onRefreshStorefronts();
      onNotice(res.data.message);
    } finally {
      setBusyId(null);
    }
  }

  async function handlePullCategories(sf: StorefrontConnectionSummary): Promise<void> {
    setBusyId(sf.id);
    onError(null);
    onNotice(null);
    setPullProgress("Kategori ağacı T-Soft Admin API v3 üzerinden çekiliyor...");
    try {
      const res = await apiConnectPullStorefrontCategories(gatewayUrl, sessionToken, sf.id);
      if (!res.ok || !res.data) {
        onError(res.errorMessage ?? "Kategoriler çekilemedi.");
        return;
      }
      await onRefreshStorefronts();
      onNotice(res.data.message);
    } finally {
      setBusyId(null);
      setPullProgress(null);
    }
  }

  async function handlePullProducts(sf: StorefrontConnectionSummary): Promise<void> {
    setBusyId(sf.id);
    onError(null);
    onNotice(null);
    let nextPage = 1;
    let totalFetched = 0;
    let totalMatched = 0;
    let totalPages = 1;
    let safetyGuard = 0;

    try {
      while (safetyGuard < 60) {
        safetyGuard += 1;
        setPullProgress(
          `Ürün & görseller çekiliyor... Sayfa ${nextPage}${totalPages > 1 ? ` / ${totalPages}` : ""} · Okunan: ${totalFetched} · Eşleşen model: ${totalMatched}`,
        );
        const res = await apiConnectPullStorefrontProducts(gatewayUrl, sessionToken, sf.id, nextPage, 8);
        if (!res.ok || !res.data) {
          onError(res.errorMessage ?? "T-Soft ürünleri çekilirken hata oluştu.");
          return;
        }
        totalFetched += res.data.fetchedProducts;
        totalMatched += res.data.matchedModels;
        totalPages = res.data.totalPages;
        if (!res.data.hasMore) break;
        nextPage = res.data.nextPage;
      }
      await onRefreshStorefronts();
      onNotice(
        `T-Soft ürün çekimi tamamlandı: ${totalFetched} mağaza ürünü tarandı, ${totalMatched} ERP modeli görsel/kategori/SEO bilgileriyle eşleştirildi.`,
      );
    } finally {
      setBusyId(null);
      setPullProgress(null);
    }
  }

  async function handleDelete(sf: StorefrontConnectionSummary): Promise<void> {
    setBusyId(sf.id);
    onError(null);
    onNotice(null);
    try {
      const res = await apiConnectDeleteStorefront(gatewayUrl, sessionToken, sf.id);
      if (!res.ok) {
        onError(res.errorMessage ?? "Mağaza bağlantısı silinemedi.");
        return;
      }
      await onRefreshStorefronts();
      onNotice(`"${sf.label}" mağaza bağlantısı kaldırıldı.`);
    } finally {
      setBusyId(null);
    }
  }

  const erpNameMap = new Map(connections.map((c) => [c.id, c.label]));

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      {pullProgress && (
        <div
          className="card"
          style={{
            padding: "12px 16px",
            borderColor: "var(--accent)",
            background: "var(--accent-soft)",
            color: "var(--text-primary)",
            fontSize: "13px",
            fontWeight: 500,
          }}
        >
          {pullProgress}
        </div>
      )}

      <section className="card">
        <div className="section-header">
          <h3 className="section-title">Yeni Mağaza Bağlantısı Ekle (T-Soft Admin API v3)</h3>
          <span className="badge badge-success">AES-256-GCM Şifreli · 24 Saat Otomatik Token</span>
        </div>

        <form onSubmit={(e) => void handleSave(e)} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div className="settings-grid">
            <div>
              <label className="field-label" htmlFor="sf-label">Mağaza / Kanal Adı</label>
              <input
                id="sf-label"
                className="input"
                placeholder="Örn: Ana Web Mağazası"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="sf-erp">Bağlı ERP / Cari Profili</label>
              <select
                id="sf-erp"
                className="input"
                value={erpConnId || selectedErpConnectionId || connections[0]?.id || ""}
                onChange={(e) => setErpConnId(e.target.value)}
              >
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label}
                    {c.accountCode ? ` (${c.accountCode})` : ""}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="sf-domain">Mağaza Alan Adı (Domain)</label>
              <input
                id="sf-domain"
                className="input"
                placeholder="Mağaza alan adını girin"
                value={storeDomain}
                onChange={(e) => setStoreDomain(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="sf-ver">Admin API Sürümü</label>
              <input
                id="sf-ver"
                className="input"
                value={apiVersion}
                onChange={(e) => setApiVersion(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="sf-cid">Client ID</label>
              <input
                id="sf-cid"
                className="input"
                placeholder="T-Soft API Client ID"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="sf-csec">Client Secret</label>
              <input
                id="sf-csec"
                className="input"
                type="password"
                placeholder="T-Soft API Client Secret"
                value={clientSecret}
                onChange={(e) => setClientSecret(e.target.value)}
              />
            </div>
          </div>

          <div>
            <button type="submit" className="btn btn-primary" disabled={saving || connections.length === 0}>
              {saving ? "Şifrelenip Kaydediliyor..." : "Mağaza Bağlantısını Kaydet"}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="section-header">
          <h3 className="section-title">Bağlı Mağazalar (T-Soft v3)</h3>
          <span className="badge badge-neutral">{storefronts.length} mağaza</span>
        </div>

        {storefronts.length === 0 ? (
          <div className="empty-state">
            <strong>Henüz bağlı mağaza yok.</strong>
            <span>
              Yukarıdan T-Soft Admin API v3 bilgilerinizi ekleyin; ardından kategorileri ve ürün görsellerini tek tıkla
              çekip ERP modellerinizle eşleştirebilirsiniz.
            </span>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Mağaza / Bağlı ERP</th>
                  <th>Alan Adı & Sürüm</th>
                  <th>Client ID</th>
                  <th>Müşteri Grupları</th>
                  <th>Son Durum</th>
                  <th>İşlemler</th>
                </tr>
              </thead>
              <tbody>
                {storefronts.map((sf) => {
                  const isBusy = busyId === sf.id;
                  return (
                    <tr key={sf.id}>
                      <td>
                        <strong>{sf.label}</strong>
                        <div style={{ fontSize: "12px", opacity: 0.75 }}>
                          ERP: {erpNameMap.get(sf.erpConnectionId) ?? sf.erpConnectionId}
                        </div>
                      </td>
                      <td>
                        <code>{sf.storeDomain}</code>
                        <div style={{ fontSize: "11px", opacity: 0.7 }}>v3 / {sf.apiVersion}</div>
                      </td>
                      <td>
                        <code>{sf.clientIdMasked}</code>
                      </td>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: "6px", minWidth: "170px" }}>
                          <span className="badge badge-neutral">{sf.customerGroups.length} grup</span>
                          {sf.customerGroups.length > 0 && (
                            <select
                              className="input"
                              style={{ padding: "5px 8px", fontSize: "12px" }}
                              aria-label="Varsayılan Bayi Grubu"
                              disabled={isBusy}
                              value={sf.defaultDealerGroupId ?? ""}
                              onChange={async (e) => {
                                const val = e.target.value;
                                setBusyId(sf.id);
                                onError(null);
                                try {
                                  const res = await apiConnectSetStorefrontDealerGroup(
                                    gatewayUrl,
                                    sessionToken,
                                    sf.id,
                                    val,
                                  );
                                  if (!res.ok) {
                                    onError(res.errorMessage ?? "Bayi grubu kaydedilemedi.");
                                    return;
                                  }
                                  await onRefreshStorefronts();
                                  const picked = sf.customerGroups.find((g) => g.id === val);
                                  onNotice(
                                    picked
                                      ? `Varsayılan bayi grubu "${picked.name} (ID: ${picked.id})" olarak kaydedildi.`
                                      : "Varsayılan bayi grubu seçimi temizlendi.",
                                  );
                                } finally {
                                  setBusyId(null);
                                }
                              }}
                            >
                              <option value="">Varsayılan Bayi Grubu Seç...</option>
                              {sf.customerGroups.map((g) => (
                                <option key={g.id} value={g.id}>
                                  {g.name} (ID: {g.id})
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                      </td>
                      <td style={{ maxWidth: "240px" }}>
                        <span className={`badge ${sf.lastSyncStatus === "ok" ? "badge-success" : "badge-neutral"}`}>
                          {sf.lastSyncStatus === "ok" ? "Bağlı" : "Hazır"}
                        </span>
                        {sf.lastSyncMessage && (
                          <div style={{ fontSize: "11px", opacity: 0.75, marginTop: "4px" }}>{sf.lastSyncMessage}</div>
                        )}
                      </td>
                      <td>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handleTest(sf)}
                          >
                            Test Et
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handlePullCategories(sf)}
                          >
                            Kategorileri Çek
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={isBusy}
                            onClick={() => void handlePullProducts(sf)}
                          >
                            {isBusy ? "Çekiliyor..." : "Ürün & Görselleri Çek"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={isBusy}
                            onClick={() => void handleDelete(sf)}
                          >
                            Sil
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
