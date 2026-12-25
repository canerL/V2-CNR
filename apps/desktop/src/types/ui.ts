import type {
  ChannelCategory,
  CurrencyCode,
  DepartmentCode,
  OrderStatus,
  UserAccount,
} from "@omni-commerce/shared-contracts";

export type NavSection = DepartmentCode | "platform_tenants";

export interface TenantProfile {
  readonly id: string;
  readonly code: string;
  readonly displayName: string;
}

export interface ChannelConnectionSummary {
  readonly id: string;
  readonly tenantId: string;
  readonly providerCode: string;
  readonly label: string;
  readonly category: ChannelCategory;
  readonly status: "connected" | "pending" | "error";
  readonly lastSyncText: string;
}

export interface OrderRowView {
  readonly id: string;
  readonly tenantId: string;
  readonly orderNumber: string;
  readonly channelLabel: string;
  readonly customerName: string;
  readonly itemCount: number;
  readonly grandTotalMinor: number;
  readonly currency: CurrencyCode;
  readonly status: OrderStatus;
  readonly orderedAtText: string;
}

export interface ProductRowView {
  readonly id: string;
  readonly tenantId: string;
  readonly sku: string;
  readonly title: string;
  readonly priceMinor: number;
  readonly currency: CurrencyCode;
  readonly taxRateBps: number;
  readonly stockQuantity: number;
  readonly isActive: boolean;
}

export interface UpdateState {
  readonly status: string;
  readonly detail?: string;
  readonly version?: string;
  readonly percent?: number;
  readonly mandatory?: boolean;
}

export interface GatewayStatus {
  readonly state: "idle" | "checking" | "online" | "offline";
  readonly message: string;
}

export interface ManagedUser extends UserAccount {
  readonly passwordHash?: string;
  readonly passwordSalt?: string;
}
