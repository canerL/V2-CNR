import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import type {
  OrderChannelConnectionSummary,
  OrderChannelProvider,
} from "@omni-commerce/shared-contracts";
import {
  apiOrdersDeleteChannel,
  apiOrdersListChannels,
  apiOrdersSaveChannel,
  apiOrdersTestChannel,
} from "../utils/api";
import { IconPlus } from "./Icons";

interface ChannelsPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
}

interface ProviderFieldDef {
  readonly key: string;
  readonly label: string;
  readonly secret?: boolean;
  readonly placeholder?: string;
  readonly required?: boolean;
}

interface ProviderMeta {
  readonly value: OrderChannelProvider;
  readonly name: string;
  readonly categoryLabel: string;
  readonly defaultLabel: string;
  readonly defaultPrefix: string;
  readonly defaultColor: string;
  readonly fields: readonly ProviderFieldDef[];
}

const PROVIDER_OPTIONS: readonly ProviderMeta[] = [
  {
    value: "tsoft_rest",
    name: "T-Soft REST v1",
    categoryLabel: "E-Ticaret",
    defaultLabel: "T-Soft Mağaza",
    defaultPrefix: "",
    defaultColor: "#10b981",
    fields: [
      { key: "storeDomain", label: "Mağaza Alan Adı", placeholder: "magaza.example.com", required: true },
      { key: "username", label: "REST v1 Kullanıcı Adı", placeholder: "rest_kullanici", required: true },
      { key: "password", label: "REST v1 Şifre", secret: true, required: true },
      {
        key: "dealerGroupCodes",
        label: "Bayi Üye Grubu Kodu (Opsiyonel)",
        placeholder: "Örn. T1 (birden fazla ise T1,T2)",
      },
    ],
  },
  {
    value: "trendyol",
    name: "Trendyol",
    categoryLabel: "Pazaryeri",
    defaultLabel: "Trendyol Mağaza",
    defaultPrefix: "TY-",
    defaultColor: "#f59e0b",
    fields: [
      { key: "supplierId", label: "Satıcı ID (Supplier ID)", placeholder: "123456", required: true },
      { key: "apiKey", label: "API Key", required: true },
      { key: "apiSecret", label: "API Secret", secret: true, required: true },
    ],
  },
  {
    value: "hepsiburada",
    name: "Hepsiburada",
    categoryLabel: "Pazaryeri",
    defaultLabel: "Hepsiburada Mağaza",
    defaultPrefix: "HB-",
    defaultColor: "#ef4444",
    fields: [
      { key: "merchantId", label: "Merchant ID", required: true },
      { key: "username", label: "Kullanıcı Adı (boş bırakılırsa Merchant ID)" },
      { key: "password", label: "Servis Anahtarı / Şifre", secret: true, required: true },
      { key: "userAgent", label: "User-Agent (Entegratör Adı)", placeholder: "entegrator_dev" },
    ],
  },
  {
    value: "n11",
    name: "N11",
    categoryLabel: "Pazaryeri",
    defaultLabel: "N11 Mağaza",
    defaultPrefix: "N11-",
    defaultColor: "#8b5cf6",
    fields: [
      { key: "appKey", label: "App Key", required: true },
      { key: "appSecret", label: "App Secret", secret: true, required: true },
    ],
  },
  {
    value: "amazon",
    name: "Amazon SP-API",
    categoryLabel: "Pazaryeri",
    defaultLabel: "Amazon TR",
    defaultPrefix: "AMZ-",
    defaultColor: "#0ea5e9",
    fields: [
      { key: "clientId", label: "LWA Client ID", required: true },
      { key: "clientSecret", label: "LWA Client Secret", secret: true, required: true },
      { key: "refreshToken", label: "LWA Refresh Token", secret: true, required: true },
      { key: "marketplaceId", label: "Marketplace ID", placeholder: "A33AVAJ2PDY3EV" },
    ],
  },
  {
    value: "dhl_mng",
    name: "DHL / MNG Kargo",
    categoryLabel: "Kargo API",
    defaultLabel: "DHL / MNG Kargo",
    defaultPrefix: "",
    defaultColor: "#eab308",
    fields: [
      { key: "clientId", label: "X-IBM-Client-Id", required: true },
      { key: "clientSecret", label: "X-IBM-Client-Secret", secret: true, required: true },
      { key: "customerNumber", label: "Müşteri Numarası (Customer Number)", required: true },
      { key: "password", label: "API Şifre", secret: true, required: true },
      { key: "fallbackPhone", label: "Yedek Telefon (Opsiyonel)", placeholder: "0212..." },
      {
        key: "marketplaceDesi",
        label: "Pazaryeri Varsayılan Desi / KG (Opsiyonel)",
        placeholder: "3 (boş bırakılırsa pazaryeri gönderileri 3 desi/kg gider)",
      },
    ],
  },
  {
    value: "hepsijet",
    name: "HepsiJet Kargo",
    categoryLabel: "Kargo API",
    defaultLabel: "HepsiJet Kargo",
    defaultPrefix: "",
    defaultColor: "#6366f1",
    fields: [
      { key: "username", label: "API Kullanıcı Adı", required: true },
      { key: "password", label: "API Şifre", secret: true, required: true },
      { key: "apiBaseUrl", label: "API Adresi (Opsiyonel)", placeholder: "https://integration.hepsijet.com" },
      { key: "companyName", label: "Gönderici Firma Adı (Opsiyonel — yeni gönderi için)" },
      { key: "abbreviationCode", label: "Firma Kısaltma Kodu (Opsiyonel)" },
      { key: "xdockCode", label: "XDock Kodu (Opsiyonel)" },
      { key: "senderAddressId", label: "Gönderici Adres ID (Opsiyonel)" },
      { key: "depotCity", label: "Depo İl (Opsiyonel)" },
      { key: "depotTown", label: "Depo İlçe (Opsiyonel)" },
      { key: "depotDistrict", label: "Depo Mahalle (Opsiyonel)" },
      { key: "depotAddress", label: "Depo Açık Adres (Opsiyonel)" },
    ],
  },
];

function getProviderMeta(provider: OrderChannelProvider): ProviderMeta {
  return PROVIDER_OPTIONS.find((p) => p.value === provider) ?? PROVIDER_OPTIONS[0]!;
}

export function ChannelsPage({ gatewayUrl, sessionToken, isLiveMode }: ChannelsPageProps) {
  const [channels, setChannels] = useState<readonly OrderChannelConnectionSummary[]>([]);
  const [loading, setLoading] = useState(false);

  const [provider, setProvider] = useState<OrderChannelProvider>("tsoft_rest");
  const [label, setLabel] = useState("");
  const [codePrefix, setCodePrefix] = useState("");
  const [badgeColor, setBadgeColor] = useState("#10b981");
  const [credentials, setCredentials] = useState<Record<string, string>>({});

  const [saving, setSaving] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const selectedMeta = useMemo(() => getProviderMeta(provider), [provider]);

  const loadChannels = useCallback(async () => {
    if (!isLiveMode || !sessionToken) return;
    setLoading(true);
    setError(null);
    try {
      const res = await apiOrdersListChannels(gatewayUrl, sessionToken);
      if (!res.ok || !res.data) {
        setError(res.errorMessage ?? "Kanallar yüklenemedi.");
        return;
      }
      setChannels(res.data);
    } finally {
      setLoading(false);
    }
  }, [gatewayUrl, isLiveMode, sessionToken]);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  function selectProvider(next: OrderChannelProvider): void {
    const meta = getProviderMeta(next);
    setProvider(next);
    setCodePrefix(meta.defaultPrefix);
    setBadgeColor(meta.defaultColor);
    setCredentials({});
    setError(null);
    setNotice(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!isLiveMode || !sessionToken) {
      setError("Kanal eklemek için canlı Cloudflare Gateway bağlantısı gereklidir.");
      return;
    }
    setError(null);
    setNotice(null);

    const trimmedLabel = label.trim() || selectedMeta.defaultLabel;
    const cleanedCreds: Record<string, string> = {};
    for (const f of selectedMeta.fields) {
      const val = (credentials[f.key] ?? "").trim();
      if (f.required && !val) {
        setError(`"${f.label}" alanı zorunludur.`);
        return;
      }
      if (val) cleanedCreds[f.key] = val;
    }

    setSaving(true);
    try {
      const res = await apiOrdersSaveChannel(gatewayUrl, sessionToken, {
        provider,
        label: trimmedLabel,
        codePrefix: codePrefix.trim(),
        badgeColor: badgeColor.trim() || selectedMeta.defaultColor,
        isEnabled: true,
        credentials: cleanedCreds,
      });
      if (!res.ok) {
        setError(res.errorMessage ?? "Kanal kaydedilemedi.");
        return;
      }
      setLabel("");
      setCredentials({});
      setNotice(`"${trimmedLabel}" AES-256-GCM ile şifrelenerek kaydedildi. Siparişler ve Depo ekranlarında hemen aktif olacak.`);
      await loadChannels();
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(channel: OrderChannelConnectionSummary): Promise<void> {
    if (!isLiveMode || !sessionToken) return;
    setTestingId(channel.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiOrdersTestChannel(gatewayUrl, sessionToken, channel.id);
      if (!res.ok) {
        setError(`${channel.label}: ${res.errorMessage ?? "Bağlantı testi başarısız."}`);
      } else {
        setNotice(`${channel.label}: ${res.data?.message ?? "Bağlantı doğrulandı."}`);
      }
      await loadChannels();
    } finally {
      setTestingId(null);
    }
  }

  async function handleDelete(channel: OrderChannelConnectionSummary): Promise<void> {
    if (!isLiveMode || !sessionToken) return;
    setDeletingId(channel.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiOrdersDeleteChannel(gatewayUrl, sessionToken, channel.id);
      if (!res.ok) {
        setError(res.errorMessage ?? "Kanal kaldırılamadı.");
        return;
      }
      setNotice(`"${channel.label}" bağlantısı kaldırıldı.`);
      await loadChannels();
    } finally {
      setDeletingId(null);
    }
  }

  if (!isLiveMode) {
    return (
      <section className="card">
        <div className="empty-state">
          <strong>Canlı Gateway Bağlantısı Gerekli</strong>
          <span>
            Mağaza, pazaryeri ve kargo kanallarını yönetmek için Ayarlar sekmesinden Cloudflare Gateway bağlantısını aktif edip giriş yapın.
          </span>
        </div>
      </section>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Altyapı Seç ve Şifreli Bağlantı Ekle</h2>
          <span className="badge badge-success">AES-256-GCM · Cloudflare D1</span>
        </div>

        <div className="provider-grid" role="radiogroup" aria-label="Entegrasyon altyapısı seçimi">
          {PROVIDER_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={`provider-card${provider === opt.value ? " selected" : ""}`}
              onClick={() => selectProvider(opt.value)}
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
                placeholder={`Örn: ${selectedMeta.defaultLabel}`}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            {selectedMeta.fields.map((field) => (
              <div key={field.key}>
                <label className="field-label" htmlFor={`ch-f-${field.key}`}>
                  {field.label}
                  {field.required ? " *" : ""}
                </label>
                <input
                  id={`ch-f-${field.key}`}
                  className="input"
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  value={credentials[field.key] ?? ""}
                  placeholder={field.placeholder ?? ""}
                  onChange={(e) =>
                    setCredentials((prev) => ({
                      ...prev,
                      [field.key]: e.target.value,
                    }))
                  }
                />
              </div>
            ))}

            <div>
              <label className="field-label" htmlFor="ch-prefix">Sipariş Ön Eki (Opsiyonel)</label>
              <input
                id="ch-prefix"
                className="input"
                type="text"
                value={codePrefix}
                placeholder="Örn: TY-, HB- (T-Soft için boş bırakın)"
                onChange={(e) => setCodePrefix(e.target.value)}
              />
            </div>
          </div>

          {error && (
            <div className="orders-banner orders-banner-error" role="alert">
              {error}
            </div>
          )}

          {notice && (
            <div className="orders-banner orders-banner-info" role="status">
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
          Buraya eklediğiniz tüm mağaza, pazaryeri ve kargo bağlantıları <strong>Genel Bakış</strong>,{" "}
          <strong>Siparişler</strong> ve <strong>Depo &gt; Siparişler</strong> ekranlarında ortak olarak kullanılır.
          API anahtarları Cloudflare Worker tarafında AES-256-GCM ile şifrelenir.
        </p>
      </section>

      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Kayıtlı Kanallar ({channels.length})</h2>
          <button type="button" className="btn" disabled={loading} onClick={() => void loadChannels()}>
            {loading ? "Yenileniyor..." : "Yenile"}
          </button>
        </div>

        {loading && channels.length === 0 ? (
          <div className="empty-state">Bağlı kanallar yükleniyor...</div>
        ) : channels.length === 0 ? (
          <div className="empty-state">
            Bu çalışma alanı için henüz kanal eklenmedi. Yukarıdan bir altyapı kartı seçip hemen ekleyin.
          </div>
        ) : (
          <div className="orders-table-wrap">
            <table className="table orders-table">
              <thead>
                <tr>
                  <th>Etiket</th>
                  <th style={{ width: "155px" }}>Altyapı</th>
                  <th style={{ width: "160px" }}>Kaynak</th>
                  <th style={{ width: "155px" }}>Durum</th>
                  <th>Bilgi / Son Test</th>
                  <th style={{ width: "190px", textAlign: "right" }}>İşlemler</th>
                </tr>
              </thead>
              <tbody>
                {channels.map((ch) => {
                  const meta = getProviderMeta(ch.provider);
                  const isAuto = ch.source === "storefront_auto";
                  const statusTone =
                    ch.lastStatus === "error" ? "danger" : ch.isEnabled ? "success" : "warn";

                  return (
                    <tr key={ch.id}>
                      <td>
                        <span
                          className="orders-channel-pill"
                          style={{
                            borderColor: ch.badgeColor || meta.defaultColor,
                            color: ch.badgeColor || meta.defaultColor,
                          }}
                        >
                          {ch.label}
                        </span>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, fontSize: "13px" }}>{meta.name}</div>
                        <div style={{ fontSize: "11px", color: "var(--text-muted)" }}>{meta.categoryLabel}</div>
                      </td>
                      <td>
                        <span className={`badge ${isAuto ? "badge-info" : "badge-neutral"}`}>
                          {isAuto ? "Connect ERP · Otomatik" : "Kanallar · Şifreli"}
                        </span>
                      </td>
                      <td>
                        <span className={`sales-status-pill tone-${statusTone}`}>
                          {ch.lastStatus === "error"
                            ? "Bağlantı Hatası"
                            : ch.isEnabled
                              ? "Aktif & Hazır"
                              : "Pasif"}
                        </span>
                      </td>
                      <td style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
                        <div>{ch.lastMessage || ch.maskedHint || "—"}</div>
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <div style={{ display: "inline-flex", gap: "6px" }}>
                          <button
                            type="button"
                            className="btn"
                            disabled={testingId === ch.id}
                            onClick={() => void handleTest(ch)}
                          >
                            {testingId === ch.id ? "Test..." : "Test Et"}
                          </button>
                          {!isAuto && (
                            <button
                              type="button"
                              className="btn"
                              disabled={deletingId === ch.id}
                              onClick={() => void handleDelete(ch)}
                            >
                              {deletingId === ch.id ? "Siliniyor..." : "Kaldır"}
                            </button>
                          )}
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
