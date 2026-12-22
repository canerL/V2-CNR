import { useState, type FormEvent } from "react";
import type { CreateUserInput, DepartmentCode, UserRole } from "@omni-commerce/shared-contracts";
import type { ManagedUser } from "../types/ui";
import { IconPlus } from "./Icons";

interface UsersPageProps {
  readonly currentUserId: string;
  readonly users: readonly ManagedUser[];
  readonly isLiveMode: boolean;
  readonly loading: boolean;
  readonly onCreateUser: (input: CreateUserInput) => Promise<string | null>;
  readonly onToggleDepartment: (userId: string, department: DepartmentCode) => Promise<string | null>;
  readonly onToggleActive: (userId: string) => Promise<string | null>;
  readonly onResetPassword: (userId: string, newPassword: string) => Promise<string | null>;
  readonly onRefresh: () => Promise<void>;
}

const ALL_DEPARTMENTS: ReadonlyArray<{ readonly code: DepartmentCode; readonly label: string }> = [
  { code: "overview", label: "Genel Bakış" },
  { code: "connect", label: "Connect ERP" },
  { code: "channels", label: "Kanallar" },
  { code: "orders", label: "Siparişler" },
  { code: "products", label: "Ürün & Stok" },
  { code: "warehouse", label: "Depo" },
  { code: "accounting", label: "Muhasebe" },
  { code: "settings", label: "Ayarlar" },
  { code: "users", label: "Kullanıcı Yönetimi" },
];

export function UsersPage({
  currentUserId,
  users,
  isLiveMode,
  loading,
  onCreateUser,
  onToggleDepartment,
  onToggleActive,
  onResetPassword,
  onRefresh,
}: UsersPageProps) {
  const [username, setUsername] = useState<string>("");
  const [password, setPassword] = useState<string>("");
  const [fullName, setFullName] = useState<string>("");
  const [email, setEmail] = useState<string>("");
  const [phone, setPhone] = useState<string>("");
  const [role, setRole] = useState<UserRole>("staff");
  const [selectedDepts, setSelectedDepts] = useState<readonly DepartmentCode[]>(["overview", "orders"]);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [editingPasswordUserId, setEditingPasswordUserId] = useState<string | null>(null);
  const [newPasswordInput, setNewPasswordInput] = useState<string>("");
  const [savingPassword, setSavingPassword] = useState<boolean>(false);

  function toggleNewUserDept(code: DepartmentCode): void {
    setSelectedDepts((prev) =>
      prev.includes(code) ? prev.filter((item) => item !== code) : [...prev, code],
    );
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setError(null);
    setActionMessage(null);

    const normalizedUsername = username.trim().toLowerCase();
    const trimmedName = fullName.trim();
    const trimmedEmail = email.trim().toLowerCase();
    const trimmedPhone = phone.trim();

    if (!/^[a-z0-9._-]{3,64}$/.test(normalizedUsername)) {
      setError("Kullanıcı adı en az 3 karakter olmalı (harf, rakam, nokta, tire).");
      return;
    }
    if (users.some((u) => u.username.toLowerCase() === normalizedUsername)) {
      setError("Bu kullanıcı adı zaten kayıtlı.");
      return;
    }
    if (password.length === 0) {
      setError("Lütfen bir şifre girin.");
      return;
    }
    if (trimmedName.length < 2) {
      setError("Lütfen geçerli bir ad soyad girin.");
      return;
    }
    if (!trimmedEmail && !trimmedPhone) {
      setError("2FA doğrulaması için en az bir e-posta veya telefon numarası zorunludur.");
      return;
    }
    if (trimmedPhone && !/^\+[1-9]\d{7,14}$/.test(trimmedPhone)) {
      setError("Telefon numarası uluslararası biçimde olmalıdır (ör. +905xxxxxxxxx).");
      return;
    }
    if (role === "staff" && selectedDepts.length === 0) {
      setError("Kullanıcı için en az bir departman yetkisi seçin.");
      return;
    }

    setSaving(true);
    try {
      const err = await onCreateUser({
        username: normalizedUsername,
        password,
        fullName: trimmedName,
        ...(trimmedEmail ? { email: trimmedEmail } : {}),
        ...(trimmedPhone ? { phoneE164: trimmedPhone } : {}),
        role,
        departments:
          role === "super_admin" ? ALL_DEPARTMENTS.map((d) => d.code) : [...selectedDepts],
      });

      if (err) {
        setError(err);
        return;
      }

      setUsername("");
      setPassword("");
      setFullName("");
      setEmail("");
      setPhone("");
      setRole("staff");
      setSelectedDepts(["overview", "orders"]);
      setActionMessage("Kullanıcı başarıyla oluşturuldu ve veritabanına kaydedildi.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeptClick(userId: string, dept: DepartmentCode): Promise<void> {
    setError(null);
    setActionMessage(null);
    const err = await onToggleDepartment(userId, dept);
    if (err) {
      setError(err);
    }
  }

  async function handleActiveClick(userId: string): Promise<void> {
    setError(null);
    setActionMessage(null);
    const err = await onToggleActive(userId);
    if (err) {
      setError(err);
    }
  }

  async function handleSaveNewPassword(userId: string, targetUsername: string): Promise<void> {
    setError(null);
    setActionMessage(null);
    if (!newPasswordInput) {
      setError("Lütfen yeni bir şifre girin.");
      return;
    }
    setSavingPassword(true);
    try {
      const err = await onResetPassword(userId, newPasswordInput);
      if (err) {
        setError(err);
        return;
      }
      setEditingPasswordUserId(null);
      setNewPasswordInput("");
      setActionMessage(`@${targetUsername} kullanıcısının şifresi güncellendi.`);
    } finally {
      setSavingPassword(false);
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Yeni Yetkili Kullanıcı Ekle</h2>
          <span className={`badge ${isLiveMode ? "badge-success" : "badge-neutral"}`}>
            {isLiveMode ? "Canlı Cloudflare D1" : "Yerel Önizleme"}
          </span>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div className="settings-grid">
            <div>
              <label className="field-label" htmlFor="new-user-username">Kullanıcı Adı</label>
              <input
                id="new-user-username"
                className="input"
                type="text"
                value={username}
                placeholder="Örn: depo.sorumlusu"
                onChange={(e) => setUsername(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="new-user-password">Başlangıç Şifresi</label>
              <input
                id="new-user-password"
                className="input"
                type="password"
                value={password}
                placeholder="Şifre belirleyin"
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="new-user-name">Ad Soyad</label>
              <input
                id="new-user-name"
                className="input"
                type="text"
                value={fullName}
                placeholder="Örn: Operasyon Sorumlusu"
                onChange={(e) => setFullName(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="new-user-role">Rol</label>
              <select
                id="new-user-role"
                className="select"
                value={role}
                onChange={(e) => setRole(e.target.value as UserRole)}
              >
                <option value="staff">Personel (Seçili Departmanlar)</option>
                <option value="super_admin">Tam Yetkili Yönetici</option>
              </select>
            </div>
            <div>
              <label className="field-label" htmlFor="new-user-email">E-posta (2FA Kodu İçin)</label>
              <input
                id="new-user-email"
                className="input"
                type="email"
                value={email}
                placeholder="kullanici@alanadi.com"
                onChange={(e) => setEmail(e.target.value)}
              />
            </div>
            <div>
              <label className="field-label" htmlFor="new-user-phone">Telefon (SMS 2FA Kodu İçin)</label>
              <input
                id="new-user-phone"
                className="input"
                type="tel"
                value={phone}
                placeholder="+905xxxxxxxxx"
                onChange={(e) => setPhone(e.target.value)}
              />
            </div>
          </div>

          {role === "staff" && (
            <div>
              <span className="field-label">Görebileceği Departmanlar</span>
              <div className="pill-tabs">
                {ALL_DEPARTMENTS.filter((d) => d.code !== "users").map((dept) => (
                  <button
                    key={dept.code}
                    type="button"
                    className={`pill-tab${selectedDepts.includes(dept.code) ? " active" : ""}`}
                    onClick={() => toggleNewUserDept(dept.code)}
                  >
                    {dept.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {error && (
            <div className="badge badge-danger" style={{ borderRadius: "8px", padding: "8px 10px" }}>
              {error}
            </div>
          )}

          {actionMessage && (
            <div className="badge badge-success" style={{ borderRadius: "8px", padding: "8px 10px" }}>
              {actionMessage}
            </div>
          )}

          <div>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              <IconPlus width={15} height={15} />
              {saving ? "Kaydediliyor..." : "Kullanıcı Oluştur"}
            </button>
          </div>
        </form>
      </section>

      <section className="card">
        <div className="section-header">
          <h2 className="section-title">Kayıtlı Kullanıcılar ve Departman Yetkileri ({users.length})</h2>
          {isLiveMode && (
            <button type="button" className="btn" disabled={loading} onClick={() => void onRefresh()}>
              {loading ? "Yenileniyor..." : "Yenile"}
            </button>
          )}
        </div>

        <table className="table">
          <thead>
            <tr>
              <th>Kullanıcı</th>
              <th>2FA Kanalları</th>
              <th>Departman Yetkileri</th>
              <th>Durum</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.map((user) => {
              const isSelf = user.id === currentUserId;
              return (
                <tr key={user.id}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{user.fullName}</div>
                    <div style={{ fontSize: "12px", color: "var(--text-muted)" }}>
                      <code>@{user.username}</code> · {user.role === "super_admin" ? "Tam Yetkili" : "Personel"}
                    </div>
                  </td>
                  <td style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
                    {user.email && <div>{user.email}</div>}
                    {user.phoneE164 && <div>{user.phoneE164}</div>}
                  </td>
                  <td>
                    {user.role === "super_admin" ? (
                      <span className="badge badge-success">Tüm Departmanlar</span>
                    ) : (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                        {ALL_DEPARTMENTS.filter((d) => d.code !== "users").map((dept) => {
                          const enabled = user.departments.includes(dept.code);
                          return (
                            <button
                              key={dept.code}
                              type="button"
                              className={`pill-tab${enabled ? " active" : ""}`}
                              style={{ padding: "3px 8px", fontSize: "11px" }}
                              onClick={() => void handleDeptClick(user.id, dept.code)}
                            >
                              {dept.label}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${user.isActive ? "badge-success" : "badge-danger"}`}>
                      {user.isActive ? "Aktif" : "Askıda"}
                    </span>
                  </td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                    {editingPasswordUserId === user.id ? (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <input
                          type="text"
                          className="input"
                          style={{ width: "130px", padding: "5px 8px", fontSize: "12px" }}
                          placeholder="Yeni şifre"
                          value={newPasswordInput}
                          onChange={(e) => setNewPasswordInput(e.target.value)}
                          autoFocus
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ padding: "5px 10px", fontSize: "12px" }}
                          disabled={savingPassword}
                          onClick={() => void handleSaveNewPassword(user.id, user.username)}
                        >
                          {savingPassword ? "..." : "Kaydet"}
                        </button>
                        <button
                          type="button"
                          className="btn"
                          style={{ padding: "5px 8px", fontSize: "12px" }}
                          disabled={savingPassword}
                          onClick={() => {
                            setEditingPasswordUserId(null);
                            setNewPasswordInput("");
                          }}
                        >
                          İptal
                        </button>
                      </div>
                    ) : (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => {
                            setEditingPasswordUserId(user.id);
                            setNewPasswordInput("");
                            setError(null);
                            setActionMessage(null);
                          }}
                        >
                          Şifre Değiştir
                        </button>
                        {!isSelf && (
                          <button
                            type="button"
                            className="btn"
                            onClick={() => void handleActiveClick(user.id)}
                          >
                            {user.isActive ? "Askıya Al" : "Aktifleştir"}
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}
