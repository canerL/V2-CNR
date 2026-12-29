import { useState } from "react";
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
  readonly collapsed: boolean;
  readonly onToggleCollapse: () => void;
}

interface NavSubItem {
  readonly id: NavSection;
  readonly label: string;
  readonly icon: ReactNode;
}

interface NavItem {
  readonly id: DepartmentCode | "platform_tenants";
  readonly label: string;
  readonly icon: ReactNode;
  readonly children?: readonly NavSubItem[];
}

const NAV_ITEMS: ReadonlyArray<NavItem> = [
  { id: "overview", label: "Genel Bakış", icon: <IconOverview /> },
  { id: "connect", label: "Connect ERP", icon: <IconConnect /> },
  { id: "channels", label: "Kanallar", icon: <IconChannels /> },
  { id: "orders", label: "Siparişler", icon: <IconOrders /> },
  { id: "products", label: "Ürün & Stok", icon: <IconProducts /> },
  { id: "warehouse", label: "Depo", icon: <IconWarehouse /> },
  { id: "accounting", label: "Muhasebe", icon: <IconAccounting /> },
  { id: "hr", label: "İnsan Kaynakları", icon: <IconUsers /> },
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
  collapsed,
  onToggleCollapse,
}: SidebarProps) {
  const [expandedMenus, setExpandedMenus] = useState<Record<string, boolean>>({});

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
    <aside className={`sidebar${collapsed ? " collapsed" : ""}`}>
      <div className="brand-block">
        {!collapsed && (
          <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, flex: 1 }}>
            <AppLogoIcon size={34} />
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
        )}
        <button
          type="button"
          className="sidebar-toggle-btn"
          title={collapsed ? "Menüyü genişlet" : "Menüyü daralt"}
          aria-label={collapsed ? "Menüyü genişlet" : "Menüyü daralt"}
          onClick={onToggleCollapse}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <rect x="3" y="3" width="18" height="18" rx="3" />
            <line x1="9" y1="3" x2="9" y2="21" />
          </svg>
        </button>
      </div>

      <nav className="nav-list" aria-label="Ana menü">
        {visibleItems.map((item) => {
          const hasChildren = Boolean(item.children && item.children.length > 0);
          const isChildActive = hasChildren && item.children!.some((c) => c.id === activeSection);
          const isExpanded = Boolean(expandedMenus[item.id]);

          return (
            <div key={item.id} className="nav-group">
              <button
                type="button"
                className={`nav-item${activeSection === item.id ? " active" : isChildActive ? " active-parent" : ""}`}
                title={collapsed ? item.label : undefined}
                aria-label={item.label}
                aria-expanded={hasChildren ? isExpanded : undefined}
                onClick={() => {
                  if (hasChildren && !collapsed) {
                    setExpandedMenus((prev) => ({ ...prev, [item.id]: !prev[item.id] }));
                    if (activeSection !== item.id && !isChildActive) {
                      onSelect(item.children![0]!.id);
                    }
                  } else if (hasChildren && collapsed) {
                    onSelect(item.children![0]!.id);
                  } else {
                    onSelect(item.id);
                  }
                }}
              >
                <span className="nav-item-left">
                  {item.icon}
                  {!collapsed && <span>{item.label}</span>}
                </span>
                {!collapsed && item.id === "channels" && channelCount > 0 && (
                  <span className="badge badge-neutral">{channelCount}</span>
                )}
                {!collapsed && hasChildren && (
                  <svg
                    className={`nav-chevron${isExpanded ? " expanded" : ""}`}
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                )}
              </button>

              {!collapsed && hasChildren && isExpanded && (
                <div className="nav-sublist">
                  {item.children!.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      className={`nav-subitem${activeSection === sub.id ? " active" : ""}`}
                      onClick={() => onSelect(sub.id)}
                    >
                      {sub.icon}
                      <span>{sub.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {collapsed ? (
        <div className="sidebar-collapsed-bottom">
          <button
            type="button"
            className="sidebar-toggle-btn"
            style={{
              position: "relative",
              color: isDownloaded ? "#10b981" : isError ? "#dc2626" : "var(--accent)",
              background: hasNewUpdate ? "var(--accent-soft)" : undefined,
            }}
            title={
              isDownloaded
                ? "Yeni sürüm hazır — yüklemek için tıklayın"
                : isAvailable
                  ? "Güncelleme indiriliyor..."
                  : isChecking
                    ? "Güncellemeler denetleniyor..."
                    : `Uygulama Güncel (v${version}) — Denetlemek için tıklayın`
            }
            disabled={isChecking || isAvailable}
            onClick={isDownloaded ? onInstallUpdate : onCheckUpdates}
          >
            {isDownloaded || isAvailable ? (
              <IconUpdate width={16} height={16} />
            ) : isChecking ? (
              <IconConnect width={15} height={15} />
            ) : (
              <IconCheck width={15} height={15} />
            )}
            {hasNewUpdate && (
              <span
                style={{
                  position: "absolute",
                  top: "5px",
                  right: "5px",
                  width: "7px",
                  height: "7px",
                  borderRadius: "999px",
                  background: isDownloaded ? "#10b981" : "#4f46e5",
                }}
              />
            )}
          </button>
          <span
            className={`status-dot ${gatewayOnline ? "online" : "offline"}`}
            title={`${gatewayOnline ? "Gateway Aktif" : "Lokal Mod"} · v${version}`}
          />
        </div>
      ) : (
        <>
      <div
        className={`sidebar-update-card${
          isDownloaded
            ? " is-ready"
            : isAvailable
              ? " is-downloading"
              : isError
                ? " is-error"
                : ""
        }`}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "9px", minWidth: 0 }}>
            <span
              className={`sidebar-update-icon${
                isDownloaded ? " is-ready" : isAvailable ? " is-downloading" : isError ? " is-error" : ""
              }`}
            >
              {isDownloaded || isAvailable ? (
                <IconUpdate width={16} height={16} />
              ) : isChecking ? (
                <IconConnect width={14} height={14} />
              ) : (
                <IconCheck width={14} height={14} />
              )}
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="sidebar-update-title">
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
                    className={`sidebar-update-dot${isDownloaded ? " is-ready" : " is-downloading"}`}
                  />
                )}
              </div>
              <div
                className="sidebar-update-detail"
                title={updateState.detail ?? `Sürüm v${version}`}
              >
                {updateState.detail ?? `Sürüm v${version}`}
              </div>
            </div>
          </div>
        </div>

        {isAvailable && (
          <div className="sidebar-update-progress" aria-hidden="true">
            <div className="sidebar-update-progress-bar" />
          </div>
        )}

        {isDownloaded ? (
          <button
            type="button"
            className="btn btn-success sidebar-update-btn"
            onClick={onInstallUpdate}
          >
            <IconUpdate width={14} height={14} />
            Şimdi Güncelle
          </button>
        ) : (
          <button
            type="button"
            className={`btn sidebar-update-btn${isAvailable ? " is-downloading" : ""}`}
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
        </>
      )}
    </aside>
  );
}
