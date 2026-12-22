import type { ReactNode } from "react";
import type { DepartmentCode } from "@omni-commerce/shared-contracts";
import type { NavSection, UpdateState } from "../types/ui";
import {
  AppLogoIcon,
  IconAccounting,
  IconChannels,
  IconCheck,
  IconConnect,
  IconOrders,
  IconOverview,
  IconProducts,
  IconSettings,
  IconUpdate,
  IconUsers,
  IconWarehouse,
} from "./Icons";

interface SidebarProps {
  readonly activeSection: NavSection;
  readonly allowedDepartments: readonly DepartmentCode[];
  readonly isPlatformAdmin?: boolean;
  readonly tenantName?: string | undefined;
  readonly tenantCode?: string | undefined;
  readonly onSelect: (section: NavSection) => void;
  readonly version: string;
  readonly channelCount: number;
  readonly gatewayOnline: boolean;
  readonly updateState: UpdateState;
  readonly onCheckUpdates: () => void;
  readonly onInstallUpdate: () => void;
}

const NAV_ITEMS: ReadonlyArray<{
  readonly id: NavSection;
  readonly label: string;
  readonly icon: ReactNode;
}> = [
  { id: "overview", label: "Genel Bakış", icon: <IconOverview /> },
  { id: "connect", label: "Connect ERP", icon: <IconConnect /> },
  { id: "channels", label: "Kanallar", icon: <IconChannels /> },
  { id: "orders", label: "Siparişler", icon: <IconOrders /> },
  { id: "products", label: "Ürün & Stok", icon: <IconProducts /> },
  { id: "warehouse", label: "Depo", icon: <IconWarehouse /> },
  { id: "accounting", label: "Muhasebe", icon: <IconAccounting /> },
  { id: "users", label: "Kullanıcılar & Yetki", icon: <IconUsers /> },
  { id: "platform_tenants", label: "Firmalar & Lisans", icon: <IconChannels /> },
  { id: "settings", label: "Ayarlar", icon: <IconSettings /> },
];

export function Sidebar({
  activeSection,
  allowedDepartments,
  isPlatformAdmin = false,
  tenantName,
  tenantCode,
  onSelect,
  version,
  channelCount,
  gatewayOnline,
  updateState,
  onCheckUpdates,
  onInstallUpdate,
}: SidebarProps) {
  const visibleItems = NAV_ITEMS.filter((item) =>
    item.id === "platform_tenants"
      ? isPlatformAdmin
      : allowedDepartments.includes(item.id),
  );
  const isDownloaded = updateState.status === "downloaded";
  const isAvailable = updateState.status === "available";
  const isChecking = updateState.status === "checking";
  const isError = updateState.status === "error";
  const hasNewUpdate = isDownloaded || isAvailable;

  return (
    <aside className="sidebar">
      <div className="brand-block">
        <AppLogoIcon size={36} />
        <div style={{ minWidth: 0 }}>
          <h1 className="brand-title">CONNECT Portal V2</h1>
          <p
            className="brand-sub"
            title={tenantCode ? `Firma Kodu: ${tenantCode}` : undefined}
            style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
          >
            {tenantName || "Çoklu Firma Otomasyon"}
          </p>
        </div>
      </div>

      <nav className="nav-list" aria-label="Ana menü">
        {visibleItems.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`nav-item${activeSection === item.id ? " active" : ""}`}
            onClick={() => onSelect(item.id)}
          >
            <span className="nav-item-left">
              {item.icon}
              <span>{item.label}</span>
            </span>
            {item.id === "channels" && channelCount > 0 && (
              <span className="badge badge-neutral">{channelCount}</span>
            )}
          </button>
        ))}
      </nav>

      <div
        style={{
          margin: "10px 0 8px",
          padding: "10px 11px",
          borderRadius: "11px",
          border: hasNewUpdate
            ? "1px solid rgba(79, 70, 229, 0.35)"
            : isError
              ? "1px solid rgba(239, 68, 68, 0.3)"
              : "1px solid var(--border-color)",
          background: isDownloaded
            ? "linear-gradient(135deg, rgba(79, 70, 229, 0.12), rgba(16, 185, 129, 0.12))"
            : isAvailable
              ? "rgba(79, 70, 229, 0.08)"
              : isError
                ? "rgba(239, 68, 68, 0.06)"
                : "var(--bg-subtle, rgba(148, 163, 184, 0.06))",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", minWidth: 0 }}>
            <span
              style={{
                width: "26px",
                height: "26px",
                borderRadius: "8px",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
                background: isDownloaded
                  ? "linear-gradient(135deg, #4f46e5, #10b981)"
                  : isAvailable
                    ? "rgba(79, 70, 229, 0.16)"
                    : isError
                      ? "rgba(239, 68, 68, 0.14)"
                      : "rgba(99, 102, 241, 0.12)",
                color: isDownloaded ? "#ffffff" : isError ? "#dc2626" : "var(--accent)",
              }}
            >
              {isDownloaded || isAvailable ? (
                <IconUpdate width={15} height={15} />
              ) : isChecking ? (
                <IconConnect width={14} height={14} />
              ) : (
                <IconCheck width={14} height={14} />
              )}
            </span>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "var(--text-primary)",
                  display: "flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                <span>
                  {isDownloaded
                    ? "Yeni Sürüm Hazır"
                    : isAvailable
                      ? "Güncelleme İndiriliyor"
                      : isChecking
                        ? "Denetleniyor..."
                        : isError
                          ? "Güncelleme Hatası"
                          : "Uygulama Güncel"}
                </span>
                {hasNewUpdate && (
                  <span
                    style={{
                      width: "7px",
                      height: "7px",
                      borderRadius: "999px",
                      background: isDownloaded ? "#10b981" : "#4f46e5",
                      flexShrink: 0,
                    }}
                  />
                )}
              </div>
              <div
                style={{
                  fontSize: "11px",
                  color: "var(--text-muted)",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
                title={updateState.detail ?? `Sürüm v${version}`}
              >
                {updateState.detail ?? `Sürüm v${version}`}
              </div>
            </div>
          </div>
        </div>

        {isDownloaded ? (
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: "100%", padding: "6px 10px", fontSize: "12px", justifyContent: "center" }}
            onClick={onInstallUpdate}
          >
            <IconUpdate width={14} height={14} />
            Şimdi Güncelle
          </button>
        ) : (
          <button
            type="button"
            className="btn"
            style={{ width: "100%", padding: "5px 8px", fontSize: "11.5px", justifyContent: "center" }}
            disabled={isChecking || isAvailable}
            onClick={onCheckUpdates}
          >
            {isChecking
              ? "Kontrol ediliyor..."
              : isAvailable
                ? "İndiriliyor..."
                : isError
                  ? "Tekrar Denetle"
                  : "Güncellemeleri Denetle"}
          </button>
        )}
      </div>

      <div className="sidebar-footer">
        <span style={{ display: "inline-flex", alignItems: "center", gap: "7px" }}>
          <span className={`status-dot ${gatewayOnline ? "online" : "offline"}`} />
          {gatewayOnline ? "Gateway Aktif" : "Lokal Mod"}
        </span>
        <span>v{version}</span>
      </div>
    </aside>
  );
}
