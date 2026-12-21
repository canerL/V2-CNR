import { useState, type FormEvent } from "react";
import type { ChannelCategory, CreateChannelConnectionInput } from "@omni-commerce/shared-contracts";
import type { ChannelConnectionSummary } from "../types/ui";
import { IconPlus } from "./Icons";

interface ChannelsPageProps {
  readonly channels: readonly ChannelConnectionSummary[];
  readonly isLiveMode: boolean;
  readonly loading: boolean;
  readonly onCreateChannel: (input: CreateChannelConnectionInput) => Promise<string | null>;
  readonly onRemoveChannel: (channelId: string) => Promise<string | null>;
  readonly onRefresh: () => Promise<void>;
}

const PROVIDER_OPTIONS: ReadonlyArray<{
  readonly code: string;
  readonly name: string;
  readonly category: ChannelCategory;
  readonly categoryLabel: string;
}> = [
  { code: "tsoft", name: "T-Soft", category: "ecommerce", categoryLabel: "E-Ticaret" },
  { code: "shopify", name: "Shopify", category: "ecommerce", categoryLabel: "E-Ticaret" },
  { code: "woocommerce", name: "WooCommerce", category: "ecommerce", categoryLabel: "E-Ticaret" },
  { code: "marketplace_generic", name: "Pazaryeri", category: "marketplace", categoryLabel: "Pazaryeri" },
  { code: "accounting_generic", name: "Muhasebe / ERP", category: "accounting", categoryLabel: "Muhasebe" },
];

export function ChannelsPage({
  channels,
  isLiveMode,
  loading,
  onCreateChannel,
  onRemoveChannel,
  onRefresh,
}: ChannelsPageProps) {
  const [providerCode, setProviderCode] = useState<string>("tsoft");
  const [label, setLabel] = useState<string>("");
  const [baseUrl, setBaseUrl] = useState<string>("");
  const [apiKey, setApiKey] = useState<string>("");
  const [apiSecret, setApiSecret] = useState<string>("");
  const [storeCode, setStoreCode] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setNotice(null);

    const trimmedLabel = label.trim();
    const trimmedUrl = baseUrl.trim();
    const trimmedKey = apiKey.trim();
    const trimmedSecret = apiSecret.trim();
    const trimmedStoreCode = storeCode.trim();

    if (trimmedLabel.length < 2) {
      setError("Lütfen en az 2 karakterlik bir bağlantı etiketi girin.");
      return;
    }
    if (!trimmedKey) {
      setError("API Anahtarı / Token alanı zorunludur.");
      return;
    }
    if (trimmedUrl && !/^https?:\/\/.+/i.test(trimmedUrl)) {
      setError("Mağaza / API adresi geçerli bir web adresi ile başlamalıdır.");
      return;
    }

    const selected = PROVIDER_OPTIONS.find((item) => item.code === providerCode);
    if (!selected) return;

    setSaving(true);
    try {
      const err = await onCreateChannel({
        providerCode: selected.code,
        category: selected.category,
        label: trimmedLabel,
        ...(trimmedUrl ? { baseUrl: trimmedUrl } : {}),
        apiKey: trimmedKey,
        ...(trimmedSecret ? { apiSecret: trimmedSecret } : {}),
        ...(trimmedStoreCode ? { storeCode: trimmedStoreCode } : {}),
      });

      if (err) {
        setError(err);
        return;
      }

      setLabel("");
      setBaseUrl("");
      setApiKey("");
      setApiSecret("");
      setStoreCode("");
      setNotice("Kanal bağlantısı AES-256-GCM ile şifrelenerek Cloudflare D1'e kaydedildi.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(channelId: string): Promise<void> {
    setError(null);
    setNotice(null);
    const err = await onRemoveChannel(channelId);
    if (err) {
      setError(err);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Altyapı Seç ve Şifreli Bağlantı Ekle</h2>
          <span className={`badge ${isLiveMode ? "badge-success" : "badge-neutral"}`}>
            {isLiveMode ? "AES-256-GCM · Cloudflare D1" : "Yerel Önizleme"}
          </span>
        </div>

        <div className="provider-grid" role="radiogroup" aria-label="Entegrasyon altyapısı seçimi">
          {PROVIDER_OPTIONS.map((opt) => (
            <button
              key={opt.code}
              type="button"
              className={`provider-card${providerCode === opt.code ? " selected" : ""}`}
              onClick={() => setProviderCode(opt.code)}
            >
              <p className="provider-card-name">{opt.name}</p>
              <span className="provider-card-cat">{opt.categoryLabel}</span>
            </button>
          ))}
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div className="settings-grid">
            <div>
              <label className="field-label" htmlFor="ch-label">Bağlantı Etiketi</label>
              <input
                id="ch-label"
                className="input"
                type="text"
                value={label}
                placeholder="Örn: Ana Mağaza - T-Soft"
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ch-url">Mağaza / API Adresi (Opsiyonel)</label>
              <input
                id="ch-url"
                className="input"
                type="url"
                value={baseUrl}
                placeholder="Mağaza web adresi (opsiyonel)"
                onChange={(e) => setBaseUrl(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ch-apikey">API Anahtarı / Token</label>
              <input
                id="ch-apikey"
                className="input"
                type="password"
                autoComplete="off"
                value={apiKey}
                placeholder="API anahtarını yapıştırın"
                onChange={(e) => setApiKey(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ch-secret">API Gizli Anahtarı (Secret - Opsiyonel)</label>
              <input
                id="ch-secret"
                className="input"
                type="password"
                autoComplete="off"
                value={apiSecret}
                placeholder="Varsa gizli anahtar"
                onChange={(e) => setApiSecret(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="ch-storecode">Satıcı / Mağaza Kodu (Opsiyonel)</label>
              <input
                id="ch-storecode"
                className="input"
                type="text"
                value={storeCode}
                placeholder="Örn: Supplier ID"
                onChange={(e) => setStoreCode(e.target.value)}
              />
            </div>
          </div>

          {error && (
            <div className="badge badge-danger" style={{ borderRadius: "8px", padding: "8px 10px" }}>
              {error}
            </div>
          )}

          {notice && (
            <div className="badge badge-success" style={{ borderRadius: "8px", padding: "8px 10px" }}>
              {notice}
            </div>
          )}

          <div>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              <IconPlus width={15} height={15} />
              {saving ? "Şifrelenip Kaydediliyor..." : "Şifreli Kanal Ekle"}
            </button>
          </div>
        </form>
        <p style={{ margin: "10px 0 0", fontSize: "12px", color: "var(--text-muted)" }}>
          API anahtarları masaüstünde saklanmaz; Cloudflare Worker tarafında AES-256-GCM ile şifrelenip D1 veritabanına yazılır ve bir daha düz metin olarak geri dönmez.
        </p>
      </section>

      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Kayıtlı Kanallar ({channels.length})</h2>
          {isLiveMode && (
            <button type="button" className="btn" disabled={loading} onClick={() => void onRefresh()}>
              {loading ? "Yenileniyor..." : "Yenile"}
            </button>
          )}
        </div>
        {channels.length === 0 ? (
          <div className="empty-state">
            Bu çalışma alanı için henüz kanal eklenmedi. Yukarıdan bir altyapı kartı seçip hemen ekleyin.
          </div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Etiket</th>
                <th>Adaptör</th>
                <th>Kategori</th>
                <th>Durum</th>
                <th>Kayıt Bilgisi</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {channels.map((channel) => (
                <tr key={channel.id}>
                  <td style={{ fontWeight: 600 }}>{channel.label}</td>
                  <td>
                    <code>{channel.providerCode}</code>
                  </td>
                  <td>{channel.category}</td>
                  <td>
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
                        ? "Şifreli & Hazır"
                        : channel.status === "error"
                          ? "Hata"
                          : "Worker Bekliyor"}
                    </span>
                  </td>
                  <td style={{ color: "var(--text-secondary)" }}>{channel.lastSyncText}</td>
                  <td style={{ textAlign: "right" }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleDelete(channel.id)}
                    >
                      Kaldır
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
