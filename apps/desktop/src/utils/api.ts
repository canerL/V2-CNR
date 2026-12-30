import type {
  CatalogCategoryNode,
  CatalogImageItem,
  CatalogModelOverride,
  ConnectOverviewStats,
  CreateChannelConnectionInput,
  CreatePlatformTenantInput,
  CreateUserInput,
  DepartmentCode,
  PlatformTenantSummary,
  UpdatePlatformTenantInput,
  UpdateUserInput,
  UserAccount,
  ErpConnectionSummary,
  ErpGroupedModelRow,
  ErpSkuStateRow,
  ErpSyncErrorRow,
  ErpSyncLogRow,
  FetchLastMovementsInput,
  MarketplaceToggleActiveResponse,
  OutboxClearResult,
  OutboxDrainResult,
  SaveCatalogCategoryInput,
  SaveCatalogModelInput,
  SaveErpConnectionInput,
  SaveStorefrontConnectionInput,
  StorefrontAssignedFilter,
  StorefrontConnectionSummary,
  StorefrontCustomerGroup,
  StorefrontLiveProductDetail,
  StorefrontPullCategoriesResult,
  StorefrontPullProductsResult,
  StorefrontPushModelResult,
  StorefrontRelatedProduct,
  StorefrontRepairVariantsResult,
  VariantLastMovementInfo,
  VariantRepairApprovalSnapshot,
  VariantRepairCheckType,
  AllOrdersResponse,
  CargoLabelResponse,
  CargoQueryTraceResponse,
  OrderBoardTab,
  OrderChannelConnectionSummary,
  OrderDetailResponse,
  OrdersReportResponse,
  PicklistResponse,
  SaveOrderChannelConnectionInput,
  CreateHrEmployeeInput,
  HrEmployeeListItem,
  HrEmployeeListResponse,
  HrEmployeeRevealResponse,
  HrRevealScope,
  UpdateHrEmployeeInput,
  WarehouseHealthResponse,
  WarehouseLookupResponse,
  WarehouseOverviewResponse,
  WarehousePackCompleteRequestInput,
  WarehousePackCompleteResponse,
  WarehouseScanErrorRequestInput,
  WarehouseScanErrorResponse,
  WarehouseTsoftRetryResponse,
  WarehouseTsoftSettingsResponse,
  WarehouseTsoftStatusUpdateResponse,
} from "@omni-commerce/shared-contracts";
import type { ChannelConnectionSummary, ManagedUser } from "../types/ui";

interface ApiErrorPayload {
  readonly code?: string;
  readonly message?: string;
}

interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly error?: ApiErrorPayload;
}

export interface ApiCallResult<T> {
  readonly ok: boolean;
  readonly data?: T | undefined;
  readonly errorMessage?: string | undefined;
}

async function requestGateway<T>(
  gatewayUrl: string,
  token: string,
  path: string,
  init: RequestInit = {},
  timeoutMs = 15000,
): Promise<ApiCallResult<T>> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }

  try {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    const json = (await res.json().catch(() => null)) as ApiEnvelope<T> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }

    return { ok: true, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, errorMessage: "Sunucu yanıtı zaman aşımına uğradı." };
    }
    return { ok: false, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}

export async function apiListUsers(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly ManagedUser[]>> {
  const res = await requestGateway<{ readonly users: readonly ManagedUser[] }>(
    gatewayUrl,
    token,
    "/api/v1/admin/users",
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.users ?? [] };
}

export async function apiCreateUser(
  gatewayUrl: string,
  token: string,
  input: CreateUserInput,
): Promise<ApiCallResult<ManagedUser>> {
  const res = await requestGateway<{ readonly user: ManagedUser }>(
    gatewayUrl,
    token,
    "/api/v1/admin/users",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.user) {
    return { ok: false, errorMessage: res.errorMessage ?? "Kullanıcı oluşturulamadı." };
  }
  return { ok: true, data: res.data.user };
}

export async function apiUpdateUserDepartments(
  gatewayUrl: string,
  token: string,
  userId: string,
  departments: readonly DepartmentCode[],
): Promise<ApiCallResult<readonly DepartmentCode[]>> {
  const res = await requestGateway<{ readonly departments: readonly DepartmentCode[] }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}/departments`,
    { method: "PUT", body: JSON.stringify({ departments }) },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.departments ?? departments };
}

export async function apiSetUserActive(
  gatewayUrl: string,
  token: string,
  userId: string,
  activate: boolean,
): Promise<ApiCallResult<boolean>> {
  const action = activate ? "activate" : "suspend";
  const res = await requestGateway<{ readonly isActive?: boolean }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}/${action}`,
    { method: "POST" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: activate };
}

export async function apiResetUserPassword(
  gatewayUrl: string,
  token: string,
  userId: string,
  password: string,
): Promise<ApiCallResult<boolean>> {
  const res = await requestGateway<{ readonly updated?: boolean }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}/password`,
    { method: "PUT", body: JSON.stringify({ password }) },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: true };
}

export async function apiUpdateUser(
  gatewayUrl: string,
  token: string,
  userId: string,
  input: UpdateUserInput,
): Promise<ApiCallResult<Partial<UserAccount>>> {
  const res = await requestGateway<{ readonly user?: Partial<UserAccount> }>(
    gatewayUrl,
    token,
    `/api/v1/admin/users/${encodeURIComponent(userId)}`,
    { method: "PUT", body: JSON.stringify(input) },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.user ?? {} };
}

export async function apiListChannels(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly ChannelConnectionSummary[]>> {
  const res = await requestGateway<{ readonly channels: readonly ChannelConnectionSummary[] }>(
    gatewayUrl,
    token,
    "/api/v1/channels",
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.channels ?? [] };
}

export async function apiCreateChannel(
  gatewayUrl: string,
  token: string,
  input: CreateChannelConnectionInput,
): Promise<ApiCallResult<ChannelConnectionSummary>> {
  const res = await requestGateway<{ readonly channel: ChannelConnectionSummary }>(
    gatewayUrl,
    token,
    "/api/v1/channels",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.channel) {
    return { ok: false, errorMessage: res.errorMessage ?? "Kanal eklenemedi." };
  }
  return { ok: true, data: res.data.channel };
}

export async function apiDeleteChannel(
  gatewayUrl: string,
  token: string,
  channelId: string,
): Promise<ApiCallResult<string>> {
  const res = await requestGateway<{ readonly deletedChannelId: string }>(
    gatewayUrl,
    token,
    `/api/v1/channels/${encodeURIComponent(channelId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: channelId };
}

export async function apiConnectOverview(
  gatewayUrl: string,
  token: string,
  connectionId?: string,
): Promise<ApiCallResult<ConnectOverviewStats>> {
  const qs = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  return requestGateway<ConnectOverviewStats>(gatewayUrl, token, `/api/v1/connect/overview${qs}`, {
    method: "GET",
  });
}

export async function apiConnectListConnections(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly ErpConnectionSummary[]>> {
  const res = await requestGateway<{ readonly connections: readonly ErpConnectionSummary[] }>(
    gatewayUrl,
    token,
    "/api/v1/connect/connections",
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.connections ?? [] };
}

export async function apiConnectSaveConnection(
  gatewayUrl: string,
  token: string,
  input: SaveErpConnectionInput,
): Promise<ApiCallResult<ErpConnectionSummary>> {
  const res = await requestGateway<{ readonly connection: ErpConnectionSummary }>(
    gatewayUrl,
    token,
    "/api/v1/connect/connections",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.connection) {
    return { ok: false, errorMessage: res.errorMessage ?? "ERP bağlantısı kaydedilemedi." };
  }
  return { ok: true, data: res.data.connection };
}

export async function apiConnectDeleteConnection(
  gatewayUrl: string,
  token: string,
  connectionId: string,
): Promise<ApiCallResult<string>> {
  const res = await requestGateway<{ readonly deletedConnectionId: string }>(
    gatewayUrl,
    token,
    `/api/v1/connect/connections/${encodeURIComponent(connectionId)}`,
    { method: "DELETE" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: connectionId };
}

export async function apiConnectTestConnection(
  gatewayUrl: string,
  token: string,
  connectionId: string,
): Promise<ApiCallResult<{ readonly reachable: boolean; readonly operationCount: number; readonly message: string }>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/connections/${encodeURIComponent(connectionId)}/test`,
    { method: "POST" },
    25000,
  );
}

export async function apiConnectRunSync(
  gatewayUrl: string,
  token: string,
  connectionId: string,
): Promise<ApiCallResult<{ readonly status: string; readonly fetchedRows: number; readonly changedRows: number; readonly zeroedRows: number; readonly durationMs: number; readonly message: string }>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/connections/${encodeURIComponent(connectionId)}/sync`,
    { method: "POST" },
    60000,
  );
}

export async function apiConnectSetAutoSync(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  enabled: boolean,
  intervalMinutes = 5,
): Promise<ApiCallResult<{ readonly connection?: ErpConnectionSummary; readonly autoSyncEnabled: boolean; readonly syncIntervalMinutes: number }>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/connections/${encodeURIComponent(connectionId)}/auto-sync`,
    { method: "POST", body: JSON.stringify({ enabled, intervalMinutes }) },
  );
}

export async function apiConnectListModels(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  q: string,
  onlyInStock: boolean,
  filters?: {
    readonly status?: "all" | "active" | "passive";
    readonly hasImage?: "all" | "yes" | "no";
    readonly dealer?: "all" | "active" | "passive";
  },
): Promise<ApiCallResult<{ readonly models: readonly ErpGroupedModelRow[]; readonly totalModels: number; readonly totalSkus: number }>> {
  const params = new URLSearchParams({
    connectionId,
    limit: "150",
  });
  if (q.trim()) params.set("q", q.trim());
  if (onlyInStock) params.set("onlyInStock", "1");
  if (filters?.status && filters.status !== "all") params.set("status", filters.status);
  if (filters?.hasImage && filters.hasImage !== "all") params.set("hasImage", filters.hasImage);
  if (filters?.dealer && filters.dealer !== "all") params.set("dealer", filters.dealer);
  return requestGateway(gatewayUrl, token, `/api/v1/connect/models?${params.toString()}`, {
    method: "GET",
  });
}

export async function apiConnectDeleteModel(
  gatewayUrl: string,
  token: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey: string;
    readonly productCode: string;
    readonly colorCode: string;
    readonly barcodes: readonly string[];
  },
): Promise<ApiCallResult<{ readonly deleted: boolean; readonly groupKey: string; readonly deletedCatalogCount: number; readonly deletedSkuCount: number }>> {
  return requestGateway(gatewayUrl, token, "/api/v1/connect/models", {
    method: "DELETE",
    body: JSON.stringify(payload),
  });
}

export async function apiConnectRunAutoDrafts(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  maxModels = 5,
  searchQuery?: string,
): Promise<
  ApiCallResult<{
    readonly checked: number;
    readonly created: number;
    readonly linked: number;
    readonly failed: number;
    readonly createdCodes: readonly string[];
    readonly message: string;
  }>
> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/connections/${encodeURIComponent(connectionId)}/auto-drafts`,
    {
      method: "POST",
      body: JSON.stringify({
        maxModels,
        ...(searchQuery?.trim() ? { searchQuery: searchQuery.trim() } : {}),
      }),
    },
    60000,
  );
}

export async function apiConnectGetCatalogModel(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  groupKey: string,
): Promise<ApiCallResult<CatalogModelOverride | null>> {
  const params = new URLSearchParams({ connectionId, groupKey });
  const res = await requestGateway<{ readonly model: CatalogModelOverride | null }>(
    gatewayUrl,
    token,
    `/api/v1/connect/catalog/model?${params.toString()}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.model ?? null };
}

export async function apiConnectSaveCatalogModel(
  gatewayUrl: string,
  token: string,
  input: SaveCatalogModelInput,
): Promise<ApiCallResult<{ readonly saved: boolean; readonly queuedOutbox: boolean; readonly updatedAt: string }>> {
  return requestGateway(gatewayUrl, token, "/api/v1/connect/catalog/model", {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

export async function apiConnectListCategories(
  gatewayUrl: string,
  token: string,
  connectionId: string,
): Promise<ApiCallResult<readonly CatalogCategoryNode[]>> {
  const params = new URLSearchParams({ connectionId });
  const res = await requestGateway<{ readonly categories: readonly CatalogCategoryNode[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/catalog/categories?${params.toString()}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.categories ?? [] };
}

export async function apiConnectSaveCategory(
  gatewayUrl: string,
  token: string,
  input: SaveCatalogCategoryInput,
): Promise<ApiCallResult<CatalogCategoryNode>> {
  const res = await requestGateway<{ readonly category: CatalogCategoryNode }>(
    gatewayUrl,
    token,
    "/api/v1/connect/catalog/categories",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.category) {
    return { ok: false, errorMessage: res.errorMessage ?? "Kategori kaydedilemedi." };
  }
  return { ok: true, data: res.data.category };
}

export async function apiConnectSuggestCategories(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  title: string,
  color: string,
  description?: string,
  filterValues?: readonly string[],
): Promise<ApiCallResult<readonly { readonly categoryId: string; readonly name: string; readonly fullPath: string; readonly score: number; readonly reason: string }[]>> {
  const res = await requestGateway<{
    readonly suggestions: readonly {
      readonly categoryId: string;
      readonly name: string;
      readonly fullPath: string;
      readonly score: number;
      readonly reason: string;
    }[];
  }>(gatewayUrl, token, "/api/v1/connect/catalog/suggest-categories", {
    method: "POST",
    body: JSON.stringify({
      connectionId,
      title,
      color,
      ...(description ? { description } : {}),
      ...(filterValues && filterValues.length > 0 ? { filterValues } : {}),
    }),
  });
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.suggestions ?? [] };
}

export async function apiConnectSuggestDescription(
  gatewayUrl: string,
  token: string,
  payload: {
    readonly title: string;
    readonly modelCode?: string;
    readonly color?: string;
    readonly desi?: number;
    readonly categories?: readonly string[];
    readonly filters?: ReadonlyArray<{ readonly groupName: string; readonly value: string }>;
    readonly existingDescription?: string;
  },
): Promise<ApiCallResult<{ readonly descriptionHtml: string; readonly provider: string }>> {
  const res = await requestGateway<{ readonly descriptionHtml: string; readonly provider: string }>(
    gatewayUrl,
    token,
    "/api/v1/connect/catalog/suggest-description",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok || !res.data) return { ok: false, errorMessage: res.errorMessage ?? "AI açıklaması oluşturulamadı." };
  return { ok: true, data: res.data };
}

export async function apiConnectListProducts(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  q: string,
  onlyInStock: boolean,
): Promise<ApiCallResult<{ readonly items: readonly ErpSkuStateRow[]; readonly total: number }>> {
  const params = new URLSearchParams({
    connectionId,
    limit: "150",
    offset: "0",
  });
  if (q.trim()) params.set("q", q.trim());
  if (onlyInStock) params.set("onlyInStock", "1");
  return requestGateway(gatewayUrl, token, `/api/v1/connect/products?${params.toString()}`, {
    method: "GET",
  });
}

export async function apiConnectFetchLastMovements(
  gatewayUrl: string,
  token: string,
  input: FetchLastMovementsInput,
): Promise<ApiCallResult<readonly VariantLastMovementInfo[]>> {
  const res = await requestGateway<{ readonly movements: readonly VariantLastMovementInfo[] }>(
    gatewayUrl,
    token,
    "/api/v1/connect/models/last-movements",
    { method: "POST", body: JSON.stringify(input) },
    25000,
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.movements ?? [] };
}

export async function apiConnectLookupBarcode(
  gatewayUrl: string,
  token: string,
  barcode: string,
  connectionId?: string,
): Promise<ApiCallResult<readonly ErpSkuStateRow[]>> {
  const qs = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  const res = await requestGateway<{ readonly matches: readonly ErpSkuStateRow[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/barcode/${encodeURIComponent(barcode.trim())}${qs}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.matches ?? [] };
}

export async function apiConnectListLogs(
  gatewayUrl: string,
  token: string,
  connectionId?: string,
): Promise<ApiCallResult<readonly ErpSyncLogRow[]>> {
  const qs = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  const res = await requestGateway<{ readonly logs: readonly ErpSyncLogRow[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/logs${qs}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.logs ?? [] };
}

export async function apiConnectListErrors(
  gatewayUrl: string,
  token: string,
  connectionId?: string,
): Promise<ApiCallResult<readonly ErpSyncErrorRow[]>> {
  const qs = connectionId ? `?connectionId=${encodeURIComponent(connectionId)}` : "";
  const res = await requestGateway<{ readonly errors: readonly ErpSyncErrorRow[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/errors${qs}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.errors ?? [] };
}

export async function apiConnectDrainOutbox(
  gatewayUrl: string,
  token: string,
  connectionId: string,
  maxBarcodes = 20,
): Promise<ApiCallResult<OutboxDrainResult>> {
  return requestGateway<OutboxDrainResult>(gatewayUrl, token, "/api/v1/connect/outbox/drain", {
    method: "POST",
    body: JSON.stringify({ connectionId, maxBarcodes }),
  });
}

export async function apiConnectClearOutbox(
  gatewayUrl: string,
  token: string,
  connectionId: string,
): Promise<ApiCallResult<OutboxClearResult>> {
  return requestGateway<OutboxClearResult>(gatewayUrl, token, "/api/v1/connect/outbox/clear", {
    method: "POST",
    body: JSON.stringify({ connectionId }),
  });
}

export async function apiConnectListStorefronts(
  gatewayUrl: string,
  token: string,
  erpConnectionId?: string,
): Promise<ApiCallResult<readonly StorefrontConnectionSummary[]>> {
  const qs = erpConnectionId ? `?erpConnectionId=${encodeURIComponent(erpConnectionId)}` : "";
  const res = await requestGateway<{ readonly storefronts: readonly StorefrontConnectionSummary[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts${qs}`,
    { method: "GET" },
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.storefronts ?? [] };
}

export async function apiConnectSaveStorefront(
  gatewayUrl: string,
  token: string,
  input: SaveStorefrontConnectionInput,
): Promise<ApiCallResult<StorefrontConnectionSummary>> {
  const res = await requestGateway<{ readonly storefront: StorefrontConnectionSummary }>(
    gatewayUrl,
    token,
    "/api/v1/connect/storefronts",
    { method: "POST", body: JSON.stringify(input) },
  );
  if (!res.ok || !res.data?.storefront) {
    return { ok: false, errorMessage: res.errorMessage ?? "Mağaza bağlantısı kaydedilemedi." };
  }
  return { ok: true, data: res.data.storefront };
}

export async function apiConnectDeleteStorefront(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<ApiCallResult<{ readonly deleted: boolean }>> {
  return requestGateway(gatewayUrl, token, `/api/v1/connect/storefronts/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export async function apiConnectTestStorefront(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<
  ApiCallResult<{
    readonly totalProducts: number;
    readonly customerGroups: readonly StorefrontCustomerGroup[];
    readonly message: string;
  }>
> {
  return requestGateway(gatewayUrl, token, `/api/v1/connect/storefronts/${encodeURIComponent(id)}/test`, {
    method: "POST",
  });
}

export async function apiConnectPullStorefrontCategories(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<ApiCallResult<StorefrontPullCategoriesResult>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/pull-categories`,
    { method: "POST" },
    45000,
  );
}

export async function apiConnectPullStorefrontProducts(
  gatewayUrl: string,
  token: string,
  id: string,
  startPage: number,
  maxPages = 4,
): Promise<ApiCallResult<StorefrontPullProductsResult>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/pull-products`,
    {
      method: "POST",
      body: JSON.stringify({ startPage, maxPages }),
    },
    60000,
  );
}

export interface StorefrontSlugCheckResult {
  readonly normalizedSlug: string;
  readonly formatValid: boolean;
  readonly available: boolean;
  readonly checkedLive: boolean;
  readonly conflictTitle?: string;
  readonly conflictCode?: string;
  readonly conflictProductId?: string;
  readonly suggestedSlug?: string;
  readonly message: string;
}

export async function apiConnectCheckStorefrontSlug(
  gatewayUrl: string,
  token: string,
  storefrontId: string,
  slug: string,
  currentGroupKey?: string,
  currentExternalProductId?: string,
): Promise<ApiCallResult<StorefrontSlugCheckResult>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(storefrontId)}/check-slug`,
    {
      method: "POST",
      body: JSON.stringify({
        slug,
        ...(currentGroupKey ? { currentGroupKey } : {}),
        ...(currentExternalProductId ? { currentExternalProductId } : {}),
      }),
    },
    20000,
  );
}

export async function apiConnectSetStorefrontDealerGroup(
  gatewayUrl: string,
  token: string,
  id: string,
  defaultDealerGroupId: string,
): Promise<ApiCallResult<{ readonly storefront: StorefrontConnectionSummary | null }>> {
  return requestGateway(gatewayUrl, token, `/api/v1/connect/storefronts/${encodeURIComponent(id)}/dealer-group`, {
    method: "PATCH",
    body: JSON.stringify({ defaultDealerGroupId }),
  });
}

export async function apiConnectSetStorefrontDefaultCategory(
  gatewayUrl: string,
  token: string,
  id: string,
  defaultCategoryId: string,
): Promise<ApiCallResult<{ readonly storefront: StorefrontConnectionSummary | null }>> {
  return requestGateway(gatewayUrl, token, `/api/v1/connect/storefronts/${encodeURIComponent(id)}/default-category`, {
    method: "PATCH",
    body: JSON.stringify({ defaultCategoryId }),
  });
}

export async function apiConnectUpdateStorefrontRestV1(
  gatewayUrl: string,
  token: string,
  id: string,
  restV1Username: string,
  restV1Password: string,
): Promise<
  ApiCallResult<{
    readonly storefront: StorefrontConnectionSummary | null;
    readonly message: string;
  }>
> {
  return requestGateway(gatewayUrl, token, `/api/v1/connect/storefronts/${encodeURIComponent(id)}/rest-v1`, {
    method: "PATCH",
    body: JSON.stringify({ restV1Username, restV1Password }),
  });
}

export async function apiConnectGetLiveStorefrontProduct(
  gatewayUrl: string,
  token: string,
  id: string,
  externalProductId: string,
  resolveHint?: {
    readonly connectionId?: string;
    readonly groupKey: string;
    readonly productCode: string;
    readonly colorCode: string;
  },
): Promise<ApiCallResult<StorefrontLiveProductDetail>> {
  const targetId = externalProductId.trim() || "resolve";
  const params = new URLSearchParams();
  if (targetId === "resolve" && resolveHint) {
    if (resolveHint.connectionId) params.set("connectionId", resolveHint.connectionId);
    if (resolveHint.groupKey) params.set("groupKey", resolveHint.groupKey);
    if (resolveHint.productCode) params.set("productCode", resolveHint.productCode);
    if (resolveHint.colorCode) params.set("colorCode", resolveHint.colorCode);
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/live-product/${encodeURIComponent(targetId)}${qs}`,
    { method: "GET" },
    25000,
  );
}

export async function apiConnectSearchStorefrontProducts(
  gatewayUrl: string,
  token: string,
  id: string,
  q: string,
  mode: "prefix" | "search" = "search",
): Promise<ApiCallResult<readonly StorefrontRelatedProduct[]>> {
  const params = new URLSearchParams({ q: q.trim(), mode });
  const res = await requestGateway<{ readonly products: readonly StorefrontRelatedProduct[] }>(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/search-products?${params.toString()}`,
    { method: "GET" },
    20000,
  );
  if (!res.ok) return { ok: false, errorMessage: res.errorMessage };
  return { ok: true, data: res.data?.products ?? [] };
}

export async function apiConnectPushStorefrontModel(
  gatewayUrl: string,
  token: string,
  id: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey: string;
    readonly flags: {
      readonly pushActive?: boolean;
      readonly pushImages?: boolean;
      readonly pushCategories?: boolean;
      readonly pushStockPrices?: boolean;
      readonly pushDealerPrice?: boolean;
      readonly pushRelated?: boolean;
      readonly crossRelate?: boolean;
      readonly pushFilters?: boolean;
    };
    readonly filterAssignments?: readonly (StorefrontAssignedFilter & {
      readonly inputType?: "multi" | "single" | "decimal";
    })[];
    readonly images?: readonly CatalogImageItem[];
  },
): Promise<ApiCallResult<StorefrontPushModelResult>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/push-model`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    90000,
  );
}

export async function apiConnectRepairStorefrontVariants(
  gatewayUrl: string,
  token: string,
  id: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey?: string;
    readonly mode: "preview" | "apply" | "rollback";
    readonly checkTypes?: readonly VariantRepairCheckType[];
    readonly approvedChanges?: readonly VariantRepairApprovalSnapshot[];
    readonly batchId?: string;
    readonly snapshotIds?: readonly string[];
    readonly offset?: number;
    readonly limit?: number;
  },
): Promise<ApiCallResult<StorefrontRepairVariantsResult>> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/repair-variants`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    120000,
  );
}

export async function apiConnectToggleStorefrontDealer(
  gatewayUrl: string,
  token: string,
  id: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey: string;
    readonly dealerActive: boolean;
    readonly dealerPriceMinor?: number;
    readonly dealerGroupId?: string;
  },
): Promise<
  ApiCallResult<{
    readonly dealerActive: boolean;
    readonly externalProductId: string;
    readonly message: string;
  }>
> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/toggle-dealer`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    25000,
  );
}

export async function apiConnectToggleStorefrontActive(
  gatewayUrl: string,
  token: string,
  id: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey: string;
    readonly isPublished: boolean;
  },
): Promise<
  ApiCallResult<{
    readonly isPublished: boolean;
    readonly externalProductId: string;
    readonly message: string;
  }>
> {
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/connect/storefronts/${encodeURIComponent(id)}/toggle-active`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    25000,
  );
}

export async function apiConnectToggleMarketplaceActive(
  gatewayUrl: string,
  token: string,
  payload: {
    readonly connectionId: string;
    readonly groupKey: string;
    readonly marketplaceActive: boolean;
  },
): Promise<ApiCallResult<MarketplaceToggleActiveResponse>> {
  return requestGateway<MarketplaceToggleActiveResponse>(
    gatewayUrl,
    token,
    "/api/v1/connect/marketplace/toggle-active",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    45000,
  );
}

export async function apiPlatformListTenants(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly PlatformTenantSummary[]>> {
  return requestGateway<readonly PlatformTenantSummary[]>(gatewayUrl, token, "/api/v1/platform/tenants");
}

export async function apiPlatformCreateTenant(
  gatewayUrl: string,
  token: string,
  payload: CreatePlatformTenantInput,
): Promise<ApiCallResult<PlatformTenantSummary>> {
  return requestGateway<PlatformTenantSummary>(
    gatewayUrl,
    token,
    "/api/v1/platform/tenants",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    20000,
  );
}

export async function apiPlatformUpdateTenant(
  gatewayUrl: string,
  token: string,
  tenantId: string,
  payload: UpdatePlatformTenantInput,
): Promise<ApiCallResult<PlatformTenantSummary>> {
  return requestGateway<PlatformTenantSummary>(
    gatewayUrl,
    token,
    `/api/v1/platform/tenants/${encodeURIComponent(tenantId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(payload),
    },
    20000,
  );
}

// ---------- ORDERS HUB API ----------

export async function apiOrdersListChannels(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<readonly OrderChannelConnectionSummary[]>> {
  return requestGateway<readonly OrderChannelConnectionSummary[]>(gatewayUrl, token, "/api/v1/orders/channels");
}

export interface N11AutoApproveSetting {
  readonly enabled: boolean;
  readonly excludeWeekends: boolean;
  readonly isWeekdayNow: boolean;
}

export async function apiOrdersGetN11AutoApprove(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<N11AutoApproveSetting>> {
  return requestGateway<N11AutoApproveSetting>(gatewayUrl, token, "/api/v1/orders/settings/n11-auto-approve");
}

export async function apiOrdersSetN11AutoApprove(
  gatewayUrl: string,
  token: string,
  enabled: boolean,
): Promise<ApiCallResult<N11AutoApproveSetting>> {
  return requestGateway<N11AutoApproveSetting>(
    gatewayUrl,
    token,
    "/api/v1/orders/settings/n11-auto-approve",
    { method: "PUT", body: JSON.stringify({ enabled }) },
    15000,
  );
}

export interface MarketplaceToggleSetting {
  readonly enabled: boolean;
}

export async function apiConnectGetMarketplaceToggleSetting(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<MarketplaceToggleSetting>> {
  return requestGateway<MarketplaceToggleSetting>(gatewayUrl, token, "/api/v1/connect/settings/marketplace-toggle");
}

export async function apiConnectSetMarketplaceToggleSetting(
  gatewayUrl: string,
  token: string,
  enabled: boolean,
): Promise<ApiCallResult<MarketplaceToggleSetting>> {
  return requestGateway<MarketplaceToggleSetting>(
    gatewayUrl,
    token,
    "/api/v1/connect/settings/marketplace-toggle",
    { method: "PUT", body: JSON.stringify({ enabled }) },
    15000,
  );
}

export async function apiOrdersSaveChannel(
  gatewayUrl: string,
  token: string,
  payload: SaveOrderChannelConnectionInput,
): Promise<ApiCallResult<{ readonly id: string }>> {
  return requestGateway<{ readonly id: string }>(
    gatewayUrl,
    token,
    "/api/v1/orders/channels",
    { method: "POST", body: JSON.stringify(payload) },
    20000,
  );
}

export async function apiOrdersDeleteChannel(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<ApiCallResult<{ readonly deleted: boolean }>> {
  return requestGateway<{ readonly deleted: boolean }>(
    gatewayUrl,
    token,
    `/api/v1/orders/channels/${encodeURIComponent(id)}`,
    { method: "DELETE" },
    15000,
  );
}

export async function apiOrdersTestChannel(
  gatewayUrl: string,
  token: string,
  id: string,
): Promise<ApiCallResult<{ readonly ok: boolean; readonly message: string }>> {
  return requestGateway<{ readonly ok: boolean; readonly message: string }>(
    gatewayUrl,
    token,
    `/api/v1/orders/channels/${encodeURIComponent(id)}/test`,
    { method: "POST" },
    25000,
  );
}

export async function apiOrdersFetchReport(
  gatewayUrl: string,
  token: string,
  tab: OrderBoardTab,
  q = "",
  refresh = false,
): Promise<ApiCallResult<OrdersReportResponse>> {
  const params = new URLSearchParams({ tab });
  if (q.trim()) params.set("q", q.trim());
  if (refresh) params.set("refresh", "1");
  return requestGateway<OrdersReportResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/report?${params.toString()}`,
    { method: "GET" },
    30000,
  );
}

export async function apiOrdersFetchAll(
  gatewayUrl: string,
  token: string,
  days = 30,
  q = "",
  refresh = false,
): Promise<ApiCallResult<AllOrdersResponse>> {
  const params = new URLSearchParams({ days: String(days) });
  if (q.trim()) params.set("q", q.trim());
  if (refresh) params.set("refresh", "1");
  return requestGateway<AllOrdersResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/all-orders?${params.toString()}`,
    { method: "GET" },
    45000,
  );
}

export interface OrderPackageRequestTarget {
  readonly orderCode: string;
  readonly packageKey?: string | undefined;
  readonly rawOrderCode?: string | undefined;
  readonly channelId?: string | undefined;
  readonly shipmentPackageId?: string | undefined;
  readonly trackingNumber?: string | undefined;
}

function buildOrderTargetParams(target: string | OrderPackageRequestTarget): URLSearchParams {
  const params = new URLSearchParams();
  if (typeof target === "string") {
    params.set("order", target);
    return params;
  }
  if (target.orderCode) params.set("order", target.orderCode);
  if (target.packageKey) params.set("packageKey", target.packageKey);
  if (target.channelId) params.set("channelId", target.channelId);
  if (target.shipmentPackageId) params.set("shipmentPackageId", target.shipmentPackageId);
  if (target.trackingNumber) params.set("trackingNumber", target.trackingNumber);
  return params;
}

export async function apiOrdersFetchDetail(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<OrderDetailResponse>> {
  const params = buildOrderTargetParams(target);
  return requestGateway<OrderDetailResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/detail?${params.toString()}`,
    { method: "GET" },
    20000,
  );
}

export async function apiOrdersCheckLabelVersion(
  gatewayUrl: string, token: string, packageKey: string, version: string,
): Promise<ApiCallResult<{ readonly valid: boolean }>> {
  return requestGateway(gatewayUrl, token, "/api/v1/orders/cargo-label/check-version",
    { method: "POST", body: JSON.stringify({ packageKey, version }) }, 10000);
}

export async function apiOrdersFetchCargoLabel(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
  refresh = false,
): Promise<ApiCallResult<CargoLabelResponse>> {
  const params = buildOrderTargetParams(target);
  if (refresh) params.set("refresh", "1");
  return requestGateway<CargoLabelResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/cargo-label?${params.toString()}`,
    { method: "GET" },
    25000,
  );
}

export interface LabelPrintStatus {
  readonly packageKey: string;
  readonly printedBy: string;
  readonly printedAt: string;
  readonly printCount: number;
}

export async function apiOrdersLabelPrintStatus(
  gatewayUrl: string, token: string, packageKeys: readonly string[],
): Promise<ApiCallResult<LabelPrintStatus[]>> {
  return requestGateway(gatewayUrl, token, "/api/v1/orders/cargo-label/print-status",
    { method: "POST", body: JSON.stringify({ packageKeys }) }, 10000);
}

export async function apiOrdersMarkLabelPrinted(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<{ readonly orderCode: string; readonly packageKey?: string; readonly printed: boolean; readonly printCount?: number }>> {
  const payload =
    typeof target === "string"
      ? { orderCode: target }
      : {
          orderCode: target.orderCode,
          ...(target.packageKey ? { packageKey: target.packageKey } : {}),
          ...(target.rawOrderCode ? { rawOrderCode: target.rawOrderCode } : {}),
          ...(target.channelId ? { channelId: target.channelId } : {}),
          ...(target.shipmentPackageId ? { shipmentPackageId: target.shipmentPackageId } : {}),
          ...(target.trackingNumber ? { trackingNumber: target.trackingNumber } : {}),
        };
  return requestGateway(
    gatewayUrl,
    token,
    "/api/v1/orders/cargo-label/mark-printed",
    { method: "POST", body: JSON.stringify(payload) },
    15000,
  );
}

export async function apiOrdersUnmarkLabelPrinted(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<{ readonly orderCode: string; readonly packageKey?: string; readonly printed: boolean }>> {
  const params = buildOrderTargetParams(target);
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/orders/cargo-label/mark-printed?${params.toString()}`,
    { method: "DELETE" },
    15000,
  );
}

export async function apiOrdersSaveLabelMargin(
  gatewayUrl: string,
  token: string,
  payload: { readonly carrierKey: string; readonly offsetXMm: number; readonly offsetYMm: number; readonly scalePct: number },
): Promise<ApiCallResult<{ readonly carrierKey: string; readonly offsetXMm: number; readonly offsetYMm: number; readonly scalePct: number }>> {
  return requestGateway(
    gatewayUrl,
    token,
    "/api/v1/orders/cargo-label/margin",
    { method: "PUT", body: JSON.stringify(payload) },
    15000,
  );
}

export async function apiOrdersCargoQuery(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<CargoQueryTraceResponse>> {
  const params = buildOrderTargetParams(target);
  return requestGateway<CargoQueryTraceResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/cargo-query?${params.toString()}`,
    { method: "GET" },
    25000,
  );
}

export async function apiOrdersFetchPicklist(
  gatewayUrl: string,
  token: string,
  scope: "normal" | "bayi",
  includeAll = false,
  cursor?: string,
): Promise<ApiCallResult<PicklistResponse>> {
  const cursorQuery = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
  return requestGateway<PicklistResponse>(
    gatewayUrl,
    token,
    `/api/v1/orders/picklist?scope=${scope}&all=${includeAll ? "1" : "0"}${cursorQuery}`,
    { method: "GET" },
    30000,
  );
}

export async function apiOrdersMarkPicklistPrinted(
  gatewayUrl: string,
  token: string,
  orderCodes: readonly string[],
  scope: "normal" | "bayi",
  packageKeys?: readonly string[],
): Promise<ApiCallResult<{ readonly markedCount: number }>> {
  return requestGateway(
    gatewayUrl,
    token,
    "/api/v1/orders/picklist/mark-printed",
    {
      method: "POST",
      body: JSON.stringify({
        orderCodes,
        ...(packageKeys && packageKeys.length > 0 ? { packageKeys } : {}),
        scope,
      }),
    },
    15000,
  );
}

export async function apiOrdersUnmarkPicklistPrinted(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<{ readonly orderCode: string; readonly packageKey?: string; readonly printed: boolean }>> {
  const params = buildOrderTargetParams(target);
  return requestGateway(
    gatewayUrl,
    token,
    `/api/v1/orders/picklist/mark-printed?${params.toString()}`,
    { method: "DELETE" },
    15000,
  );
}

export async function apiOrdersRecalcPicklist(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<{ readonly resetCount: number }>> {
  return requestGateway(gatewayUrl, token, "/api/v1/orders/picklist/recalc", { method: "POST" }, 15000);
}

export async function apiOrdersAckCancellation(
  gatewayUrl: string,
  token: string,
  target: string | OrderPackageRequestTarget,
): Promise<ApiCallResult<{ readonly orderCode: string; readonly packageKey?: string; readonly acknowledged: boolean; readonly acknowledgedBy?: string }>> {
  const payload =
    typeof target === "string"
      ? { orderCode: target }
      : { orderCode: target.orderCode, ...(target.packageKey ? { packageKey: target.packageKey } : {}) };
  return requestGateway(
    gatewayUrl,
    token,
    "/api/v1/orders/cancellations/ack",
    { method: "POST", body: JSON.stringify(payload) },
    15000,
  );
}

export async function apiOrdersDeleteCancellation(
  gatewayUrl: string,
  token: string,
  payload: { readonly orderCode?: string; readonly packageKey?: string; readonly all?: boolean },
): Promise<ApiCallResult<{ readonly deleted?: boolean; readonly deletedAll?: boolean }>> {
  return requestGateway(
    gatewayUrl,
    token,
    "/api/v1/orders/cancellations/delete",
    { method: "POST", body: JSON.stringify(payload) },
    15000,
  );
}

// ---------- HR HUB API (İnsan Kaynakları) ----------

export async function apiHrListEmployees(
  gatewayUrl: string,
  token: string,
  filters?: { readonly status?: "all" | "active" | "terminated"; readonly search?: string },
): Promise<ApiCallResult<HrEmployeeListResponse>> {
  const params = new URLSearchParams();
  if (filters?.status && filters.status !== "all") params.set("status", filters.status);
  if (filters?.search) params.set("search", filters.search);
  const qs = params.toString();
  return requestGateway<HrEmployeeListResponse>(
    gatewayUrl,
    token,
    `/api/v1/hr/employees${qs ? `?${qs}` : ""}`,
    { method: "GET" },
    15000,
  );
}

export async function apiHrCreateEmployee(
  gatewayUrl: string,
  token: string,
  payload: CreateHrEmployeeInput,
): Promise<ApiCallResult<HrEmployeeListItem>> {
  return requestGateway<HrEmployeeListItem>(
    gatewayUrl,
    token,
    "/api/v1/hr/employees",
    { method: "POST", body: JSON.stringify(payload) },
    15000,
  );
}

export async function apiHrUpdateEmployee(
  gatewayUrl: string,
  token: string,
  employeeId: string,
  payload: UpdateHrEmployeeInput,
): Promise<ApiCallResult<HrEmployeeListItem>> {
  return requestGateway<HrEmployeeListItem>(
    gatewayUrl,
    token,
    `/api/v1/hr/employees/${encodeURIComponent(employeeId)}`,
    { method: "PATCH", body: JSON.stringify(payload) },
    15000,
  );
}

export async function apiHrDeleteEmployee(
  gatewayUrl: string,
  token: string,
  employeeId: string,
): Promise<ApiCallResult<{ readonly id: string; readonly deleted: boolean }>> {
  return requestGateway<{ readonly id: string; readonly deleted: boolean }>(
    gatewayUrl,
    token,
    `/api/v1/hr/employees/${encodeURIComponent(employeeId)}`,
    { method: "DELETE" },
    15000,
  );
}

export async function apiHrRevealEmployee(
  gatewayUrl: string,
  token: string,
  employeeId: string,
  scope: HrRevealScope = "salary",
): Promise<ApiCallResult<HrEmployeeRevealResponse>> {
  return requestGateway<HrEmployeeRevealResponse>(
    gatewayUrl,
    token,
    `/api/v1/hr/employees/${encodeURIComponent(employeeId)}/reveal?scope=${encodeURIComponent(scope)}`,
    { method: "GET" },
    15000,
  );
}

export async function apiWarehouseHealth(
  gatewayUrl: string,
  token: string,
): Promise<ApiCallResult<WarehouseHealthResponse>> {
  return requestGateway<WarehouseHealthResponse>(
    gatewayUrl,
    token,
    "/api/v1/warehouse/health",
    { method: "GET" },
    15000,
  );
}

export async function apiWarehouseOverview(
  gatewayUrl: string,
  token: string,
  forceRefresh = false,
): Promise<ApiCallResult<WarehouseOverviewResponse>> {
  const qs = forceRefresh ? "?refresh=1" : "";
  return requestGateway<WarehouseOverviewResponse>(
    gatewayUrl,
    token,
    `/api/v1/warehouse/overview${qs}`,
    { method: "GET" },
    25000,
  );
}

export interface WarehouseLookupCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly isNetworkError?: boolean | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehouseLookupResponse | undefined;
}

export async function apiWarehouseLookup(
  gatewayUrl: string,
  token: string,
  input: {
    readonly code: string;
    readonly channelId?: string | undefined;
    readonly forceRefresh?: boolean | undefined;
  },
): Promise<WarehouseLookupCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, isNetworkError: true, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  const params = new URLSearchParams({ code: input.code });
  if (input.channelId) params.set("channelId", input.channelId);
  if (input.forceRefresh) params.set("refresh", "1");

  try {
    const res = await fetch(`${base}/api/v1/warehouse/lookup?${params.toString()}`, {
      method: "GET",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(25000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehouseLookupResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
        data: json?.data,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, isNetworkError: true, errorMessage: "Depo sorgusu zaman aşımına uğradı." };
    }
    return { ok: false, isNetworkError: true, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}

export interface WarehousePackCompleteCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly isNetworkError?: boolean | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehousePackCompleteResponse | undefined;
}

export async function apiWarehousePackComplete(
  gatewayUrl: string,
  token: string,
  payload: WarehousePackCompleteRequestInput,
): Promise<WarehousePackCompleteCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, isNetworkError: true, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  try {
    const res = await fetch(`${base}/api/v1/warehouse/pack-complete`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehousePackCompleteResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
        data: json?.data,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return {
        ok: false,
        isNetworkError: true,
        errorMessage: "Paketleme isteği zaman aşımına uğradı. Sunucu durumu kontrol ediliyor.",
      };
    }
    return {
      ok: false,
      isNetworkError: true,
      errorMessage: "Bağlantı koptu veya sunucuya ulaşılamadı. Sunucu durumu kontrol ediliyor.",
    };
  }
}

export interface WarehouseScanErrorCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehouseScanErrorResponse | undefined;
}

export async function apiWarehouseScanError(
  gatewayUrl: string,
  token: string,
  payload: WarehouseScanErrorRequestInput,
): Promise<WarehouseScanErrorCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  try {
    const res = await fetch(`${base}/api/v1/warehouse/scan-error`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehouseScanErrorResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch {
    return { ok: false, errorMessage: "Hatalı okutma kaydı sunucuya iletilemedi." };
  }
}

export interface WarehouseTsoftRetryCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehouseTsoftRetryResponse | undefined;
}

export async function apiWarehouseTsoftRetry(
  gatewayUrl: string,
  token: string,
  packageKey: string,
): Promise<WarehouseTsoftRetryCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  try {
    const res = await fetch(`${base}/api/v1/warehouse/tsoft-retry`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ packageKey }),
      signal: AbortSignal.timeout(25000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehouseTsoftRetryResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, errorMessage: "T-Soft tekrar gönderim isteği zaman aşımına uğradı." };
    }
    return { ok: false, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}

export interface WarehouseTsoftSettingsCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehouseTsoftSettingsResponse | undefined;
}

export async function apiOrdersGetWarehouseTsoftStatus(
  gatewayUrl: string,
  token: string,
): Promise<WarehouseTsoftSettingsCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  try {
    const res = await fetch(`${base}/api/v1/orders/settings/warehouse-tsoft-status`, {
      method: "GET",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(20000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehouseTsoftSettingsResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, errorMessage: "T-Soft durum ayarları zaman aşımına uğradı." };
    }
    return { ok: false, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}

export interface WarehouseTsoftStatusUpdateCallResult {
  readonly ok: boolean;
  readonly httpStatus?: number | undefined;
  readonly errorCode?: string | undefined;
  readonly errorMessage?: string | undefined;
  readonly data?: WarehouseTsoftStatusUpdateResponse | undefined;
}

export async function apiOrdersSetWarehouseTsoftStatus(
  gatewayUrl: string,
  token: string,
  channelId: string,
  targetStatusId: string | null,
): Promise<WarehouseTsoftStatusUpdateCallResult> {
  const base = gatewayUrl.trim().replace(/\/$/, "");
  if (!base) {
    return { ok: false, errorMessage: "Cloudflare Gateway adresi tanımlı değil." };
  }
  try {
    const res = await fetch(`${base}/api/v1/orders/settings/warehouse-tsoft-status`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ channelId, targetStatusId }),
      signal: AbortSignal.timeout(20000),
    });
    const json = (await res.json().catch(() => null)) as ApiEnvelope<WarehouseTsoftStatusUpdateResponse> | null;
    if (!res.ok || !json?.ok) {
      return {
        ok: false,
        httpStatus: res.status,
        errorCode: json?.error?.code,
        errorMessage: json?.error?.message ?? `Sunucu hatası (HTTP ${res.status}).`,
      };
    }
    return { ok: true, httpStatus: res.status, data: json.data };
  } catch (err) {
    if (err instanceof DOMException && err.name === "TimeoutError") {
      return { ok: false, errorMessage: "T-Soft durum ayarı kaydedilirken zaman aşımı oluştu." };
    }
    return { ok: false, errorMessage: "Cloudflare Gateway sunucusuna ulaşılamadı." };
  }
}
