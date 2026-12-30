import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { GatewayStatus, TenantProfile, UpdateState } from "../types/ui";
import {
  DEFAULT_NOTIFICATION_PREFS,
  loadNotificationPreferences,
  saveNotificationPreferences,
  triggerDesktopNotification,
  type DesktopNotificationPreferences,
  type NotificationCardSize,
  type NotificationFontSize,
  type NotificationPosition,
  type NotificationThemeStyle,
} from "../utils/notificationPrefs";
import {
  DEFAULT_ZPL_QUALITY,
  loadPrinterPreferences,
  savePrinterPreferences,
  type PicklistPaperMode,
  type PrinterPreferences,
  type ZplPrintQualitySettings,
  type ZplRenderScale,
} from "../utils/printerPrefs";
import { clearZplRenderCache } from "../utils/zplRenderer";
import type { WarehouseTsoftStoreSetting } from "@omni-commerce/shared-contracts";
import {
  apiConnectGetMarketplaceToggleSetting,
  apiConnectSetMarketplaceToggleSetting,
  apiOrdersGetN11AutoApprove,
  apiOrdersGetWarehouseTsoftStatus,
  apiOrdersSetN11AutoApprove,
  apiOrdersSetWarehouseTsoftStatus,
  type N11AutoApproveSetting,
} from "../utils/api";

interface SystemPrinterOption {
  readonly name: string;
  readonly displayName: string;
  readonly isDefault: boolean;
}

interface SettingsPageProps {
  readonly isSuperAdmin: boolean;
  readonly gatewayUrl: string;
  readonly gatewayStatus: GatewayStatus;
  readonly sessionToken: string | null;
  readonly isLiveMode: boolean;
  readonly onGatewayUrlChange: (url: string) => void;
  readonly onCheckGateway: () => Promise<void>;
  readonly tenants: readonly TenantProfile[];
  readonly onAddTenant: (displayName: string) => void;
  readonly updateState: UpdateState;
  readonly onCheckUpdates: () => void;
  readonly onInstallUpdate: () => void;
}

export function SettingsPage({
  isSuperAdmin,
  gatewayUrl,
  gatewayStatus,
  sessionToken,
  isLiveMode,
  onGatewayUrlChange,
  onCheckGateway,
  tenants,
  onAddTenant,
  updateState,
  onCheckUpdates,
  onInstallUpdate,
}: SettingsPageProps) {
  const [newTenantName, setNewTenantName] = useState<string>("");
  const [printerPrefs, setPrinterPrefs] = useState<PrinterPreferences>(() => loadPrinterPreferences());
  const [printers, setPrinters] = useState<readonly SystemPrinterOption[]>([]);
  const [printersLoading, setPrintersLoading] = useState<boolean>(false);
  const [printerSavedMsg, setPrinterSavedMsg] = useState<string | null>(null);
  const [notifPrefs, setNotifPrefs] = useState<DesktopNotificationPreferences>(() => loadNotificationPreferences());
  const [notifSavedMsg, setNotifSavedMsg] = useState<string | null>(null);
  const [n11AutoApprove, setN11AutoApprove] = useState<N11AutoApproveSetting | null>(null);
  const [n11AutoLoading, setN11AutoLoading] = useState<boolean>(false);
  const [n11AutoSaving, setN11AutoSaving] = useState<boolean>(false);
  const [n11AutoMsg, setN11AutoMsg] = useState<string | null>(null);
  const [n11AutoErr, setN11AutoErr] = useState<string | null>(null);

  const [mpToggleEnabled, setMpToggleEnabled] = useState<boolean>(true);
  const [mpToggleLoading, setMpToggleLoading] = useState<boolean>(false);
  const [mpToggleSaving, setMpToggleSaving] = useState<boolean>(false);
  const [mpToggleMsg, setMpToggleMsg] = useState<string | null>(null);
  const [mpToggleErr, setMpToggleErr] = useState<string | null>(null);

  const [tsoftStores, setTsoftStores] = useState<readonly WarehouseTsoftStoreSetting[]>([]);
  const [tsoftLoading, setTsoftLoading] = useState<boolean>(false);
  const [tsoftSavingChannel, setTsoftSavingChannel] = useState<string | null>(null);
  const [tsoftMsg, setTsoftMsg] = useState<string | null>(null);
  const [tsoftErr, setTsoftErr] = useState<string | null>(null);

  const loadWarehouseTsoftSettings = useCallback(async (): Promise<void> => {
    if (!isSuperAdmin || !isLiveMode || !sessionToken) return;
    setTsoftLoading(true);
    setTsoftErr(null);
    try {
      const res = await apiOrdersGetWarehouseTsoftStatus(gatewayUrl, sessionToken);
      if (res.ok && res.data) {
        setTsoftStores(res.data.stores);
      } else {
        setTsoftErr(res.errorMessage ?? "T-Soft paketlendi durum ayarları okunamadı.");
      }
    } finally {
      setTsoftLoading(false);
    }
  }, [gatewayUrl, isLiveMode, isSuperAdmin, sessionToken]);

  useEffect(() => {
    if (!isLiveMode || !sessionToken) return;
    let cancelled = false;
    setMpToggleLoading(true);
    setMpToggleErr(null);
    void apiConnectGetMarketplaceToggleSetting(gatewayUrl, sessionToken).then((res) => {
      if (cancelled) return;
      setMpToggleLoading(false);
      if (res.ok && res.data) {
        setMpToggleEnabled(res.data.enabled);
      } else {
        setMpToggleErr(res.errorMessage ?? "Pazaryeri aktif/pasif ayarı okunamadı.");
      }
    });
    if (isSuperAdmin) {
      setN11AutoLoading(true);
      setN11AutoErr(null);
      void apiOrdersGetN11AutoApprove(gatewayUrl, sessionToken).then((res) => {
        if (cancelled) return;
        setN11AutoLoading(false);
        if (res.ok && res.data) {
          setN11AutoApprove(res.data);
        } else {
          setN11AutoErr(res.errorMessage ?? "N11 otomasyon ayarı okunamadı.");
        }
      });
      void loadWarehouseTsoftSettings();
    }
    return () => {
      cancelled = true;
    };
  }, [gatewayUrl, isLiveMode, isSuperAdmin, loadWarehouseTsoftSettings, sessionToken]);

  async function handleToggleN11AutoApprove(nextEnabled: boolean): Promise<void> {
    if (!isLiveMode || !sessionToken || n11AutoSaving) return;
    setN11AutoSaving(true);
    setN11AutoErr(null);
    setN11AutoMsg(null);
    try {
      const res = await apiOrdersSetN11AutoApprove(gatewayUrl, sessionToken, nextEnabled);
      if (res.ok && res.data) {
        setN11AutoApprove(res.data);
        setN11AutoMsg(
          nextEnabled
            ? "N11 hafta içi otomatik onaylama açıldı (Cumartesi–Pazar hariç)."
            : "N11 otomatik onaylama kapatıldı.",
        );
      } else {
        setN11AutoErr(res.errorMessage ?? "Ayar kaydedilemedi.");
      }
    } finally {
      setN11AutoSaving(false);
    }
  }

  async function handleToggleMarketplaceSetting(nextEnabled: boolean): Promise<void> {
    if (!isLiveMode || !sessionToken || mpToggleSaving) return;
    setMpToggleSaving(true);
    setMpToggleErr(null);
    setMpToggleMsg(null);
    try {
      const res = await apiConnectSetMarketplaceToggleSetting(gatewayUrl, sessionToken, nextEnabled);
      if (res.ok && res.data) {
        setMpToggleEnabled(res.data.enabled);
        setMpToggleMsg(
          nextEnabled
            ? "ERP pazaryeri aktif/pasif kontrolü açıldı."
            : "ERP pazaryeri aktif/pasif kontrolü kapatıldı.",
        );
      } else {
        setMpToggleErr(res.errorMessage ?? "Ayar kaydedilemedi.");
      }
    } finally {
      setMpToggleSaving(false);
    }
  }

  async function handleChangeTsoftPackedStatus(channelId: string, nextValue: string): Promise<void> {
    if (!isSuperAdmin || !isLiveMode || !sessionToken || tsoftSavingChannel) return;
    setTsoftSavingChannel(channelId);
    setTsoftErr(null);
    setTsoftMsg(null);
    try {
      const targetStatusId = nextValue.trim() ? nextValue.trim() : null;
      const res = await apiOrdersSetWarehouseTsoftStatus(gatewayUrl, sessionToken, channelId, targetStatusId);
      if (res.ok && res.data) {
        const updated = res.data;
        setTsoftStores((prev) =>
          prev.map((store) =>
            store.channelId === updated.channelId
              ? { ...store, selectedStatusId: updated.selectedStatusId }
              : store,
          ),
        );
        setTsoftMsg(
          targetStatusId
            ? "Depo T-Soft 'Paketlendi' hedef durumu kaydedildi."
            : "T-Soft otomatik durum güncellemesi bu mağaza için kapatıldı.",
        );
      } else {
        setTsoftErr(res.errorMessage ?? "T-Soft durum ayarı kaydedilemedi.");
      }
    } finally {
      setTsoftSavingChannel(null);
    }
  }

  const refreshPrinters = useCallback(async (): Promise<void> => {
    if (!window.desktopBridge?.listPrinters) return;
    setPrintersLoading(true);
    try {
      const res = await window.desktopBridge.listPrinters();
      if (res.ok && Array.isArray(res.printers)) {
        setPrinters(res.printers);
      }
    } finally {
      setPrintersLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshPrinters();
  }, [refreshPrinters]);

  function updatePrinterPrefs(patch: Partial<PrinterPreferences>): void {
    const next: PrinterPreferences = { ...printerPrefs, ...patch };
    setPrinterPrefs(next);
    savePrinterPreferences(next);
    setPrinterSavedMsg("Yazıcı tercihi bu bilgisayar için kaydedildi.");
    window.setTimeout(() => setPrinterSavedMsg(null), 2500);
  }

  function updateZplQuality(patch: Partial<ZplPrintQualitySettings>): void {
    const nextQuality: ZplPrintQualitySettings = { ...printerPrefs.zplQuality, ...patch };
    clearZplRenderCache();
    updatePrinterPrefs({ zplQuality: nextQuality });
  }

  function resetZplQuality(): void {
    clearZplRenderCache();
    updatePrinterPrefs({ zplQuality: DEFAULT_ZPL_QUALITY });
  }

  function updateNotifPrefs(patch: Partial<DesktopNotificationPreferences>): void {
    const next: DesktopNotificationPreferences = { ...notifPrefs, ...patch };
    setNotifPrefs(next);
    saveNotificationPreferences(next);
    setNotifSavedMsg("Bildirim ayarları kaydedildi.");
    window.setTimeout(() => setNotifSavedMsg(null), 2200);
  }

  function updateNotifStyle(
    target: "orderStyle" | "cancelStyle",
    patch: Partial<NotificationThemeStyle>,
  ): void {
    updateNotifPrefs({
      [target]: { ...notifPrefs[target], ...patch },
    } as Partial<DesktopNotificationPreferences>);
  }

  function resetNotifPrefs(): void {
    setNotifPrefs(DEFAULT_NOTIFICATION_PREFS);
    saveNotificationPreferences(DEFAULT_NOTIFICATION_PREFS);
    setNotifSavedMsg("Varsayılan bildirim görünümüne dönüldü.");
    window.setTimeout(() => setNotifSavedMsg(null), 2500);
  }

  function handleTenantSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = newTenantName.trim();
    if (!trimmed) return;
    onAddTenant(trimmed);
    setNewTenantName("");
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Yazıcı Ayarları (Bu Bilgisayar)</h2>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={printersLoading}
            onClick={() => void refreshPrinters()}
          >
            {printersLoading ? "Yükleniyor..." : "Yazıcıları Yenile"}
          </button>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: "12.5px", color: "var(--text-secondary)" }}>
          Boş / Otomatik bırakıldığında barkod için termal yazıcı (Argox/Zebra/TSC), toplama listesi için normal
          yazıcı otomatik seçilir.
        </p>
        <div className="orders-form-grid">
          <label>
            <span>Kargo Barkod Yazıcısı (100x150mm)</span>
            <select
              className="input"
              value={printerPrefs.labelPrinter}
              onChange={(e) => updatePrinterPrefs({ labelPrinter: e.target.value })}
            >
              <option value="">Otomatik (Termal yazıcı — Argox/Zebra/TSC)</option>
              {printers.map((p) => (
                <option key={`lbl-${p.name}`} value={p.name}>
                  {p.displayName}
                  {p.isDefault ? " (Varsayılan)" : ""}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>Sipariş Toplama Listesi Yazıcısı</span>
            <select
              className="input"
              value={printerPrefs.picklistPrinter}
              onChange={(e) => updatePrinterPrefs({ picklistPrinter: e.target.value })}
            >
              <option value="">Otomatik (Normal fiziksel yazıcı)</option>
              {printers.map((p) => (
                <option key={`pl-${p.name}`} value={p.name}>
                  {p.displayName}
                  {p.isDefault ? " (Varsayılan)" : ""}
                </option>
              ))}
            </select>
          </label>

          <label>
            <span>Toplama Listesi Kâğıt / Hizalama</span>
            <select
              className="input"
              value={printerPrefs.picklistPaperMode}
              onChange={(e) => updatePrinterPrefs({ picklistPaperMode: e.target.value as PicklistPaperMode })}
            >
              <option value="a5_a4_tray_center">A5 — A4 tepsi, ortadan beslemeli (Varsayılan)</option>
              <option value="a5_direct">A5 — Doğrudan A5 sürücü ayarı</option>
              <option value="a4_full">A4 — Tam sayfa</option>
            </select>
          </label>
        </div>

        <div
          style={{
            marginTop: "18px",
            paddingTop: "16px",
            borderTop: "1px solid var(--border-subtle, rgba(255,255,255,0.08))",
          }}
        >
          <div className="section-header" style={{ marginBottom: "8px" }}>
            <h3 style={{ margin: 0, fontSize: "14px", fontWeight: 700 }}>
              Termal Barkod Çizim &amp; Kalite Ayarları (ZPL)
            </h3>
            <button type="button" className="btn btn-secondary" onClick={resetZplQuality}>
              Varsayılana Sıfırla
            </button>
          </div>
          <p style={{ margin: "0 0 12px", fontSize: "12px", color: "var(--text-secondary)" }}>
            Değişiklikler anında kaydedilir; Siparişler ekranında barkodu tekrar açıp yazdırarak termal
            yazıcın için en net ayarı test edebilirsin.
          </p>

          <div style={{ display: "flex", flexWrap: "wrap", gap: "18px", marginBottom: "14px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
              <input
                type="checkbox"
                checked={printerPrefs.zplQuality.autoCrop}
                onChange={(e) => updateZplQuality({ autoCrop: e.target.checked })}
              />
              <span>Otomatik boşluk kırpma (etiketi büyüt)</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
              <input
                type="checkbox"
                checked={printerPrefs.zplQuality.monochrome1Bit}
                onChange={(e) => updateZplQuality({ monochrome1Bit: e.target.checked })}
              />
              <span>1-bit termal keskinleştirme (sıfır gri)</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
              <input
                type="checkbox"
                checked={printerPrefs.zplQuality.boldText}
                onChange={(e) => updateZplQuality({ boldText: e.target.checked })}
              />
              <span>Küçük yazıları kalın (Bold) bas</span>
            </label>
          </div>

          <div className="orders-form-grid">
            <label>
              <span>Koyuluk / Siyah Eşiği ({printerPrefs.zplQuality.darknessThreshold})</span>
              <input
                type="range"
                min={120}
                max={235}
                step={5}
                disabled={!printerPrefs.zplQuality.monochrome1Bit}
                value={printerPrefs.zplQuality.darknessThreshold}
                onChange={(e) => updateZplQuality({ darknessThreshold: Number(e.target.value) })}
              />
            </label>

            <label>
              <span>Yazı Boyutu (%{printerPrefs.zplQuality.fontScalePct})</span>
              <input
                type="range"
                min={80}
                max={120}
                step={2}
                value={printerPrefs.zplQuality.fontScalePct}
                onChange={(e) => updateZplQuality({ fontScalePct: Number(e.target.value) })}
              />
            </label>

            <label>
              <span>Yazı Yatay Genişliği (%{printerPrefs.zplQuality.fontWidthPct})</span>
              <input
                type="range"
                min={50}
                max={85}
                step={2}
                value={printerPrefs.zplQuality.fontWidthPct}
                onChange={(e) => updateZplQuality({ fontWidthPct: Number(e.target.value) })}
              />
            </label>

            <label>
              <span>Kenar Boşluğu / Quiet Zone ({printerPrefs.zplQuality.quietZoneDots} dot)</span>
              <input
                type="range"
                min={6}
                max={32}
                step={2}
                disabled={!printerPrefs.zplQuality.autoCrop}
                value={printerPrefs.zplQuality.quietZoneDots}
                onChange={(e) => updateZplQuality({ quietZoneDots: Number(e.target.value) })}
              />
            </label>

            <label>
              <span>Çizim Çözünürlüğü</span>
              <select
                className="input"
                value={printerPrefs.zplQuality.renderScale}
                onChange={(e) => updateZplQuality({ renderScale: Number(e.target.value) as ZplRenderScale })}
              >
                <option value={2}>2x (~406 DPI — Hızlı)</option>
                <option value={3}>3x (~609 DPI — Önerilen)</option>
                <option value={4}>4x (~812 DPI — Maksimum Keskinlik)</option>
              </select>
            </label>
          </div>
        </div>

        {printerSavedMsg && (
          <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#4ade80" }}>
            ✓ {printerSavedMsg}
          </p>
        )}
      </section>

      {isSuperAdmin && (
        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Pazaryeri Sipariş Otomasyonu (N11)</h2>
            <span className="badge">
              {n11AutoApprove
                ? n11AutoApprove.isWeekdayNow
                  ? "Hafta İçi (Aktif Gün)"
                  : "Hafta Sonu (Duraklatıldı)"
                : "Cumartesi & Pazar Hariç"}
            </span>
          </div>
          <p style={{ margin: "0 0 12px", fontSize: "13px", color: "var(--text-secondary)" }}>
            N11&apos;den yeni düşen (<code>Created</code>) siparişleri hafta içi (Pazartesi–Cuma, İstanbul saati)
            otomatik olarak <code>Picking</code> (Onaylandı) durumuna geçirir. Böylece N11 DHL barkodlarında
            <code> 20107 </code> doğrulama hatası alınmaz. Cumartesi ve Pazar günleri siparişlere dokunulmaz.
          </p>
          {!isLiveMode || !sessionToken ? (
            <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
              Bu ayar canlı Cloudflare Gateway oturumu açıkken yönetilir.
            </p>
          ) : (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "10px",
                cursor: n11AutoLoading || n11AutoSaving ? "wait" : "pointer",
                fontSize: "13.5px",
                fontWeight: 600,
              }}
            >
              <input
                type="checkbox"
                disabled={n11AutoLoading || n11AutoSaving}
                checked={n11AutoApprove?.enabled ?? false}
                onChange={(e) => void handleToggleN11AutoApprove(e.target.checked)}
              />
              <span>
                N11 yeni siparişlerini hafta içi otomatik onayla (Cumartesi &amp; Pazar hariç)
              </span>
            </label>
          )}
          {n11AutoMsg && (
            <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#4ade80" }}>
              ✓ {n11AutoMsg}
            </p>
          )}
          {n11AutoErr && (
            <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#f87171" }}>
              {n11AutoErr}
            </p>
          )}
        </section>
      )}

      <section className="card">
        <div className="section-header">
          <h2 className="section-title">ERP Pazaryeri Aktif / Pasif Kontrolü</h2>
          <span className={`badge ${mpToggleEnabled ? "badge-success" : "badge-neutral"}`}>
            {mpToggleEnabled ? "Aktif" : "Pasif"}
          </span>
        </div>
        <p style={{ margin: "0 0 12px", fontSize: "13px", color: "var(--text-secondary)" }}>
          ERP ürün tablosundaki <strong>Pazaryeri</strong> butonundan Model + Renk bazında bağlı pazaryerlerine
          (Trendyol, Hepsiburada, N11) doğrudan satışa açma ve kapatma (stok=0) isteği gönderilmesini kontrol eder.
          Varsayılan olarak aktiftir.
        </p>
        {!isLiveMode || !sessionToken ? (
          <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
            Bu ayar canlı Cloudflare Gateway oturumu açıkken yönetilir.
          </p>
        ) : (
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "10px",
              cursor: mpToggleLoading || mpToggleSaving ? "wait" : "pointer",
              fontSize: "13.5px",
              fontWeight: 600,
            }}
          >
            <input
              type="checkbox"
              disabled={mpToggleLoading || mpToggleSaving}
              checked={mpToggleEnabled}
              onChange={(e) => void handleToggleMarketplaceSetting(e.target.checked)}
            />
            <span>
              ERP üzerinden pazaryerlerine (Trendyol, Hepsiburada, N11) doğrudan aktif/pasif gönderimini aç
            </span>
          </label>
        )}
        {mpToggleMsg && (
          <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#4ade80" }}>
            ✓ {mpToggleMsg}
          </p>
        )}
        {mpToggleErr && (
          <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#f87171" }}>
            {mpToggleErr}
          </p>
        )}
      </section>

      {isSuperAdmin && (
        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Depo T-Soft &ldquo;Paketlendi&rdquo; Durum Ayarı</h2>
            <button
              type="button"
              className="btn btn-secondary"
              disabled={tsoftLoading || !isLiveMode || !sessionToken}
              onClick={() => void loadWarehouseTsoftSettings()}
            >
              {tsoftLoading ? "Yükleniyor..." : "Durumları Yenile"}
            </button>
          </div>
          <p style={{ margin: "0 0 12px", fontSize: "13px", color: "var(--text-secondary)" }}>
            Depo ekranında bir T-Soft siparişi paketlendiğinde T-Soft Admin API v3 üzerinden gönderilecek hedef sipariş
            durumunu mağaza bazında seçin. Boş bırakılırsa T-Soft&rsquo;a herhangi bir durum güncellemesi gönderilmez.
          </p>
          {!isLiveMode || !sessionToken ? (
            <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
              Bu ayar canlı Cloudflare Gateway oturumu açıkken yönetilir.
            </p>
          ) : tsoftLoading && tsoftStores.length === 0 ? (
            <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
              T-Soft mağazaları ve sipariş durumları yükleniyor...
            </p>
          ) : tsoftStores.length === 0 ? (
            <p style={{ margin: 0, fontSize: "12.5px", color: "var(--text-secondary)" }}>
              Bu firma için aktif T-Soft mağaza bağlantısı bulunamadı.
            </p>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              {tsoftStores.map((store) => {
                const activeStatuses = store.statuses.filter((s) => s.isActive);
                const isSavingThis = tsoftSavingChannel === store.channelId;
                const savedMissingFromList =
                  Boolean(store.selectedStatusId) &&
                  !activeStatuses.some((st) => st.id === store.selectedStatusId);
                return (
                  <div
                    key={store.channelId}
                    style={{
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: "1px solid var(--border, #e2e8f0)",
                      display: "flex",
                      flexWrap: "wrap",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, fontSize: "13.5px" }}>{store.label}</div>
                      <div style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
                        <code>{store.storeDomain}</code> · <code>{store.channelId}</code>
                      </div>
                      {store.error && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "#f87171" }}>{store.error}</div>
                      )}
                    </div>
                    <select
                      className="input"
                      style={{ minWidth: "240px" }}
                      disabled={isSavingThis || tsoftLoading || (activeStatuses.length === 0 && !store.selectedStatusId)}
                      value={store.selectedStatusId ?? ""}
                      onChange={(e) => void handleChangeTsoftPackedStatus(store.channelId, e.target.value)}
                    >
                      {savedMissingFromList && store.selectedStatusId && (
                        <option value={store.selectedStatusId}>
                          Kayıtlı durum (ID: {store.selectedStatusId})
                        </option>
                      )}
                      <option value="">Gönderme (Devre Dışı)</option>
                      {activeStatuses.map((st) => (
                        <option key={st.id} value={st.id}>
                          {st.name} (ID: {st.id})
                        </option>
                      ))}
                    </select>
                  </div>
                );
              })}
            </div>
          )}
          {tsoftMsg && (
            <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#4ade80" }}>
              ✓ {tsoftMsg}
            </p>
          )}
          {tsoftErr && (
            <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#f87171" }}>
              {tsoftErr}
            </p>
          )}
        </section>
      )}

      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Masaüstü Bildirim Ayarları</h2>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() =>
                void triggerDesktopNotification(notifPrefs, {
                  kind: "order",
                  title: "Yeni Sipariş Geldi",
                  subtitle: "T-Soft · TS2412111799",
                  detail: "Örnek Müşteri · 2 ürün · DHL",
                })
              }
            >
              Test Sipariş Bildirimi
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() =>
                void triggerDesktopNotification(notifPrefs, {
                  kind: "cancel",
                  title: "Yeni İptal Talebi",
                  subtitle: "Trendyol · TY-11976627237",
                  detail: "Örnek Müşteri · Müşteri iptali",
                })
              }
            >
              Test İptal Bildirimi
            </button>
            <button type="button" className="btn btn-secondary" onClick={resetNotifPrefs}>
              Varsayılana Sıfırla
            </button>
          </div>
        </div>
        <p style={{ margin: "0 0 14px", fontSize: "12.5px", color: "var(--text-secondary)" }}>
          Yeni sipariş veya iptal talebi geldiğinde Windows &ldquo;Rahatsız Etmeyin&rdquo; modu açık olsa bile
          masaüstünde her zaman en üstte görünen bildirim kartı açılır.
        </p>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "18px", marginBottom: "14px" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px", fontWeight: 600 }}>
            <input
              type="checkbox"
              checked={notifPrefs.enabled}
              onChange={(e) => updateNotifPrefs({ enabled: e.target.checked })}
            />
            <span>Masaüstü bildirimleri aktif</span>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
            <input
              type="checkbox"
              checked={notifPrefs.notifyNewOrder}
              disabled={!notifPrefs.enabled}
              onChange={(e) => updateNotifPrefs({ notifyNewOrder: e.target.checked })}
            />
            <span>Yeni sipariş bildirimi</span>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
            <input
              type="checkbox"
              checked={notifPrefs.notifyNewCancel}
              disabled={!notifPrefs.enabled}
              onChange={(e) => updateNotifPrefs({ notifyNewCancel: e.target.checked })}
            />
            <span>Yeni iptal talebi bildirimi</span>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", cursor: "pointer", fontSize: "13px" }}>
            <input
              type="checkbox"
              checked={notifPrefs.soundEnabled}
              disabled={!notifPrefs.enabled}
              onChange={(e) => updateNotifPrefs({ soundEnabled: e.target.checked })}
            />
            <span>Bildirim sesi</span>
          </label>
        </div>

        <div className="orders-form-grid" style={{ marginBottom: "16px" }}>
          <label>
            <span>Kontrol Sıklığı</span>
            <select
              className="input"
              value={notifPrefs.checkIntervalSec}
              onChange={(e) => updateNotifPrefs({ checkIntervalSec: Number(e.target.value) })}
            >
              <option value={30}>30 saniyede bir</option>
              <option value={60}>1 dakikada bir (Önerilen)</option>
              <option value={120}>2 dakikada bir</option>
              <option value={300}>5 dakikada bir</option>
            </select>
          </label>
          <label>
            <span>Ekranda Kalma Süresi</span>
            <select
              className="input"
              value={notifPrefs.durationSec}
              onChange={(e) => updateNotifPrefs({ durationSec: Number(e.target.value) })}
            >
              <option value={5}>5 saniye</option>
              <option value={8}>8 saniye</option>
              <option value={10}>10 saniye (Varsayılan)</option>
              <option value={15}>15 saniye</option>
              <option value={20}>20 saniye</option>
              <option value={30}>30 saniye</option>
            </select>
          </label>
          <label>
            <span>Ekran Konumu</span>
            <select
              className="input"
              value={notifPrefs.position}
              onChange={(e) => updateNotifPrefs({ position: e.target.value as NotificationPosition })}
            >
              <option value="bottom-right">Sağ Alt (Varsayılan)</option>
              <option value="top-right">Sağ Üst</option>
              <option value="bottom-left">Sol Alt</option>
              <option value="top-left">Sol Üst</option>
            </select>
          </label>
          <label>
            <span>Bildirim Kart Boyutu</span>
            <select
              className="input"
              value={notifPrefs.cardSize}
              onChange={(e) => updateNotifPrefs({ cardSize: e.target.value as NotificationCardSize })}
            >
              <option value="compact">Kompakt (360×118)</option>
              <option value="normal">Normal (420×138)</option>
              <option value="large">Büyük (490×162 · Varsayılan)</option>
              <option value="xlarge">Çok Büyük (580×192)</option>
            </select>
          </label>
          <label>
            <span>Yazı Boyutu</span>
            <select
              className="input"
              value={notifPrefs.fontSize}
              onChange={(e) => updateNotifPrefs({ fontSize: e.target.value as NotificationFontSize })}
            >
              <option value="sm">Küçük</option>
              <option value="md">Normal (Varsayılan)</option>
              <option value="lg">Büyük</option>
            </select>
          </label>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(290px, 1fr))", gap: "14px" }}>
          {([
            {
              key: "orderStyle" as const,
              heading: "Yeni Sipariş Görünümü",
              badge: "YENİ SİPARİŞ",
              title: "Yeni Sipariş Geldi",
              sub: "T-Soft · TS2412111799",
              detail: "Örnek Müşteri · 2 ürün · DHL",
            },
            {
              key: "cancelStyle" as const,
              heading: "Yeni İptal Talebi Görünümü",
              badge: "YENİ İPTAL TALEBİ",
              title: "Yeni İptal Talebi",
              sub: "Trendyol · TY-11976627237",
              detail: "Örnek Müşteri · Müşteri iptali",
            },
          ]).map((cfg) => {
            const st = notifPrefs[cfg.key];
            const previewTitlePx = notifPrefs.fontSize === "lg" ? 15.5 : notifPrefs.fontSize === "sm" ? 12.5 : 14;
            const previewSubPx = notifPrefs.fontSize === "lg" ? 13 : notifPrefs.fontSize === "sm" ? 11 : 12;
            return (
              <div
                key={cfg.key}
                style={{
                  border: "1px solid var(--border-subtle)",
                  borderRadius: "12px",
                  padding: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "10px",
                }}
              >
                <div style={{ fontSize: "13px", fontWeight: 700 }}>{cfg.heading}</div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "8px" }}>
                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11.5px", color: "var(--text-secondary)" }}>
                    <span>Arkaplan</span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <input
                        type="color"
                        value={st.bgColor}
                        onChange={(e) => updateNotifStyle(cfg.key, { bgColor: e.target.value })}
                        style={{ width: "32px", height: "28px", border: "none", background: "transparent", cursor: "pointer" }}
                      />
                      <code style={{ fontSize: "11px" }}>{st.bgColor}</code>
                    </div>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11.5px", color: "var(--text-secondary)" }}>
                    <span>Yazı Rengi</span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <input
                        type="color"
                        value={st.textColor}
                        onChange={(e) => updateNotifStyle(cfg.key, { textColor: e.target.value })}
                        style={{ width: "32px", height: "28px", border: "none", background: "transparent", cursor: "pointer" }}
                      />
                      <code style={{ fontSize: "11px" }}>{st.textColor}</code>
                    </div>
                  </label>
                  <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11.5px", color: "var(--text-secondary)" }}>
                    <span>Vurgu / Kenar</span>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <input
                        type="color"
                        value={st.accentColor}
                        onChange={(e) => updateNotifStyle(cfg.key, { accentColor: e.target.value })}
                        style={{ width: "32px", height: "28px", border: "none", background: "transparent", cursor: "pointer" }}
                      />
                      <code style={{ fontSize: "11px" }}>{st.accentColor}</code>
                    </div>
                  </label>
                </div>
                <div
                  style={{
                    position: "relative",
                    background: st.bgColor,
                    color: st.textColor,
                    border: `1.5px solid ${st.accentColor}66`,
                    borderRadius: "12px",
                    padding: "10px 12px 10px 16px",
                    overflow: "hidden",
                  }}
                >
                  <div
                    style={{
                      position: "absolute",
                      left: 0,
                      top: 0,
                      bottom: 0,
                      width: "5px",
                      background: st.accentColor,
                    }}
                  />
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "4px" }}>
                    <span
                      style={{
                        fontSize: "10px",
                        fontWeight: 800,
                        letterSpacing: "0.5px",
                        color: st.accentColor,
                        background: `${st.accentColor}22`,
                        border: `1px solid ${st.accentColor}55`,
                        padding: "1px 7px",
                        borderRadius: "999px",
                      }}
                    >
                      {cfg.badge}
                    </span>
                    <span style={{ fontSize: "11px", opacity: 0.72 }}>15:30</span>
                  </div>
                  <div style={{ fontSize: `${previewTitlePx}px`, fontWeight: 800, lineHeight: 1.25 }}>{cfg.title}</div>
                  <div style={{ fontSize: `${previewSubPx}px`, fontWeight: 600, opacity: 0.92 }}>{cfg.sub}</div>
                  <div style={{ fontSize: `${previewSubPx - 0.5}px`, opacity: 0.76 }}>{cfg.detail}</div>
                </div>
              </div>
            );
          })}
        </div>

        {notifSavedMsg && (
          <p style={{ margin: "10px 0 0", fontSize: "12.5px", fontWeight: 600, color: "#4ade80" }}>
            ✓ {notifSavedMsg}
          </p>
        )}
      </section>

      {isSuperAdmin && (
        <section className="card">
          <div className="section-header">
            <h2 className="section-title">Cloudflare API Gateway</h2>
            <span
              className={
                gatewayStatus.state === "online"
                  ? "badge badge-success"
                  : gatewayStatus.state === "offline"
                    ? "badge badge-danger"
                    : "badge badge-neutral"
              }
            >
              {gatewayStatus.state === "online"
                ? "Bağlı"
                : gatewayStatus.state === "offline"
                  ? "Bağlantı Yok"
                  : "Kontrol Edilmedi"}
            </span>
          </div>
          <div style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
            <input
              className="input"
              type="url"
              value={gatewayUrl}
              placeholder="Cloudflare Worker API Gateway adresi"
              onChange={(e) => onGatewayUrlChange(e.target.value)}
            />
            <button
              type="button"
              className="btn btn-primary"
              style={{ whiteSpace: "nowrap" }}
              onClick={() => void onCheckGateway()}
            >
              Bağlantıyı Test Et
            </button>
          </div>
          <p style={{ margin: 0, fontSize: "12px", color: "var(--text-secondary)" }}>
            {gatewayStatus.message}
          </p>
        </section>
      )}

      <div className={isSuperAdmin ? "settings-grid" : undefined}>
        {isSuperAdmin && (
          <section className="card">
            <div className="section-header">
              <h2 className="section-title">Çoklu Firma (Tenant) Yönetimi</h2>
              <span className="badge badge-neutral">{tenants.length}</span>
            </div>
            <form onSubmit={handleTenantSubmit} style={{ display: "flex", gap: "8px", marginBottom: "14px" }}>
              <input
                className="input"
                type="text"
                value={newTenantName}
                placeholder="Yeni firma profili adı"
                onChange={(e) => setNewTenantName(e.target.value)}
              />
              <button type="submit" className="btn btn-primary" style={{ whiteSpace: "nowrap" }}>
                Ekle
              </button>
            </form>
            <div className="channel-list">
              {tenants.map((tenant) => (
                <div key={tenant.id} className="channel-row">
                  <div>
                    <div style={{ fontWeight: 600, fontSize: "13px" }}>{tenant.displayName}</div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      <code>{tenant.code}</code>
                    </div>
                  </div>
                  <span className="badge badge-success">Aktif</span>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="card">
          <div className="section-header">
            <h2 className="section-title">GitHub Otomatik Güncelleme</h2>
            <span className="badge badge-neutral">{updateState.status}</span>
          </div>
          <p style={{ margin: "0 0 14px", fontSize: "13px", color: "var(--text-secondary)" }}>
            {updateState.detail ?? "GitHub Releases üzerinden yeni sürümler otomatik denetlenir."}
          </p>
          <div style={{ display: "flex", gap: "8px" }}>
            <button type="button" className="btn" onClick={onCheckUpdates}>
              Güncellemeleri Denetle
            </button>
            {updateState.status === "downloaded" && (
              <button type="button" className="btn btn-success" onClick={onInstallUpdate}>
                Kur ve Yeniden Başlat
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
