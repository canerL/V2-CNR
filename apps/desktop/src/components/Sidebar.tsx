import type { ReactNode } from "react";
import type { DepartmentCode } from "@omni-commerce/shared-contracts";
import type { NavSection } from "../types/ui";
import {
  AppLogoIcon,
  IconAccounting,
  IconChannels,
  IconConnect,
  IconOrders,
  IconOverview,
  IconProducts,
  IconSettings,
  IconUsers,
  IconWarehouse,
} from "./Icons";

interface SidebarProps {
  readonly activeSection: NavSection;
  readonly allowedDepartments: readonly DepartmentCode[];
  readonly onSelect: (section: NavSection) => void;
  readonly version: string;
  readonly channelCount: number;
  readonly gatewayOnline: boolean;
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
  { id: "settings", label: "Ayarlar", icon: <IconSettings /> },
];

export function Sidebar({
  activeSection,
  allowedDepartments,
  onSelect,
  version,
  channelCount,
  gatewayOnline,
}: SidebarProps) {
  const visibleItems = NAV_ITEMS.filter((item) => allowedDepartments.includes(item.id));

  return (
    <aside className="sidebar">
      <div className="brand-block">
        <AppLogoIcon size={36} />
        <div>
          <h1 className="brand-title">CONNECT Portal V2</h1>
          <p className="brand-sub">Çoklu Firma Otomasyon</p>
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
