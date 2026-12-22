import { useState, type FormEvent } from "react";
import type { GatewayStatus, TenantProfile, UpdateState } from "../types/ui";

interface SettingsPageProps {
  readonly isSuperAdmin: boolean;
  readonly gatewayUrl: string;
  readonly gatewayStatus: GatewayStatus;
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
  onGatewayUrlChange,
  onCheckGateway,
  tenants,
  onAddTenant,
  updateState,
  onCheckUpdates,
  onInstallUpdate,
}: SettingsPageProps) {
  const [newTenantName, setNewTenantName] = useState<string>("");

  function handleTenantSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = newTenantName.trim();
    if (!trimmed) return;
    onAddTenant(trimmed);
    setNewTenantName("");
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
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
