import { useCallback, useEffect, useState, type FormEvent } from "react";
import type {
  DepartmentCode,
  PlatformTenantSummary,
  TenantPlanCode,
} from "@omni-commerce/shared-contracts";
import {
  apiPlatformCreateTenant,
  apiPlatformListTenants,
  apiPlatformUpdateTenant,
} from "../utils/api";

interface PlatformTenantsPageProps {
  readonly gatewayUrl: string;
  readonly sessionToken: string | null;
  readonly currentTenantId: string;
}

const ALL_MODULES: ReadonlyArray<{ readonly code: DepartmentCode; readonly label: string }> = [
  { code: "overview", label: "Genel Bakış" },
  { code: "connect", label: "Connect ERP" },
  { code: "channels", label: "Kanallar" },
  { code: "orders", label: "Siparişler" },
  { code: "products", label: "Ürün & Stok" },
  { code: "warehouse", label: "Depo" },
  { code: "accounting", label: "Muhasebe" },
  { code: "hr", label: "İnsan Kaynakları" },
  { code: "users", label: "Kullanıcılar" },
  { code: "settings", label: "Ayarlar" },
];

const PLAN_LABELS: Record<TenantPlanCode, string> = {
  trial: "Deneme",
  standard: "Standart",
  pro: "Pro",
  enterprise: "Kurumsal",
};

function formatDateShort(raw?: string): string {
  if (!raw) return "Süresiz";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim());
  if (match) return `${match[3]}.${match[2]}.${match[1]}`;
  return raw;
}

export function PlatformTenantsPage({
  gatewayUrl,
  sessionToken,
  currentTenantId,
}: PlatformTenantsPageProps) {
  const [tenants, setTenants] = useState<readonly PlatformTenantSummary[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Create form state
  const [displayName, setDisplayName] = useState<string>("");
  const [code, setCode] = useState<string>("");
  const [taxNumber, setTaxNumber] = useState<string>("");
  const [planCode, setPlanCode] = useState<TenantPlanCode>("standard");
  const [maxUsers, setMaxUsers] = useState<string>("10");
  const [licenseExpiresAt, setLicenseExpiresAt] = useState<string>("");
  const [notes, setNotes] = useState<string>("");
  const [enabledModules, setEnabledModules] = useState<DepartmentCode[]>([
    "overview",
    "connect",
    "channels",
    "orders",
    "products",
    "warehouse",
    "accounting",
    "hr",
    "users",
    "settings",
  ]);
  const [adminUsername, setAdminUsername] = useState<string>("");
  const [adminFullName, setAdminFullName] = useState<string>("");
  const [adminPassword, setAdminPassword] = useState<string>("");
  const [adminEmail, setAdminEmail] = useState<string>("");
  const [adminPhone, setAdminPhone] = useState<string>("");

  // Inline edit state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDisplayName, setEditDisplayName] = useState<string>("");
  const [editPlanCode, setEditPlanCode] = useState<TenantPlanCode>("standard");
  const [editMaxUsers, setEditMaxUsers] = useState<string>("10");
  const [editLicenseExpiresAt, setEditLicenseExpiresAt] = useState<string>("");
  const [editNotes, setEditNotes] = useState<string>("");
  const [editModules, setEditModules] = useState<DepartmentCode[]>([]);

  const loadTenants = useCallback(async () => {
    if (!sessionToken || !gatewayUrl.trim()) return;
    setLoading(true);
    try {
      const res = await apiPlatformListTenants(gatewayUrl, sessionToken);
      if (res.ok && res.data) {
        setTenants(res.data);
      } else {
        setErrorMsg(res.errorMessage ?? "Firma listesi yüklenemedi.");
      }
    } finally {
      setLoading(false);
    }
  }, [gatewayUrl, sessionToken]);

  useEffect(() => {
    void loadTenants();
  }, [loadTenants]);

  function toggleModule(list: DepartmentCode[], setList: (next: DepartmentCode[]) => void, mod: DepartmentCode) {
    if (list.includes(mod)) {
      if (list.length <= 1) return;
      setList(list.filter((m) => m !== mod));
    } else {
      setList([...list, mod]);
    }
  }

  async function handleCreateTenant(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!sessionToken) return;
    setErrorMsg(null);
    setNotice(null);

    const parsedMaxUsers = Math.max(1, Math.min(1000, Number(maxUsers) || 10));
    setSaving(true);
    try {
      const res = await apiPlatformCreateTenant(gatewayUrl, sessionToken, {
        code: code.trim().toLowerCase(),
        displayName: displayName.trim(),
        taxNumber: taxNumber.trim(),
        planCode,
        licenseExpiresAt: licenseExpiresAt.trim(),
        maxUsers: parsedMaxUsers,
        enabledModules,
        notes: notes.trim(),
        adminUsername: adminUsername.trim(),
        adminPassword,
        adminFullName: adminFullName.trim(),
        adminEmail: adminEmail.trim(),
        adminPhoneE164: adminPhone.trim(),
      });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Firma oluşturulamadı.");
        return;
      }
      const created = res.data;
      setTenants((prev) => [...prev, created]);
      setNotice(
        `"${created.displayName}" (${created.code}) oluşturuldu. İlk yönetici "${adminUsername.trim().toLowerCase()}" ile giriş yapabilir.`,
      );
      setDisplayName("");
      setCode("");
      setTaxNumber("");
      setLicenseExpiresAt("");
      setNotes("");
      setAdminUsername("");
      setAdminFullName("");
      setAdminPassword("");
      setAdminEmail("");
      setAdminPhone("");
    } finally {
      setSaving(false);
    }
  }

  function startEdit(t: PlatformTenantSummary): void {
    setEditingId(t.id);
    setEditDisplayName(t.displayName);
    setEditPlanCode(t.planCode);
    setEditMaxUsers(String(t.maxUsers));
    setEditLicenseExpiresAt(t.licenseExpiresAt ? t.licenseExpiresAt.slice(0, 10) : "");
    setEditNotes(t.notes ?? "");
    setEditModules([...t.enabledModules]);
    setErrorMsg(null);
    setNotice(null);
  }

  async function handleSaveEdit(tenantId: string): Promise<void> {
    if (!sessionToken) return;
    setSaving(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPlatformUpdateTenant(gatewayUrl, sessionToken, tenantId, {
        displayName: editDisplayName.trim(),
        planCode: editPlanCode,
        maxUsers: Math.max(1, Math.min(1000, Number(editMaxUsers) || 10)),
        licenseExpiresAt: editLicenseExpiresAt.trim(),
        enabledModules: editModules,
        notes: editNotes.trim(),
      });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Firma güncellenemedi.");
        return;
      }
      const updated = res.data;
      setTenants((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      setEditingId(null);
      setNotice(`"${updated.displayName}" lisans ve modül ayarları güncellendi.`);
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleStatus(t: PlatformTenantSummary): Promise<void> {
    if (!sessionToken) return;
    const nextStatus = t.status === "active" ? "suspended" : "active";
    setSaving(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPlatformUpdateTenant(gatewayUrl, sessionToken, t.id, { status: nextStatus });
      if (!res.ok || !res.data) {
        setErrorMsg(res.errorMessage ?? "Firma durumu değiştirilemedi.");
        return;
      }
      const updated = res.data;
      setTenants((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setNotice(
        nextStatus === "suspended"
          ? `"${updated.displayName}" askıya alındı. Bu firmanın kullanıcıları artık giriş yapamaz.`
          : `"${updated.displayName}" tekrar aktif edildi.`,
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      {notice && (
        <div
          className="card"
          style={{
            padding: "12px 16px",
            borderColor: "rgba(22, 163, 74, 0.45)",
            color: "#15803d",
            background: "rgba(22, 163, 74, 0.06)",
          }}
        >
          {notice}
        </div>
      )}
      {errorMsg && (
        <div
          className="card"
          style={{
            padding: "12px 16px",
            borderColor: "rgba(220, 38, 38, 0.45)",
            color: "#b91c1c",
            background: "rgba(220, 38, 38, 0.06)",
          }}
        >
          {errorMsg}
        </div>
      )}

      <section className="card">
        <div className="section-head" style={{ marginBottom: "14px" }}>
          <div>
            <h3>Yeni Firma & Lisans Oluştur</h3>
            <p style={{ margin: "2px 0 0", fontSize: "12px", color: "var(--text-muted)" }}>
              Her firma kendi veritabanı izolasyonu, kullanıcı limiti ve açık modülleriyle çalışır.
            </p>
          </div>
          <span className="badge badge-success">Platform Yöneticisi</span>
        </div>

        <form onSubmit={(e) => void handleCreateTenant(e)} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
            <div>
              <label className="field-label">Firma Adı *</label>
              <input
                className="input"
                type="text"
                required
                value={displayName}
                placeholder="Örn: Kuzey Ayakkabı A.Ş."
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Firma Kodu (Giriş Kodu) *</label>
              <input
                className="input"
                type="text"
                required
                value={code}
                placeholder="Örn: kuzey-ayakkabi"
                onChange={(e) => setCode(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""))}
              />
            </div>
            <div>
              <label className="field-label">Vergi No (Opsiyonel)</label>
              <input
                className="input"
                type="text"
                value={taxNumber}
                placeholder="10 haneli VKN"
                onChange={(e) => setTaxNumber(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Paket</label>
              <select
                className="input"
                value={planCode}
                onChange={(e) => setPlanCode(e.target.value as TenantPlanCode)}
              >
                <option value="trial">Deneme</option>
                <option value="standard">Standart</option>
                <option value="pro">Pro</option>
                <option value="enterprise">Kurumsal</option>
              </select>
            </div>
            <div>
              <label className="field-label">Maksimum Kullanıcı</label>
              <input
                className="input"
                type="number"
                min={1}
                max={1000}
                value={maxUsers}
                onChange={(e) => setMaxUsers(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label">Lisans Bitiş Tarihi (Boş = Süresiz)</label>
              <input
                className="input"
                type="date"
                value={licenseExpiresAt}
                onChange={(e) => setLicenseExpiresAt(e.target.value)}
              />
            </div>
          </div>

          <div>
            <span className="field-label">Firmanın Kullanabileceği Modüller</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
              {ALL_MODULES.map((m) => {
                const active = enabledModules.includes(m.code);
                return (
                  <button
                    key={m.code}
                    type="button"
                    className={`pill-tab${active ? " active" : ""}`}
                    onClick={() => toggleModule(enabledModules, setEnabledModules, m.code)}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div style={{ borderTop: "1px solid var(--border-color)", paddingTop: "12px" }}>
            <span className="field-label" style={{ marginBottom: "8px", display: "block" }}>
              İlk Firma Yöneticisi (Tam Yetkili)
            </span>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "12px" }}>
              <div>
                <label className="field-label">Kullanıcı Adı *</label>
                <input
                  className="input"
                  type="text"
                  required
                  value={adminUsername}
                  placeholder="Örn: admin"
                  onChange={(e) => setAdminUsername(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Ad Soyad *</label>
                <input
                  className="input"
                  type="text"
                  required
                  value={adminFullName}
                  placeholder="Firma Yetkilisi"
                  onChange={(e) => setAdminFullName(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Başlangıç Şifresi *</label>
                <input
                  className="input"
                  type="password"
                  required
                  value={adminPassword}
                  placeholder="En az 4 karakter"
                  onChange={(e) => setAdminPassword(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">E-posta (2FA)</label>
                <input
                  className="input"
                  type="email"
                  value={adminEmail}
                  placeholder="yetkili@firma.com"
                  onChange={(e) => setAdminEmail(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Telefon (SMS 2FA)</label>
                <input
                  className="input"
                  type="tel"
                  value={adminPhone}
                  placeholder="+905xxxxxxxxx"
                  onChange={(e) => setAdminPhone(e.target.value)}
                />
              </div>
            </div>
          </div>

          <div>
            <label className="field-label">Platform Notu (Opsiyonel)</label>
            <input
              className="input"
              type="text"
              value={notes}
              placeholder="Sözleşme / iletişim notu"
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <div>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? "Oluşturuluyor..." : "+ Yeni Firma ve Yönetici Oluştur"}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="section-head" style={{ marginBottom: "12px" }}>
          <h3>Kayıtlı Firmalar ({tenants.length})</h3>
          <button type="button" className="btn" disabled={loading} onClick={() => void loadTenants()}>
            {loading ? "Yükleniyor..." : "Yenile"}
          </button>
        </div>

        <div style={{ overflowX: "auto" }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Firma / Kod</th>
                <th>Paket</th>
                <th>Kullanıcı</th>
                <th>Lisans Bitiş</th>
                <th>Açık Modüller</th>
                <th>Durum</th>
                <th>İşlem</th>
              </tr>
            </thead>
            <tbody>
              {tenants.map((t) => {
                const isEditing = editingId === t.id;
                const isOwnTenant = t.id === currentTenantId;
                return (
                  <tr key={t.id}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{t.displayName}</div>
                      <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                        Kod: <code>{t.code}</code>
                        {isOwnTenant ? " · Ana Firma" : ""}
                      </div>
                      {t.notes && (
                        <div style={{ fontSize: "11.5px", color: "var(--text-muted)", marginTop: "2px" }}>
                          {t.notes}
                        </div>
                      )}
                    </td>
                    <td>
                      <span className="badge badge-neutral">{PLAN_LABELS[t.planCode]}</span>
                    </td>
                    <td>
                      {t.userCount} / {t.maxUsers}
                    </td>
                    <td>{formatDateShort(t.licenseExpiresAt)}</td>
                    <td style={{ maxWidth: "240px", fontSize: "12px", color: "var(--text-secondary)" }}>
                      {t.enabledModules.length === ALL_MODULES.length
                        ? "Tüm Modüller"
                        : t.enabledModules
                            .map((m) => ALL_MODULES.find((x) => x.code === m)?.label ?? m)
                            .join(", ")}
                    </td>
                    <td>
                      <span className={`badge ${t.status === "active" ? "badge-success" : "badge-danger"}`}>
                        {t.status === "active" ? "Aktif" : "Askıda"}
                      </span>
                    </td>
                    <td>
                      <div style={{ display: "inline-flex", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: "4px 10px", fontSize: "12px" }}
                          onClick={() => (isEditing ? setEditingId(null) : startEdit(t))}
                        >
                          {isEditing ? "Kapat" : "Düzenle"}
                        </button>
                        {!isOwnTenant && (
                          <button
                            type="button"
                            className="btn"
                            style={{ padding: "4px 10px", fontSize: "12px" }}
                            disabled={saving}
                            onClick={() => void handleToggleStatus(t)}
                          >
                            {t.status === "active" ? "Askıya Al" : "Aktifleştir"}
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

        {editingId && (
          <div
            style={{
              marginTop: "16px",
              padding: "16px",
              borderRadius: "10px",
              border: "1px solid var(--border-color)",
              background: "var(--bg-subtle, rgba(148, 163, 184, 0.06))",
              display: "flex",
              flexDirection: "column",
              gap: "12px",
            }}
          >
            <h4 style={{ margin: 0, fontSize: "14px" }}>Firma Lisans & Modül Düzenleme</h4>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px" }}>
              <div>
                <label className="field-label">Firma Adı</label>
                <input
                  className="input"
                  type="text"
                  value={editDisplayName}
                  onChange={(e) => setEditDisplayName(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Paket</label>
                <select
                  className="input"
                  value={editPlanCode}
                  onChange={(e) => setEditPlanCode(e.target.value as TenantPlanCode)}
                >
                  <option value="trial">Deneme</option>
                  <option value="standard">Standart</option>
                  <option value="pro">Pro</option>
                  <option value="enterprise">Kurumsal</option>
                </select>
              </div>
              <div>
                <label className="field-label">Maksimum Kullanıcı</label>
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={1000}
                  value={editMaxUsers}
                  onChange={(e) => setEditMaxUsers(e.target.value)}
                />
              </div>
              <div>
                <label className="field-label">Lisans Bitiş (Boş = Süresiz)</label>
                <input
                  className="input"
                  type="date"
                  value={editLicenseExpiresAt}
                  onChange={(e) => setEditLicenseExpiresAt(e.target.value)}
                />
              </div>
            </div>

            <div>
              <span className="field-label">Açık Modüller</span>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginTop: "6px" }}>
                {ALL_MODULES.map((m) => {
                  const active = editModules.includes(m.code);
                  return (
                    <button
                      key={m.code}
                      type="button"
                      className={`pill-tab${active ? " active" : ""}`}
                      onClick={() => toggleModule(editModules, setEditModules, m.code)}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="field-label">Not</label>
              <input
                className="input"
                type="text"
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
              />
            </div>

            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                className="btn btn-primary"
                disabled={saving}
                onClick={() => void handleSaveEdit(editingId)}
              >
                {saving ? "Kaydediliyor..." : "Değişiklikleri Kaydet"}
              </button>
              <button type="button" className="btn" onClick={() => setEditingId(null)}>
                İptal
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
