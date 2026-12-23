import type {
  AllOrdersResponse,
  OrderChannelConnectionSummary,
  OrdersReportResponse,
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
