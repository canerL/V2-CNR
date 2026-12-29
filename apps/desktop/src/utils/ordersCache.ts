import type {
  AllOrdersResponse,
  OrderChannelConnectionSummary,
  OrdersReportResponse,
  UnifiedOrderRow,
} from "@omni-commerce/shared-contracts";

interface CacheEntry<T> {
  readonly data: T;
  readonly savedAt: number;
}

const allOrdersCache = new Map<string, CacheEntry<AllOrdersResponse>>();
const reportCache = new Map<string, CacheEntry<OrdersReportResponse>>();
let channelsCache: CacheEntry<readonly OrderChannelConnectionSummary[]> | null = null;

export const ORDERS_CACHE_FRESH_MS = 45_000;

export function getCachedAllOrders(days: number, q: string): CacheEntry<AllOrdersResponse> | null {
  return allOrdersCache.get(`${days}|${q.trim().toLowerCase()}`) ?? null;
}

export function setCachedAllOrders(days: number, q: string, data: AllOrdersResponse): void {
  allOrdersCache.set(`${days}|${q.trim().toLowerCase()}`, { data, savedAt: Date.now() });
}

export function getCachedWarehouseReport(tab: string, q: string): CacheEntry<OrdersReportResponse> | null {
  return reportCache.get(`${tab}|${q.trim().toLowerCase()}`) ?? null;
}

export function setCachedWarehouseReport(tab: string, q: string, data: OrdersReportResponse): void {
  reportCache.set(`${tab}|${q.trim().toLowerCase()}`, { data, savedAt: Date.now() });
}

export function getCachedOrderChannels(): CacheEntry<readonly OrderChannelConnectionSummary[]> | null {
  return channelsCache;
}

export function setCachedOrderChannels(data: readonly OrderChannelConnectionSummary[]): void {
  channelsCache = { data, savedAt: Date.now() };
}

export function invalidateOrdersCaches(): void {
  allOrdersCache.clear();
  reportCache.clear();
  channelsCache = null;
}

// Store labels are editable and may be identical across marketplace accounts.
export function getOrderChannelOptions(rows: readonly UnifiedOrderRow[]) {
  const labels = new Map<string, string>();
  for (const row of rows) {
    if (row.channelId) labels.set(row.channelId, row.channelLabel || row.channelId);
  }
  const counts = new Map<string, number>();
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  return Array.from(labels, ([id, label]) => ({
    id,
    label: counts.get(label) === 1 ? label : `${label} (${id})`,
  })).sort((a, b) => a.label.localeCompare(b.label, "tr"));
}

export function filterOrderChannel(rows: readonly UnifiedOrderRow[], channelId: string): readonly UnifiedOrderRow[] {
  return channelId === "all" ? rows : rows.filter(row => row.channelId === channelId);
}
