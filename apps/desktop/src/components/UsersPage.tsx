import { Fragment, useState, type FormEvent } from "react";
import type { CreateUserInput, DepartmentCode, UpdateUserInput, UserRole } from "@omni-commerce/shared-contracts";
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
  readonly onUpdateUser: (userId: string, input: UpdateUserInput) => Promise<string | null>;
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
  { code: "hr", label: "İnsan Kaynakları" },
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
  onUpdateUser,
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
  const [editingUserId, setEditingUserId] = useState<string | null>(null);
  const [editFullName, setEditFullName] = useState<string>("");
  const [editEmail, setEditEmail] = useState<string>("");
  const [editPhone, setEditPhone] = useState<string>("");
  const [editRole, setEditRole] = useState<UserRole>("staff");
  const [editPassword, setEditPassword] = useState<string>("");
  const [savingEdit, setSavingEdit] = useState<boolean>(false);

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

  function startEditUser(user: ManagedUser): void {
    setEditingUserId(user.id);
    setEditFullName(user.fullName);
    setEditEmail(user.email ?? "");
    setEditPhone(user.phoneE164 ?? "");
    setEditRole(user.role);
    setEditPassword("");
    setError(null);
    setActionMessage(null);
  }

  async function handleSaveEditUser(user: ManagedUser): Promise<void> {
    setError(null);
    setActionMessage(null);
    const trimmedName = editFullName.trim();
    const trimmedEmail = editEmail.trim().toLowerCase();
    const trimmedPhone = editPhone.trim();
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
    setSavingEdit(true);
    try {
      const err = await onUpdateUser(user.id, {
        fullName: trimmedName,
        email: trimmedEmail,
        phoneE164: trimmedPhone,
        role: user.id === currentUserId ? user.role : editRole,
        ...(editPassword.length > 0 ? { password: editPassword } : {}),
      });
      if (err) {
        setError(err);
        return;
      }
      setEditingUserId(null);
      setEditPassword("");
      setActionMessage(`@${user.username} kullanıcısının bilgileri güncellendi.`);
    } finally {
      setSavingEdit(false);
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
              const isEditing = editingUserId === user.id;
              return (
                <Fragment key={user.id}>
                  <tr>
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
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => (isEditing ? setEditingUserId(null) : startEditUser(user))}
                        >
                          {isEditing ? "Kapat" : "Düzenle"}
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
                    </td>
                  </tr>
                  {isEditing && (
                    <tr>
                      <td colSpan={5} style={{ background: "var(--bg-subtle, rgba(99,102,241,0.04))", padding: "14px" }}>
                        <div className="settings-grid" style={{ gap: "10px", marginBottom: "10px" }}>
                          <div>
                            <label className="field-label">Ad Soyad</label>
                            <input
                              className="input"
                              type="text"
                              value={editFullName}
                              onChange={(e) => setEditFullName(e.target.value)}
                            />
                          </div>
                          <div>
                            <label className="field-label">E-posta (2FA)</label>
                            <input
                              className="input"
                              type="email"
                              value={editEmail}
                              placeholder="kullanici@alanadi.com"
                              onChange={(e) => setEditEmail(e.target.value)}
                            />
                          </div>
                          <div>
                            <label className="field-label">Telefon (SMS 2FA)</label>
                            <input
                              className="input"
                              type="tel"
                              value={editPhone}
                              placeholder="+905xxxxxxxxx"
                              onChange={(e) => setEditPhone(e.target.value)}
                            />
                          </div>
                          <div>
                            <label className="field-label">Yeni Şifre (Opsiyonel)</label>
                            <input
                              className="input"
                              type="text"
                              value={editPassword}
                              placeholder="Değiştirmek istemiyorsan boş bırak"
                              onChange={(e) => setEditPassword(e.target.value)}
                            />
                          </div>
                          {!isSelf && (
                            <div>
                              <label className="field-label">Rol</label>
                              <select
                                className="select"
                                value={editRole}
                                onChange={(e) => setEditRole(e.target.value as UserRole)}
                              >
                                <option value="staff">Personel (Seçili Departmanlar)</option>
                                <option value="super_admin">Tam Yetkili Yönetici</option>
                              </select>
                            </div>
                          )}
                        </div>
                        <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            className="btn"
                            disabled={savingEdit}
                            onClick={() => setEditingUserId(null)}
                          >
                            İptal
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={savingEdit}
                            onClick={() => void handleSaveEditUser(user)}
                          >
                            {savingEdit ? "Kaydediliyor..." : "Değişiklikleri Kaydet"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </section>
    </div>
  );
}
