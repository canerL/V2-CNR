import {
  buildOrderPackageKey,
  type CargoLabelFallbackData,
  type CargoQueryStep,
  type OrderChannelProvider,
  type OrderLineItemDetail,
} from "@omni-commerce/shared-contracts";
import {
  getTsoftRestToken,
  isTsoftTokenInvalidError,
  refreshTsoftRestToken,
  type TsoftRestTokenContext,
  type TsoftRestTokenEntry,
} from "@omni-commerce/core-security";
import { maskSecretValue, unsealSecret } from "./crypto.js";
import { maskCarrierTraceUrl, summarizeCarrierResponse } from "./cargoQueryTrace.js";
import { testDhlMngConnection, testHepsijetConnection } from "./carrierLabels.js";

export interface ResolvedChannelConfig {
  readonly id: string;
  readonly provider: OrderChannelProvider;
  readonly label: string;
  readonly codePrefix: string;
  readonly badgeColor: string;
  readonly isEnabled: boolean;
  readonly source: "orders_hub" | "storefront_auto";
  readonly credentials: Record<string, string>;
  readonly maskedHint: string;
  readonly lastStatus: string | null;
  readonly lastMessage: string | null;
  readonly updatedAt: string;
}

export interface AdapterOrderLine {
  readonly productName: string;
  readonly barcode: string;
  readonly verifiedBarcode?: string;
  readonly sku: string;
  readonly variant: string;
  readonly qty: number;
}

export interface AdapterOrderRecord {
  readonly orderCode: string;
  readonly rawOrderCode: string;
  readonly channelId: string;
  readonly channelLabel: string;
  readonly channelProvider: OrderChannelProvider;
  readonly channelColor: string;
  readonly dateStr: string;
  readonly dateMs: number;
  readonly processStatus: string;
  readonly customerName: string;
  readonly customerSub: string;
  readonly addressSummary: string;
  readonly cityDistrict: string;
  readonly city?: string;
  readonly town?: string;
  readonly district?: string;
  readonly streetAddress?: string;
  readonly phone: string;
  readonly desi: number;
  readonly cargo: string;
  readonly trackingNumber: string;
  readonly secondaryTrackingNumber?: string;
  readonly shipmentPackageId: string;
  readonly isBayi: boolean;
  readonly isCancelled: boolean;
  readonly cancelReason?: string | undefined;
  readonly canPrintLabel: boolean;
  readonly labelBlockedReason: string;
  readonly totalPrice?: number;
  readonly currency?: string;
  readonly items: readonly AdapterOrderLine[];
}

export interface FetchChannelOrdersOptions {
  readonly tenantId?: string;
  readonly tokenCtx?: TsoftRestTokenContext;
  readonly includeAllStatuses?: boolean;
  readonly daysBack?: number;
  readonly forceRefresh?: boolean;
  readonly autoApproveN11Weekdays?: boolean;
  readonly nowMs?: number;
  readonly includeShippedOrderCodes?: ReadonlySet<string>;
  readonly includeShippedPackageKeys?: ReadonlySet<string>;
}

export interface FetchChannelOrdersResult {
  readonly orders: readonly AdapterOrderRecord[];
  readonly cancelled: readonly AdapterOrderRecord[];
  readonly warning?: string;
  readonly failed?: boolean;
  readonly cancellationCheckFailed?: boolean;
  readonly incomplete?: "limit" | "error";
}

function formatIncompleteWarning(channelLabel: string, incomplete: "limit" | "error"): string {
  return incomplete === "limit"
    ? `${channelLabel}: Sipariş sayısı sınırı aştı, liste eksik olabilir.`
    : `${channelLabel}: Siparişlerin bir kısmı alınamadı, liste eksik olabilir.`;
}

function combineWarnings(...parts: Array<string | undefined>): string | undefined {
  const unique: string[] = [];
  for (const part of parts) {
    const trimmed = part?.trim();
    if (trimmed && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique.length > 0 ? unique.join(" | ") : undefined;
}

function mergeIncomplete(
  a?: "limit" | "error",
  b?: "limit" | "error",
): "limit" | "error" | undefined {
  if (a === "error" || b === "error") return "error";
  if (a === "limit" || b === "limit") return "limit";
  return undefined;
}

const CANCEL_REASON_TR_MAP: Record<string, string> = {
  customer: "Müşteri iptali",
  buyer: "Müşteri iptali",
  musteri: "Müşteri iptali",
  merchant: "Satıcı iptali",
  seller: "Satıcı iptali",
  supplier: "Satıcı iptali",
  satici: "Satıcı iptali",
  finance: "Finans / Ödeme iptali",
  payment: "Finans / Ödeme iptali",
  bank: "Banka / Ödeme iptali",
  fraud: "Güvenlik / Ödeme iptali",
  hepsiburada: "Hepsiburada iptali",
  trendyol: "Trendyol iptali",
  n11: "N11 iptali",
  system: "Sistem / Pazaryeri iptali",
  platform: "Sistem / Pazaryeri iptali",
  marketplace: "Sistem / Pazaryeri iptali",
  admin: "Yönetici iptali",
  auto: "Otomatik iptal",
  automatic: "Otomatik iptal",
  backoffice: "Pazaryeri operasyon iptali",
  operation: "Operasyon iptali",
  operations: "Operasyon iptali",
  cargo: "Kargo kaynaklı iptal",
  carrier: "Kargo kaynaklı iptal",
  logistics: "Lojistik / Kargo iptali",
  shipping: "Kargo kaynaklı iptal",
  outofstock: "Stok tükendi",
  nostock: "Stok tükendi",
  stock: "Stok tükendi",
  customerrequest: "Müşteri talebi",
  buyerrequest: "Müşteri talebi",
  changedmind: "Müşteri vazgeçti",
  wrongaddress: "Hatalı adres",
  latedelivery: "Teslimat / kargo gecikmesi",
  delayedshipment: "Kargo gecikmesi",
  shipmentdelay: "Kargo gecikmesi",
  delay: "Gecikme",
  priceerror: "Fiyat hatası",
  wrongprice: "Fiyat hatası",
  duplicateorder: "Mükerrer sipariş",
  duplicate: "Mükerrer sipariş",
  paymentfailed: "Ödeme alınamadı",
  paymenterror: "Ödeme hatası",
  unpaid: "Ödeme yapılmadı",
  unsupplied: "Tedarik edilemedi",
  notsupplied: "Tedarik edilemedi",
  damaged: "Hasarlı ürün",
  defective: "Kusurlu ürün",
  wrongproduct: "Yanlış ürün",
  wrongitem: "Yanlış ürün",
  cancelled: "İptal edildi",
  canceled: "İptal edildi",
  other: "Diğer",
};

function translateSingleCancelToken(part: string): string {
  const trimmed = part.trim();
  if (!trimmed) return "";
  const key = trimmed
    .toLowerCase()
    .replace(/[\s_-]+/g, "")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c");
  return CANCEL_REASON_TR_MAP[key] ?? trimmed;
}

export function formatCancelReasonTr(rawText: string | null | undefined): string {
  if (!rawText) return "";
  const parts = rawText
    .split(/\s+—\s+/)
    .map((p) => translateSingleCancelToken(p))
    .filter(Boolean);
  return Array.from(new Set(parts)).join(" — ");
}

function combineCancelReason(by: string, reason: string): string {
  return formatCancelReasonTr([by, reason].filter(Boolean).join(" — "));
}

const DEFAULT_BADGE_COLORS: Record<OrderChannelProvider, string> = {
  tsoft_rest: "#10b981",
  trendyol: "#f59e0b",
  hepsiburada: "#ef4444",
  n11: "#8b5cf6",
  amazon: "#0ea5e9",
  dhl_mng: "#eab308",
  hepsijet: "#6366f1",
};

const DEFAULT_PREFIXES: Record<OrderChannelProvider, string> = {
  tsoft_rest: "",
  trendyol: "TY-",
  hepsiburada: "HB-",
  n11: "N11-",
  amazon: "AMZ-",
  dhl_mng: "",
  hepsijet: "",
};

const DEFAULT_PROVIDER_HOSTS: Record<string, string> = {
  trendyol: ["apigw", "trendyol", "com"].join("."),
  hepsiburada: ["oms-external", "hepsiburada", "com"].join("."),
  n11: ["api", "n11", "com"].join("."),
  amazon: ["sellingpartnerapi-eu", "amazon", "com"].join("."),
  amazon_lwa: ["api", "amazon", "com"].join("."),
};

function resolveProviderBaseUrl(provider: string, override?: string): string {
  const raw = (override || "").trim().replace(/\/+$/, "");
  if (raw) {
    return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  }
  const host = DEFAULT_PROVIDER_HOSTS[provider] || "";
  return host ? `https://${host}` : "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(",", ".").trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function formatIstanbulDate(ms: number, includeSeconds = false): string {
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  try {
    const fmt = new Intl.DateTimeFormat("tr-TR", {
      timeZone: "Europe/Istanbul",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      ...(includeSeconds ? { second: "2-digit" as const } : {}),
      hour12: false,
    });
    return fmt.format(new Date(ms)).replace(",", "");
  } catch {
    return new Date(ms).toISOString().slice(0, includeSeconds ? 19 : 16).replace("T", " ");
  }
}

const ISTANBUL_OFFSET_MS = 3 * 60 * 60 * 1000;

function parseFlexibleDateMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  const s = str(value);
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? n : n * 1000;
  }
  const normalized = s.includes("T") ? s : s.replace(" ", "T");
  const hasExplicitTz = /(Z|[+-]\d{2}:?\d{2})$/i.test(normalized);
  const candidate = !hasExplicitTz && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(normalized) ? `${normalized}+03:00` : normalized;
  const parsed = Date.parse(candidate);
  if (Number.isFinite(parsed)) return parsed;
  const fallback = Date.parse(s);
  return Number.isFinite(fallback) ? fallback : 0;
}

export function normalizeCarrierName(raw: string): string {
  const up = raw.toLocaleUpperCase("tr-TR").trim();
  if (!up) return "-";
  if (up.includes("HEPSİJET") || up.includes("HEPSIJET") || up.includes("HJ")) return "HepsiJet";
  if (up.includes("MNG") || up.includes("DHL")) return "DHL";
  if (up.includes("YURTİÇİ") || up.includes("YURTICI")) return "Yurtiçi";
  if (up.includes("ARAS")) return "Aras";
  if (up.includes("SÜRAT") || up.includes("SURAT")) return "Sürat";
  if (up.includes("PTT")) return "PTT";
  if (up.includes("KOLAY GELSİN") || up.includes("KOLAYGELSIN")) return "Kolay Gelsin";
  if (up.includes("TEX") || up.includes("TRENDYOL EXPRESS")) return "Trendyol Express";
  if (up.includes("ADRESE TESLİM") || up.includes("ADRESE TESLIM")) return "Adrese Teslim";
  return raw.trim();
}

function normalizeStoreBaseUrl(domain: string): string {
  const clean = domain.trim().replace(/\/+$/, "");
  if (!clean) return "";
  return /^https?:\/\//i.test(clean) ? clean : `https://${clean}`;
}

function encodeBasicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function buildMaskedHint(provider: OrderChannelProvider, creds: Record<string, string>): string {
  switch (provider) {
    case "trendyol":
      return `Satıcı: ${creds.supplierId || "-"} / Key: ${maskSecretValue(creds.apiKey || "")}`;
    case "hepsiburada":
      return `Merchant: ${creds.merchantId || "-"}`;
    case "n11":
      return `AppKey: ${maskSecretValue(creds.appKey || "")}`;
    case "amazon":
      return `Marketplace: ${creds.marketplaceId || "A33AVAJ2PDY3EV"}`;
    case "tsoft_rest":
      return `${creds.storeDomain || "-"} (${maskSecretValue(creds.username || "")})`;
    case "dhl_mng":
      return `Müşteri: ${maskSecretValue(creds.customerNumber || creds.username || "")}`;
    case "hepsijet":
      return `Kullanıcı: ${maskSecretValue(creds.username || "")}`;
  }
}

export async function loadTenantOrderChannels(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
): Promise<ResolvedChannelConfig[]> {
  const result: ResolvedChannelConfig[] = [];

  // 1) Auto-discover T-Soft storefronts configured in Connect ERP (read-only)
  try {
    const sfRows = await db
      .prepare(
        `SELECT id, label, store_domain, encrypted_credentials_json, customer_groups_json, is_enabled, last_sync_status, last_sync_message, updated_at
         FROM storefront_connections
         WHERE tenant_id = ? AND is_enabled = 1
         ORDER BY created_at ASC`,
      )
      .bind(tenantId)
      .all<{
        id: string;
        label: string;
        store_domain: string;
        encrypted_credentials_json: string;
        customer_groups_json?: string | null;
        is_enabled: number;
        last_sync_status: string | null;
        last_sync_message: string | null;
        updated_at: string;
      }>();

    for (const row of sfRows.results) {
      try {
        const parsed = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as {
          restV1Username?: string;
          restV1Password?: string;
        };
        if (parsed.restV1Username?.trim() && parsed.restV1Password?.trim()) {
          let dealerGroupCodes = "";
          try {
            const parsedGroups = JSON.parse(row.customer_groups_json || "[]") as
              | unknown[]
              | { groups?: Array<{ id?: string; code?: string }>; defaultDealerGroupId?: string };
            if (parsedGroups && !Array.isArray(parsedGroups)) {
              const defId = typeof parsedGroups.defaultDealerGroupId === "string" ? parsedGroups.defaultDealerGroupId.trim() : "";
              if (defId) {
                const tokens: string[] = [];
                if (/^\d+$/.test(defId)) {
                  tokens.push(`T${defId}`);
                }
                const groupList = Array.isArray(parsedGroups.groups) ? parsedGroups.groups : [];
                const matched = groupList.find((g) => String(g?.id ?? "").trim() === defId);
                const groupCode = typeof matched?.code === "string" ? matched.code.trim() : "";
                if (groupCode && !tokens.some((t) => t.toUpperCase() === groupCode.toUpperCase())) {
                  tokens.push(groupCode);
                }
                dealerGroupCodes = tokens.join(",");
              }
            }
          } catch {
            dealerGroupCodes = "";
          }
          const creds: Record<string, string> = {
            storeDomain: row.store_domain,
            username: parsed.restV1Username.trim(),
            password: parsed.restV1Password.trim(),
            ...(dealerGroupCodes ? { dealerGroupCodes } : {}),
          };
          result.push({
            id: `sf_${row.id}`,
            provider: "tsoft_rest",
            label: row.label ? `T-Soft (${row.label})` : "T-Soft",
            codePrefix: "",
            badgeColor: DEFAULT_BADGE_COLORS.tsoft_rest,
            isEnabled: row.is_enabled === 1,
            source: "storefront_auto",
            credentials: creds,
            maskedHint: buildMaskedHint("tsoft_rest", creds),
            lastStatus: row.last_sync_status,
            lastMessage: row.last_sync_message,
            updatedAt: row.updated_at,
          });
        }
      } catch {
        // Ignore decrypt error on unrelated storefront row
      }
    }
  } catch {
    // storefront_connections table may not exist yet on fresh tenant
  }

  // 2) Explicit Orders Hub connections (Trendyol, Hepsiburada, N11, Amazon, extra T-Soft, Carriers)
  const chRows = await db
    .prepare(
      `SELECT id, provider, label, code_prefix, badge_color, encrypted_credentials_json, is_enabled, last_status, last_message, updated_at
       FROM order_channel_connections
       WHERE tenant_id = ?
       ORDER BY created_at ASC`,
    )
    .bind(tenantId)
    .all<{
      id: string;
      provider: OrderChannelProvider;
      label: string;
      code_prefix: string;
      badge_color: string;
      encrypted_credentials_json: string;
      is_enabled: number;
      last_status: string | null;
      last_message: string | null;
      updated_at: string;
    }>();

  for (const row of chRows.results) {
    let creds: Record<string, string> = {};
    try {
      creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as Record<string, string>;
    } catch {
      creds = {};
    }
    result.push({
      id: row.id,
      provider: row.provider,
      label: row.label,
      codePrefix: row.code_prefix || DEFAULT_PREFIXES[row.provider],
      badgeColor: row.badge_color || DEFAULT_BADGE_COLORS[row.provider],
      isEnabled: row.is_enabled === 1,
      source: "orders_hub",
      credentials: creds,
      maskedHint: buildMaskedHint(row.provider, creds),
      lastStatus: row.last_status,
      lastMessage: row.last_message,
      updatedAt: row.updated_at,
    });
  }

  return result;
}

// ---------- T-SOFT REST V1 ADAPTER ----------

const CHANNEL_ORDERS_CACHE = new Map<string, { result: FetchChannelOrdersResult; expiresAt: number }>();
const CHANNEL_ORDERS_TTL_MS = 30 * 1000;

export async function tsoftRestLogin(
  tokenCtx: TsoftRestTokenContext,
  baseUrl: string,
  username: string,
  password: string,
  bypassCache = false,
): Promise<string> {
  const entry = await getTsoftRestToken(tokenCtx, {
    storeDomain: baseUrl,
    username,
    password,
    forceLogin: bypassCache,
  });
  return entry.token;
}

export async function tsoftRestPostWithAuth(
  tokenCtx: TsoftRestTokenContext,
  baseUrl: string,
  username: string,
  password: string,
  path: string,
  params: Record<string, string>,
  tokenState?: { entry: TsoftRestTokenEntry },
): Promise<{ ok: boolean; data: unknown[]; message: string; status: number }> {
  let entry =
    tokenState?.entry ??
    (await getTsoftRestToken(tokenCtx, {
      storeDomain: baseUrl,
      username,
      password,
    }));
  if (tokenState) tokenState.entry = entry;

  let res = await tsoftRestPost(baseUrl, path, entry.token, params);
  if (!res.ok && isTsoftTokenInvalidError({ status: res.status, message: res.message })) {
    const refreshed = await refreshTsoftRestToken(tokenCtx, {
      storeDomain: baseUrl,
      username,
      password,
      rejectedToken: entry.token,
      rejectedObtainedAtMs: entry.obtainedAtMs,
    });
    if (refreshed.refreshed) {
      entry = refreshed.entry;
      if (tokenState) tokenState.entry = entry;
      res = await tsoftRestPost(baseUrl, path, entry.token, params);
    }
  }
  return res;
}

export async function tsoftRestPost(
  baseUrl: string,
  path: string,
  token: string,
  params: Record<string, string>,
): Promise<{ ok: boolean; data: unknown[]; message: string; status: number }> {
  const form = new URLSearchParams();
  form.set("token", token);
  for (const [k, v] of Object.entries(params)) {
    form.set(k, v);
  }
  const res = await fetch(`${baseUrl}/rest1/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const json = asRecord(await res.json().catch(() => ({})));
  const rawMsg = json.message;
  const msgArr = Array.isArray(rawMsg) ? rawMsg : rawMsg ? [rawMsg] : [];
  const hasGni001 = msgArr.some((m) => str(asRecord(m).code).toUpperCase() === "GNI001");
  const message = msgArr
    .map((m) => {
      const r = asRecord(m);
      const code = str(r.code);
      const txt = Array.isArray(r.text) ? r.text.map((x) => str(x)).filter(Boolean).join(" ") : str(r.text);
      return [code, txt].filter(Boolean).join(": ");
    })
    .filter(Boolean)
    .join(" | ");
  const ok = res.ok && (json.success !== false || hasGni001);
  const data = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
  return { ok, data, message, status: res.status };
}

const TSOFT_STATUS_LABELS: Record<string, string> = {
  "1": "Yeni Sipariş",
  "2": "Onaylandı",
  "3": "Ürün Hazırlanıyor",
  "4": "İptal Edildi",
  "5": "Kargo Hazır",
  "6": "Kargoya Verildi",
  "7": "Ödeme Yapıldı",
  "8": "Teslim Edildi",
  "9": "İptal Edildi",
  "11": "Müşteri İptal",
};

export function isTsoftPendingStatus(statusId: string, statusText: string): boolean {
  if (statusId === "3" || statusId === "5" || statusId === "7" || statusId === "1" || statusId === "2") return true;
  const low = statusText.toLocaleLowerCase("tr-TR");
  return (
    low.includes("hazırlan") ||
    low.includes("hazirlan") ||
    low.includes("kargo hazır") ||
    low.includes("kargo hazir") ||
    low.includes("ödeme yapıldı") ||
    low.includes("odeme yapildi") ||
    low.includes("yeni sipariş") ||
    low.includes("onaylandı")
  );
}

function isTsoftCancelledStatus(statusId: string, statusText: string): boolean {
  if (statusId === "4" || statusId === "9" || statusId === "11") return true;
  return statusText.toLocaleLowerCase("tr-TR").includes("iptal");
}

function formatTsoftSqlDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} 00:00:00`;
}

function mapTsoftOrder(
  raw: Record<string, unknown>,
  channel: ResolvedChannelConfig,
  statusIdOverride: string,
  isCancelled: boolean,
): AdapterOrderRecord {
  const statusId = str(raw.OrderStatusId) || statusIdOverride;
  const rawCode = str(raw.OrderCode) || str(raw.OrderId);
  const orderCode = channel.codePrefix ? `${channel.codePrefix}${rawCode}` : rawCode;
  const dateMs = parseFlexibleDateMs(raw.OrderDateTimeStamp || raw.OrderDate || raw.UpdateDate);
  const statusText = str(raw.OrderStatus) || TSOFT_STATUS_LABELS[statusId] || "Ürün Hazırlanıyor";

  const delObj = asRecord(raw.DeliveryAddress);
  const invObj = asRecord(raw.InvoiceAddress);
  const custObj = asRecord(raw.Customer ?? raw.CustomerData);

  const deliveryName =
    str(raw.DeliveryName) ||
    str(delObj.Fullname) ||
    str(delObj.Name) ||
    `${str(delObj.FirstName)} ${str(delObj.LastName)}`.trim() ||
    str(raw.CustomerName);
  const customerName =
    str(raw.CustomerName) ||
    str(custObj.Name) ||
    `${str(custObj.FirstName)} ${str(custObj.LastName)}`.trim();
  const invoiceName =
    str(raw.InvoicePersonName) ||
    str(raw.InvoiceName) ||
    str(invObj.Fullname) ||
    str(invObj.Name) ||
    `${str(invObj.FirstName)} ${str(invObj.LastName)}`.trim();
  const companyName =
    str(raw.InvoiceCompanyName) ||
    str(raw.InvoiceCompany) ||
    str(invObj.Company) ||
    str(delObj.Company) ||
    str(raw.Company);
  const customerGroupCode = (
    str(raw.CustomerGroupCode) ||
    str(custObj.CustomerGroupCode) ||
    str(custObj.WsCustomerGroupCode)
  )
    .trim()
    .toUpperCase();
  const customerGroupId = (str(raw.CustomerGroupId) || str(custObj.CustomerGroupId)).trim();
  const derivedGroupCode =
    customerGroupCode || (/^\d+$/.test(customerGroupId) ? `T${customerGroupId}` : "");
  const configuredDealerGroups = (channel.credentials.dealerGroupCodes || "")
    .split(",")
    .map((entry) => entry.trim().toUpperCase())
    .filter(Boolean);
  const matchesDealerGroup = configuredDealerGroups.some((token) => {
    if (customerGroupCode && customerGroupCode === token) return true;
    if (derivedGroupCode && derivedGroupCode === token) return true;
    if (customerGroupId && customerGroupId.toUpperCase() === token) return true;
    const numericSuffix = /^T(\d+)$/.exec(token)?.[1];
    return Boolean(numericSuffix && customerGroupId === numericSuffix);
  });
  const groupName = [
    str(raw.CustomerGroupName),
    str(raw.CustomerGroup),
    str(custObj.CustomerGroupName),
    str(custObj.CustomerGroup),
    str(custObj.GroupName),
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleUpperCase("tr-TR");
  const rawCargoUpper = `${str(raw.Cargo)} ${str(raw.CargoService)}`.toLocaleUpperCase("tr-TR");
  const paymentUpper = [
    str(raw.PaymentTypeName),
    str(raw.PaymentType),
    str(raw.PaymentInfo),
    str(raw.OrderSource),
  ]
    .filter(Boolean)
    .join(" ")
    .toLocaleUpperCase("tr-TR");
  const isBayi =
    matchesDealerGroup ||
    groupName.includes("BAYİ") ||
    groupName.includes("BAYI") ||
    groupName.includes("TOPTAN") ||
    groupName.includes("B2B") ||
    rawCargoUpper.includes("BAYİ") ||
    rawCargoUpper.includes("BAYI") ||
    rawCargoUpper.includes("TOPTAN") ||
    rawCargoUpper.includes("B2B") ||
    rawCargoUpper.includes("ADRESE TESL") ||
    rawCargoUpper.includes("SEVKİYAT") ||
    rawCargoUpper.includes("SEVKIYAT") ||
    paymentUpper.includes("BAYİ") ||
    paymentUpper.includes("BAYI") ||
    paymentUpper.includes("CARİ") ||
    paymentUpper.includes("CARI") ||
    paymentUpper.includes("AÇIK HESAP") ||
    paymentUpper.includes("ACIK HESAP");

  const primaryName = isBayi && companyName ? companyName : deliveryName || customerName || invoiceName || "-";
  let customerSub = "";
  if (isBayi && customerName && customerName.toLowerCase() !== primaryName.toLowerCase()) {
    customerSub = `Üye: ${customerName}`;
  } else if (invoiceName && invoiceName.toLowerCase() !== primaryName.toLowerCase()) {
    customerSub = `Fatura: ${invoiceName}`;
  }

  const city = str(raw.DeliveryCity) || str(delObj.City) || str(raw.InvoiceCity) || str(invObj.City);
  const town = str(raw.DeliveryTown) || str(delObj.Town) || str(raw.InvoiceTown) || str(invObj.Town);
  const district =
    str(delObj.District) ||
    str(delObj.Neighbourhood) ||
    str(delObj.Neighborhood) ||
    str(delObj.Quarter) ||
    str(delObj.Mahalle) ||
    str(raw.DeliveryDistrict) ||
    str(raw.DeliveryNeighbourhood) ||
    str(raw.DeliveryQuarter) ||
    str(raw.DeliveryMahalle);
  const address =
    (typeof raw.DeliveryAddress === "string" ? str(raw.DeliveryAddress) : str(delObj.Address)) ||
    (typeof raw.InvoiceAddress === "string" ? str(raw.InvoiceAddress) : str(invObj.Address));
  const cityDistrict = [town, city].filter(Boolean).join(" / ");
  const addressSummary = [address, cityDistrict].filter(Boolean).join(" - ");
  const cargo = normalizeCarrierName(str(raw.Cargo) || str(raw.CargoService));
  const trackingNumber =
    str(raw.CargoTrackingNumber) ||
    str(raw.CargoTrackingCode) ||
    str(raw.CargoBarcode) ||
    str(raw.CargoCode) ||
    rawCode;

  // Parse inline OrderDetails returned by rest1/order/get when FetchProductData=1
  const rawDetails = asArray(raw.OrderDetails);
  const items: AdapterOrderLine[] = rawDetails.map((entry) => {
    const r = asRecord(entry);
    const variantParts = [str(r.Property1), str(r.Property2)].filter(Boolean);
    return {
      productName: str(r.ProductName) || str(r.ProductCode) || "Ürün",
      barcode: str(r.Barcode) || str(r.SubProductCode) || str(r.ProductCode),
      verifiedBarcode: str(r.Barcode),
      sku: str(r.ProductCode) || str(r.SubProductCode),
      variant: variantParts.join(" / "),
      qty: Math.max(1, num(r.Quantity, 1)),
    };
  });

  const totalQty = items.reduce((sum, i) => sum + i.qty, 0);
  const desi = Math.max(1, num(raw.TotalDesi || raw.Desi, Math.max(1, totalQty)));
  const isCargoReady = statusId === "5" || statusText.toLocaleLowerCase("tr-TR").includes("kargo hazır");
  const canPrintLabel = !isBayi && !isCancelled && isCargoReady;

  return {
    orderCode,
    rawOrderCode: rawCode,
    channelId: channel.id,
    channelLabel: channel.label,
    channelProvider: channel.provider,
    channelColor: channel.badgeColor,
    dateStr: formatIstanbulDate(dateMs),
    dateMs,
    processStatus: statusText,
    customerName: primaryName,
    customerSub,
    addressSummary,
    cityDistrict,
    city,
    town,
    district,
    streetAddress: address,
    phone:
      str(delObj.Mobile) ||
      str(delObj.Phone) ||
      str(raw.DeliveryMobile) ||
      str(raw.DeliveryTel) ||
      str(raw.CustomerPhone) ||
      str(invObj.Mobile) ||
      str(invObj.Phone),
    desi,
    cargo,
    trackingNumber,
    shipmentPackageId: str(raw.OrderId),
    isBayi,
    isCancelled,
    ...(isCancelled
      ? (() => {
          const reason = combineCancelReason(
            str(raw.CancelledBy),
            str(raw.CancelReason) || str(raw.CancellationReason) || str(raw.CancelDescription),
          );
          return reason ? { cancelReason: reason } : {};
        })()
      : {}),
    canPrintLabel,
    labelBlockedReason: isBayi ? "BAYİ SİPARİŞİ" : !isCargoReady ? "Kargo Hazır bekleniyor" : "",
    totalPrice: num(raw.OrderTotalPrice ?? raw.TotalPrice ?? raw.GeneralTotal, 0),
    currency: str(raw.Currency) || "TRY",
    items,
  };
}

async function fetchTsoftOrders(
  channel: ResolvedChannelConfig,
  tokenCtx: TsoftRestTokenContext,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  const baseUrl = normalizeStoreBaseUrl(channel.credentials.storeDomain || "");
  const username = channel.credentials.username || "";
  const password = channel.credentials.password || "";
  if (!baseUrl || !username || !password) {
    return { orders: [], cancelled: [], warning: `${channel.label}: T-Soft REST v1 bilgileri eksik.` };
  }

  const tokenEntry = await getTsoftRestToken(tokenCtx, {
    storeDomain: baseUrl,
    username,
    password,
  });
  const tokenState: { entry: TsoftRestTokenEntry } = { entry: tokenEntry };
  const includeAll = Boolean(opts?.includeAllStatuses);
  const daysBack = Math.min(365, Math.max(1, opts?.daysBack ?? (includeAll ? 30 : 14)));
  const startUnix = String(Math.floor((Date.now() - daysBack * 24 * 3600 * 1000) / 1000));
  const pageLimit = includeAll ? 500 : 300;
  const maxPages = 10;
  const extraPagesBudgetMs = 10_000;

  const baseParams: Record<string, string> = {
    OrderDateTimeStart: startUnix,
    FetchProductData: "1",
    FetchCustomerData: "1",
    FetchInvoiceAddress: "1",
    FetchDeliveryAddress: "1",
    FetchCargoDetail: "1",
    limit: String(pageLimit),
    orderby: "OrderDateTimeStamp DESC",
  };

  const parseOrderTimestampSec = (raw: Record<string, unknown>): number | null => {
    const val = raw.OrderDateTimeStamp;
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return Math.floor(val);
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
      }
    }
    return null;
  };

  const fetchPaginatedTsoftQuery = async (
    params: Record<string, string>,
    maxPagesLimit = maxPages,
  ): Promise<{
    ok: boolean;
    data: unknown[];
    message: string;
    status: number;
    incomplete?: "limit" | "error";
  }> => {
    const first = await tsoftRestPostWithAuth(tokenCtx, baseUrl, username, password, "order/get", params, tokenState);
    if (!first.ok) {
      return { ok: false, data: [], message: first.message, status: first.status };
    }

    const seenIds = new Set<string>();
    const collected: unknown[] = [];
    let oldestTs: number | null = null;

    const ingestPage = (items: unknown[]): { added: number; pageOldestTs: number | null } => {
      let added = 0;
      let pageOldestTs: number | null = null;
      for (const item of items) {
        const raw = asRecord(item);
        const ts = parseOrderTimestampSec(raw);
        if (ts !== null && (pageOldestTs === null || ts < pageOldestTs)) {
          pageOldestTs = ts;
        }
        const dedupeKey = str(raw.OrderId) || str(raw.OrderCode);
        if (dedupeKey) {
          if (seenIds.has(dedupeKey)) continue;
          seenIds.add(dedupeKey);
        }
        collected.push(item);
        added += 1;
      }
      return { added, pageOldestTs };
    };

    const firstIngest = ingestPage(first.data);
    oldestTs = firstIngest.pageOldestTs;

    let incomplete: "limit" | "error" | undefined;
    if (first.data.length >= pageLimit) {
      const extraStartMs = Date.now();
      for (let page = 2; page <= maxPagesLimit; page += 1) {
        if (oldestTs === null) {
          incomplete = "limit";
          break;
        }
        if (page > 2 && Date.now() - extraStartMs > extraPagesBudgetMs) {
          incomplete = "limit";
          break;
        }
        const nextParams: Record<string, string> = {
          ...params,
          OrderDateTimeEnd: String(oldestTs),
        };
        let pageRes: { ok: boolean; data: unknown[]; message: string; status: number };
        try {
          pageRes = await tsoftRestPostWithAuth(
            tokenCtx,
            baseUrl,
            username,
            password,
            "order/get",
            nextParams,
            tokenState,
          );
        } catch {
          incomplete = "error";
          break;
        }
        if (!pageRes.ok) {
          incomplete = "error";
          break;
        }
        const ingested = ingestPage(pageRes.data);
        if (pageRes.data.length < pageLimit) {
          break;
        }
        if (ingested.added === 0 || ingested.pageOldestTs === null) {
          incomplete = "limit";
          break;
        }
        if (page === maxPagesLimit || Date.now() - extraStartMs > extraPagesBudgetMs) {
          incomplete = "limit";
          break;
        }
        oldestTs = ingested.pageOldestTs;
      }
    }

    return {
      ok: true,
      data: collected,
      message: first.message,
      status: first.status,
      ...(incomplete ? { incomplete } : {}),
    };
  };

  if (includeAll) {
    // Official T-Soft REST v1 spec (V00182 p.91): default query returns statuses 2,3,4,5,6,7,8,11,12,13;
    // status 1 (Onay Bekliyor), 9 (İptal Edildi) and 10 (İade Edildi) must be queried explicitly.
    const safeSecondaryPaginated = (
      params: Record<string, string>,
    ): Promise<{
      ok: boolean;
      data: unknown[];
      message: string;
      status: number;
      incomplete?: "limit" | "error";
    }> =>
      fetchPaginatedTsoftQuery(params).catch((err) => ({
        ok: false,
        data: [],
        message: err instanceof Error ? err.message : String(err),
        status: 0,
      }));

    const [primary, status1, status9, status10] = await Promise.all([
      fetchPaginatedTsoftQuery(baseParams),
      safeSecondaryPaginated({ ...baseParams, OrderStatusId: "1" }),
      safeSecondaryPaginated({ ...baseParams, OrderStatusId: "9" }),
      safeSecondaryPaginated({ ...baseParams, OrderStatusId: "10" }),
    ]);

    if (!primary.ok) {
      return {
        orders: [],
        cancelled: [],
        failed: true,
        warning: `${channel.label}: T-Soft sipariş çekimi hatası — ${primary.message || `HTTP ${primary.status}`}`,
      };
    }

    const missingStatuses: string[] = [];
    if (!status1.ok) missingStatuses.push("Onay Bekliyor");
    if (!status9.ok) missingStatuses.push("İptal");
    if (!status10.ok) missingStatuses.push("İade");

    let incomplete = mergeIncomplete(primary.incomplete, status1.ok ? status1.incomplete : undefined);
    incomplete = mergeIncomplete(incomplete, status9.ok ? status9.incomplete : undefined);
    incomplete = mergeIncomplete(incomplete, status10.ok ? status10.incomplete : undefined);

    const seen = new Set<string>();
    const orders: AdapterOrderRecord[] = [];
    const combined = [
      ...primary.data,
      ...(status1.ok ? status1.data : []),
      ...(status9.ok ? status9.data : []),
      ...(status10.ok ? status10.data : []),
    ];

    for (const item of combined) {
      const raw = asRecord(item);
      const statusId = str(raw.OrderStatusId);
      const statusText = str(raw.OrderStatus);
      const lower = statusText.toLocaleLowerCase("tr-TR");
      const isCancelledOrReturned =
        isTsoftCancelledStatus(statusId, statusText) || statusId === "10" || lower.includes("iade");
      const rec = mapTsoftOrder(raw, channel, statusId || "3", isCancelledOrReturned);
      if (rec.rawOrderCode && !seen.has(rec.orderCode)) {
        seen.add(rec.orderCode);
        orders.push(rec);
      }
    }

    const warning = combineWarnings(
      missingStatuses.length > 0
        ? `${channel.label}: Bazı sipariş durumları alınamadı (${missingStatuses.join(", ")}).`
        : undefined,
      incomplete ? formatIncompleteWarning(channel.label, incomplete) : undefined,
    );

    return {
      orders,
      cancelled: [],
      ...(incomplete ? { incomplete } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  // Official T-Soft REST v1 endpoint: POST /rest1/order/get (V00182 p.70-76)
  // Default order/get omits status 9 (İptal Edildi); query OrderStatusId=9 concurrently.
  const [primary, cancelQuery] = await Promise.all([
    fetchPaginatedTsoftQuery(baseParams, 10),
    fetchPaginatedTsoftQuery({ ...baseParams, OrderStatusId: "9" }, 3).catch((err) => ({
      ok: false,
      data: [] as unknown[],
      message: err instanceof Error ? err.message : String(err),
      status: 0,
      incomplete: undefined as "limit" | "error" | undefined,
    })),
  ]);

  if (!primary.ok) {
    return {
      orders: [],
      cancelled: [],
      failed: true,
      warning: `${channel.label}: T-Soft sipariş çekimi hatası — ${primary.message || `HTTP ${primary.status}`}`,
    };
  }

  const seen = new Set<string>();
  const orders: AdapterOrderRecord[] = [];
  const cancelled: AdapterOrderRecord[] = [];

  for (const item of primary.data) {
    const raw = asRecord(item);
    const statusId = str(raw.OrderStatusId);
    const statusText = str(raw.OrderStatus);
    if (isTsoftCancelledStatus(statusId, statusText)) {
      const rec = mapTsoftOrder(raw, channel, statusId || "4", true);
      if (rec.rawOrderCode && !seen.has(`c:${rec.orderCode}`)) {
        seen.add(`c:${rec.orderCode}`);
        cancelled.push(rec);
      }
      continue;
    }
    if (isTsoftPendingStatus(statusId, statusText)) {
      const rec = mapTsoftOrder(raw, channel, statusId || "3", false);
      if (rec.rawOrderCode && !seen.has(rec.orderCode)) {
        seen.add(rec.orderCode);
        orders.push(rec);
      }
    }
  }

  if (cancelQuery.ok) {
    for (const item of cancelQuery.data) {
      const raw = asRecord(item);
      const statusId = str(raw.OrderStatusId) || "9";
      if (!isTsoftCancelledStatus(statusId, str(raw.OrderStatus))) continue;
      const rec = mapTsoftOrder(raw, channel, statusId, true);
      if (rec.rawOrderCode && !seen.has(`c:${rec.orderCode}`)) {
        seen.add(`c:${rec.orderCode}`);
        cancelled.push(rec);
      }
    }
  }

  const cancellationCheckFailed = !cancelQuery.ok || cancelQuery.incomplete === "error";
  const cancelWarning = cancellationCheckFailed
    ? `${channel.label}: T-Soft iptal sorgusu başarısız; iptal durumu doğrulanamadı.`
    : undefined;
  const warning = combineWarnings(
    primary.incomplete ? formatIncompleteWarning(channel.label, primary.incomplete) : undefined,
    cancelWarning,
  );
  return {
    orders,
    cancelled,
    ...(primary.incomplete ? { incomplete: primary.incomplete } : {}),
    ...(warning ? { warning } : {}),
    ...(cancellationCheckFailed ? { cancellationCheckFailed: true } : {}),
  };
}

export async function fetchTsoftOrderLines(
  channel: ResolvedChannelConfig,
  rawOrderCode: string,
  tokenCtx: TsoftRestTokenContext,
): Promise<AdapterOrderLine[]> {
  const baseUrl = normalizeStoreBaseUrl(channel.credentials.storeDomain || "");
  const username = channel.credentials.username || "";
  const password = channel.credentials.password || "";
  if (!baseUrl || !username || !password || !rawOrderCode) return [];
  const res = await tsoftRestPostWithAuth(tokenCtx, baseUrl, username, password, "order/get", {
    OrderCode: rawOrderCode,
    FetchProductData: "1",
    limit: "5",
  });
  if (!res.ok) {
    throw new Error(`T-Soft sipariş satırı hatası: ${res.message || `HTTP ${res.status}`}`);
  }
  const targetNorm = rawOrderCode.trim().toUpperCase();
  const matched = res.data
    .map(asRecord)
    .find((row) => {
      const code = str(row.OrderCode).toUpperCase();
      const id = str(row.OrderId).toUpperCase();
      return (code && code === targetNorm) || (id && id === targetNorm);
    });
  if (!matched) return [];
  const details = asArray(matched.OrderDetails);
  const lines: AdapterOrderLine[] = [];
  for (const entry of details) {
    const r = asRecord(entry);
    const qty = num(r.Quantity, 1);
    if (qty <= 0) continue;
    const variantParts = [str(r.Property1), str(r.Property2)].filter(Boolean);
    lines.push({
      productName: str(r.ProductName) || str(r.ProductCode) || "Ürün",
      barcode: str(r.Barcode) || str(r.SubProductCode) || str(r.ProductCode),
      verifiedBarcode: str(r.Barcode),
      sku: str(r.ProductCode) || str(r.SubProductCode),
      variant: variantParts.join(" / "),
      qty,
    });
  }
  return lines;
}

// ---------- TRENDYOL ADAPTER ----------

const TRENDYOL_STATUS_MAP: Record<string, string> = {
  Created: "Yeni Sipariş",
  Picking: "Hazırlanıyor",
  Invoiced: "Faturalandı",
  Shipped: "Kargoda",
  Delivered: "Teslim Edildi",
  UnDelivered: "Teslim Edilemedi",
  Returned: "İade Edildi",
  Cancelled: "İptal Edildi",
};

function disambiguateMultiPackageOrderCodes(list: readonly AdapterOrderRecord[]): AdapterOrderRecord[] {
  const counts = new Map<string, number>();
  for (const o of list) {
    counts.set(o.orderCode, (counts.get(o.orderCode) ?? 0) + 1);
  }
  return list.map((o) => {
    if ((counts.get(o.orderCode) ?? 0) <= 1) return o;
    // Never truncate shipmentPackageId (e.g. last 6 digits) — always use the full package ID,
    // or full trackingNumber if shipmentPackageId is absent. When both are absent, keep orderCode
    // un-aliased so the server-side resolver explicitly detects and blocks ambiguous matches.
    const fullPkg = o.shipmentPackageId.trim();
    const fullTrk = o.trackingNumber.trim();
    const suffix = fullPkg || fullTrk;
    if (!suffix) return o;
    return { ...o, orderCode: `${o.orderCode}#${suffix}` };
  });
}

function mapTrendyolPackage(
  raw: Record<string, unknown>,
  channel: ResolvedChannelConfig,
  isCancelled: boolean,
): AdapterOrderRecord {
  const orderNumber = str(raw.orderNumber) || str(raw.id);
  const prefix = channel.codePrefix || "TY-";
  const orderCode = `${prefix}${orderNumber}`;
  // Trendyol API returns orderDate as ms timestamp shifted to GMT+3; normalize to true UTC epoch ms
  const rawOrderDateMs = parseFlexibleDateMs(raw.orderDate);
  const dateMs = rawOrderDateMs > 0 ? rawOrderDateMs - ISTANBUL_OFFSET_MS : 0;
  const ship = asRecord(raw.shipmentAddress);
  const inv = asRecord(raw.invoiceAddress);
  const shipFull = str(ship.fullName) || `${str(ship.firstName)} ${str(ship.lastName)}`.trim();
  const invFull = str(inv.fullName) || `${str(inv.firstName)} ${str(inv.lastName)}`.trim();
  const customerName = shipFull || `${str(raw.customerFirstName)} ${str(raw.customerLastName)}`.trim() || "-";
  const customerSub = invFull && invFull.toLowerCase() !== customerName.toLowerCase() ? `Fatura: ${invFull}` : "";
  const cityDistrict = [str(ship.district), str(ship.city)].filter(Boolean).join(" / ");
  const addressSummary = [str(ship.fullAddress || ship.address1), cityDistrict].filter(Boolean).join(" - ");
  const cargo = normalizeCarrierName(str(raw.cargoProviderName));
  const trackingNumber = str(raw.cargoTrackingNumber);
  const rawStatus = str(raw.status);

  const lines = asArray(raw.lines).map((line): AdapterOrderLine => {
    const l = asRecord(line);
    const variant = [str(l.productColor), str(l.productSize)].filter(Boolean).join(" / ");
    return {
      productName: str(l.productName) || str(l.merchantSku) || "Ürün",
      barcode: str(l.barcode) || str(l.merchantSku),
      verifiedBarcode: str(l.barcode),
      sku: str(l.merchantSku) || str(l.sku),
      variant,
      qty: Math.max(1, num(l.quantity, 1)),
    };
  });

  const totalQty = lines.reduce((sum, l) => sum + l.qty, 0);
  const desi = Math.max(1, num(raw.cargoDeci, Math.max(1, totalQty)));

  return {
    orderCode,
    rawOrderCode: orderNumber,
    channelId: channel.id,
    channelLabel: channel.label,
    channelProvider: channel.provider,
    channelColor: channel.badgeColor,
    dateStr: formatIstanbulDate(dateMs),
    dateMs,
    processStatus: TRENDYOL_STATUS_MAP[rawStatus] || rawStatus || "Yeni Sipariş",
    customerName,
    customerSub,
    addressSummary,
    cityDistrict,
    phone: str(ship.phone),
    desi,
    cargo,
    trackingNumber,
    shipmentPackageId: str(raw.id),
    isBayi: false,
    isCancelled,
    ...(isCancelled
      ? (() => {
          const firstRawLine = asRecord(asArray(raw.lines)[0]);
          const reason = str(raw.cancelReason) || str(firstRawLine.cancelReason) || str(raw.reason);
          const by = str(raw.cancelledBy) || str(firstRawLine.cancelledBy);
          const combined = combineCancelReason(by, reason);
          return combined ? { cancelReason: combined } : {};
        })()
      : {}),
    canPrintLabel: !isCancelled && Boolean(trackingNumber),
    labelBlockedReason: !trackingNumber ? "Takip no bekleniyor" : "",
    totalPrice: num(raw.totalPrice ?? raw.grossAmount, 0),
    currency: str(raw.currencyCode) || "TRY",
    items: lines,
  };
}

async function fetchTrendyolOrders(
  channel: ResolvedChannelConfig,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  const supplierId = (channel.credentials.supplierId || "").trim();
  const apiKey = (channel.credentials.apiKey || "").trim();
  const apiSecret = (channel.credentials.apiSecret || "").trim();
  const apiBase = resolveProviderBaseUrl("trendyol", channel.credentials.apiBaseUrl);
  if (!supplierId || !apiKey || !apiSecret) {
    return { orders: [], cancelled: [], warning: `${channel.label}: Trendyol API bilgileri eksik.` };
  }

  const headers = {
    Authorization: `Basic ${encodeBasicAuth(apiKey, apiSecret)}`,
    "User-Agent": `${supplierId} - SelfIntegration`,
    Accept: "application/json",
  };
  const now = Date.now();
  const daysBack = Math.min(14, Math.max(1, opts?.daysBack ?? 14));
  const startDate = now - daysBack * 24 * 3600 * 1000;

  const TRENDYOL_MAX_PAGES = 10;
  const fetchTrendyolExtraPages = async (
    baseUrl: string,
    firstPageItems: unknown[],
    rawTotalPagesInput: unknown,
  ): Promise<{ items: unknown[]; incomplete?: "limit" | "error" }> => {
    const rawTotalPages = Math.max(1, num(rawTotalPagesInput, 1));
    const pagesToFetch = Math.min(TRENDYOL_MAX_PAGES, rawTotalPages);
    let incomplete: "limit" | "error" | undefined = rawTotalPages > TRENDYOL_MAX_PAGES ? "limit" : undefined;
    const seen = new Set<string>();
    const items: unknown[] = [];
    const pushUnique = (list: unknown[]) => {
      for (const item of list) {
        const r = asRecord(item);
        const key = str(r.id) || str(r.shipmentPackageId);
        if (key) {
          if (seen.has(key)) continue;
          seen.add(key);
        }
        items.push(item);
      }
    };
    pushUnique(firstPageItems);
    if (pagesToFetch > 1) {
      const extraPages = await Promise.all(
        Array.from({ length: pagesToFetch - 1 }, (_, idx) =>
          fetch(`${baseUrl}&page=${idx + 1}`, { headers, signal: AbortSignal.timeout(12000) })
            .then(async (r) => {
              if (!r.ok) return { ok: false as const, content: [] as unknown[] };
              try {
                const data = asRecord(await r.json());
                return { ok: true as const, content: asArray(data.content) };
              } catch {
                return { ok: false as const, content: [] as unknown[] };
              }
            })
            .catch(() => ({ ok: false as const, content: [] as unknown[] })),
        ),
      );
      for (const ep of extraPages) {
        if (!ep.ok) {
          incomplete = mergeIncomplete(incomplete, "error");
          continue;
        }
        pushUnique(ep.content);
      }
    }
    return { items, ...(incomplete ? { incomplete } : {}) };
  };

  if (opts?.includeAllStatuses) {
    const allBase = `${apiBase}/integration/order/sellers/${encodeURIComponent(supplierId)}/orders?startDate=${startDate}&endDate=${now}&size=200&orderByField=PackageLastModifiedDate&orderByDirection=DESC`;
    const res = await fetch(`${allBase}&page=0`, { headers, signal: AbortSignal.timeout(12000) });
    if (!res.ok) {
      return {
        orders: [],
        cancelled: [],
        warning: `${channel.label}: Trendyol sipariş çekimi başarısız (HTTP ${res.status}).`,
      };
    }
    const json = asRecord(await res.json().catch(() => ({})));
    const paginated = await fetchTrendyolExtraPages(allBase, asArray(json.content), json.totalPages);
    const orders = disambiguateMultiPackageOrderCodes(
      paginated.items.map((item) => {
        const raw = asRecord(item);
        const st = str(raw.status);
        const isCanc = st === "Cancelled" || st === "Returned";
        return mapTrendyolPackage(raw, channel, isCanc);
      }),
    );
    const warning = paginated.incomplete ? formatIncompleteWarning(channel.label, paginated.incomplete) : undefined;
    return {
      orders,
      cancelled: [],
      ...(paginated.incomplete ? { incomplete: paginated.incomplete } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  const activeBase = `${apiBase}/integration/order/sellers/${encodeURIComponent(supplierId)}/orders?status=Created,Picking,Invoiced&startDate=${startDate}&endDate=${now}&size=200&orderByField=PackageLastModifiedDate&orderByDirection=DESC`;
  const cancelBase = `${apiBase}/integration/order/sellers/${encodeURIComponent(supplierId)}/orders?status=Cancelled,UnSupplied&startDate=${startDate}&endDate=${now}&size=200&orderByField=PackageLastModifiedDate&orderByDirection=DESC`;

  const [activeRes, cancelRes] = await Promise.all([
    fetch(`${activeBase}&page=0`, { headers, signal: AbortSignal.timeout(12000) }),
    fetch(`${cancelBase}&page=0`, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null),
  ]);

  if (!activeRes.ok) {
    return {
      orders: [],
      cancelled: [],
      failed: true,
      warning: `${channel.label}: Trendyol sipariş çekimi başarısız (HTTP ${activeRes.status}).`,
    };
  }

  const activeJson = asRecord(await activeRes.json().catch(() => ({})));
  const paginated = await fetchTrendyolExtraPages(activeBase, asArray(activeJson.content), activeJson.totalPages);
  const orders = disambiguateMultiPackageOrderCodes(
    paginated.items.map((item) => mapTrendyolPackage(asRecord(item), channel, false)),
  );

  let cancelled: AdapterOrderRecord[] = [];
  let cancellationCheckFailed = false;
  let cancelWarning: string | undefined;
  if (cancelRes && cancelRes.ok) {
    try {
      const cancelJson = asRecord(await cancelRes.json());
      const cancelSeen = new Set<string>();
      const cancelRaw: unknown[] = [];
      const pushUniqueCancel = (list: unknown[]) => {
        for (const item of list) {
          const r = asRecord(item);
          const cancelStatus = str(r.status) || str(r.shipmentPackageStatus);
          if (cancelStatus && cancelStatus !== "Cancelled" && cancelStatus !== "UnSupplied") continue;
          const key = str(r.id) || str(r.shipmentPackageId);
          if (key) {
            if (cancelSeen.has(key)) continue;
            cancelSeen.add(key);
          }
          cancelRaw.push(item);
        }
      };
      pushUniqueCancel(asArray(cancelJson.content));
      const cancelPagesToFetch = Math.min(5, Math.max(1, num(cancelJson.totalPages, 1)));
      if (cancelPagesToFetch > 1) {
        const extraCancelPages = await Promise.all(
          Array.from({ length: cancelPagesToFetch - 1 }, (_, idx) =>
            fetch(`${cancelBase}&page=${idx + 1}`, { headers, signal: AbortSignal.timeout(12000) })
              .then(async (r) => {
                if (!r.ok) return { ok: false as const, status: r.status, content: [] as unknown[] };
                try {
                  const data = asRecord(await r.json());
                  return { ok: true as const, status: r.status, content: asArray(data.content) };
                } catch {
                  return { ok: false as const, status: 0, content: [] as unknown[] };
                }
              })
              .catch(() => ({ ok: false as const, status: 0, content: [] as unknown[] })),
          ),
        );
        let failedExtraStatus: number | null = null;
        for (const ep of extraCancelPages) {
          if (!ep.ok) {
            cancellationCheckFailed = true;
            if (failedExtraStatus === null) failedExtraStatus = ep.status;
            continue;
          }
          pushUniqueCancel(ep.content);
        }
        if (cancellationCheckFailed) {
          cancelWarning = failedExtraStatus
            ? `${channel.label}: Trendyol iptal sorgusu başarısız (HTTP ${failedExtraStatus}); iptal durumu doğrulanamadı.`
            : `${channel.label}: Trendyol iptal sorgusu başarısız (bağlantı hatası); iptal durumu doğrulanamadı.`;
        }
      }
      cancelled = disambiguateMultiPackageOrderCodes(
        cancelRaw.map((item) => mapTrendyolPackage(asRecord(item), channel, true)),
      );
    } catch {
      cancellationCheckFailed = true;
      cancelWarning = `${channel.label}: Trendyol iptal sorgusu yanıtı okunamadı; iptal durumu doğrulanamadı.`;
    }
  } else {
    cancellationCheckFailed = true;
    cancelWarning = cancelRes
      ? `${channel.label}: Trendyol iptal sorgusu başarısız (HTTP ${cancelRes.status}); iptal durumu doğrulanamadı.`
      : `${channel.label}: Trendyol iptal sorgusu başarısız (bağlantı hatası); iptal durumu doğrulanamadı.`;
  }

  const warning = combineWarnings(
    cancelWarning,
    paginated.incomplete ? formatIncompleteWarning(channel.label, paginated.incomplete) : undefined,
  );

  return {
    orders,
    cancelled,
    ...(paginated.incomplete ? { incomplete: paginated.incomplete } : {}),
    ...(warning ? { warning } : {}),
    ...(cancellationCheckFailed ? { cancellationCheckFailed: true } : {}),
  };
}

export async function fetchTrendyolCommonLabel(
  channel: ResolvedChannelConfig,
  trackingNumber: string,
  steps?: CargoQueryStep[],
  options?: { readonly readOnly?: boolean },
): Promise<{ zpl?: string; error?: string }> {
  const supplierId = (channel.credentials.supplierId || "").trim();
  const apiKey = (channel.credentials.apiKey || "").trim();
  const apiSecret = (channel.credentials.apiSecret || "").trim();
  const apiBase = resolveProviderBaseUrl("trendyol", channel.credentials.apiBaseUrl);
  if (!supplierId || !apiKey || !apiSecret || !trackingNumber) {
    return { error: "Trendyol kimlik veya takip numarası eksik." };
  }

  const headers = {
    Authorization: `Basic ${encodeBasicAuth(apiKey, apiSecret)}`,
    "User-Agent": `${supplierId} - SelfIntegration`,
    Accept: "application/json",
    "Content-Type": "application/json",
  };
  const baseUrl = `${apiBase}/integration/sellers/${encodeURIComponent(supplierId)}/common-label/${encodeURIComponent(trackingNumber)}`;

  const t0 = Date.now();
  const getRes = await fetch(`${baseUrl}?format=ZPL`, { headers, signal: AbortSignal.timeout(12000) });
  const getText = await getRes.text();
  steps?.push({
    title: "Trendyol Common Label (GET)",
    method: "GET",
    url: maskCarrierTraceUrl(`${baseUrl}?format=ZPL`),
    status: getRes.status,
    ok: getRes.ok,
    durationMs: Date.now() - t0,
    requestPreview: `trackingNumber=${trackingNumber}`,
    responsePreview: summarizeCarrierResponse(getText, getRes.status),
  });

  const extractZpl = (rawText: string): string => {
    try {
      const parsed = asRecord(JSON.parse(rawText));
      const dataArr = asArray(parsed.data);
      const first = asRecord(dataArr[0]);
      return str(first.label) || str(parsed.label) || "";
    } catch {
      return rawText.includes("^XA") ? rawText : "";
    }
  };

  if (getRes.ok) {
    const zpl = extractZpl(getText);
    if (zpl) return { zpl };
  }

  if (options?.readOnly) {
    return { error: "Trendyol resmi barkod henüz oluşturulmamış (salt-okunur sorgu)." };
  }

  const t1 = Date.now();
  const postBody = JSON.stringify({ format: "ZPL", boxQuantity: 1, volumetricHeight: 0 });
  const postRes = await fetch(baseUrl, {
    method: "POST",
    headers,
    body: postBody,
    signal: AbortSignal.timeout(12000),
  });
  const postText = await postRes.text();
  steps?.push({
    title: "Trendyol Common Label Oluştur (POST)",
    method: "POST",
    url: maskCarrierTraceUrl(baseUrl),
    status: postRes.status,
    ok: postRes.ok,
    durationMs: Date.now() - t1,
    requestPreview: postBody,
    responsePreview: summarizeCarrierResponse(postText, postRes.status),
  });

  if (postRes.ok) {
    const zplImmediate = extractZpl(postText);
    if (zplImmediate) return { zpl: zplImmediate };
    for (const delayMs of [1200, 1500]) {
      await new Promise((r) => setTimeout(r, delayMs));
      const t2 = Date.now();
      const retryRes = await fetch(`${baseUrl}?format=ZPL`, { headers, signal: AbortSignal.timeout(12000) });
      const retryText = await retryRes.text();
      steps?.push({
        title: `Trendyol Common Label Tekrar Oku (GET, ${delayMs}ms)`,
        method: "GET",
        url: maskCarrierTraceUrl(`${baseUrl}?format=ZPL`),
        status: retryRes.status,
        ok: retryRes.ok,
        durationMs: Date.now() - t2,
        requestPreview: `trackingNumber=${trackingNumber}`,
        responsePreview: summarizeCarrierResponse(retryText, retryRes.status),
      });
      const zpl = extractZpl(retryText);
      if (zpl) return { zpl };
    }
  }

  return { error: `Trendyol ortak barkod alınamadı (GET HTTP ${getRes.status}, POST HTTP ${postRes.status})` };
}

// ---------- HEPSIBURADA ADAPTER ----------

function mapHepsiburadaPackage(
  raw: Record<string, unknown>,
  channel: ResolvedChannelConfig,
  isCancelled: boolean,
): AdapterOrderRecord {
  const pkgNo = str(raw.packageNumber) || str(raw.orderNumber) || str(raw.id);
  const firstOrderNum = str(raw.orderNumber) || str(asRecord(asArray(raw.items)[0]).orderNumber) || pkgNo;
  const prefix = channel.codePrefix || "HB-";
  const orderCode = `${prefix}${firstOrderNum}`;
  const dateMs = parseFlexibleDateMs(raw.issueDate || raw.orderDate || raw.createdDate);
  const recipient = str(raw.recipientName) || str(raw.customerName) || "-";
  const billingName = str(asRecord(raw.billingAddress).name) || str(raw.billingName);
  const customerSub =
    billingName && billingName.toLowerCase() !== recipient.toLowerCase() ? `Fatura: ${billingName}` : "";
  const ship = asRecord(raw.shippingAddress);
  const cityDistrict = [str(ship.town || raw.shippingTown), str(ship.city || raw.shippingCity)]
    .filter(Boolean)
    .join(" / ");
  const addressSummary = [str(ship.address || raw.shippingAddressDetail), cityDistrict].filter(Boolean).join(" - ");
  const cargo = normalizeCarrierName(str(raw.cargoCompany) || "HepsiJet");
  const trackingNumber = str(raw.barcode);

  const lines = asArray(raw.items).map((item): AdapterOrderLine => {
    const it = asRecord(item);
    return {
      productName: str(it.productName) || str(it.merchantSku) || "Ürün",
      barcode: str(it.productBarcode) || str(it.merchantSku) || str(it.sku),
      verifiedBarcode: str(it.productBarcode),
      sku: str(it.merchantSku) || str(it.sku),
      variant: str(it.properties || it.variant),
      qty: Math.max(1, num(it.quantity, 1)),
    };
  });

  const totalQty = lines.reduce((sum, l) => sum + l.qty, 0);
  const desi = Math.max(1, num(raw.totalDeci || raw.deci, Math.max(1, totalQty)));

  return {
    orderCode,
    rawOrderCode: firstOrderNum,
    channelId: channel.id,
    channelLabel: channel.label,
    channelProvider: channel.provider,
    channelColor: channel.badgeColor,
    dateStr: formatIstanbulDate(dateMs),
    dateMs,
    processStatus: isCancelled ? "İptal Edildi" : str(raw.status) === "Open" ? "Açık" : str(raw.status) || "Açık",
    customerName: recipient,
    customerSub,
    addressSummary,
    cityDistrict,
    phone: str(ship.phoneNumber || raw.phoneNumber),
    desi,
    cargo,
    trackingNumber,
    shipmentPackageId: pkgNo,
    isBayi: false,
    isCancelled,
    ...(isCancelled
      ? (() => {
          const firstRawItem = asRecord(asArray(raw.items)[0]);
          const reason =
            str(raw.cancelReason) ||
            str(raw.cancellationReason) ||
            str(raw.cancelReasonName) ||
            str(raw.cancelReasonText) ||
            str(raw.reason) ||
            str(firstRawItem.cancelReason) ||
            str(firstRawItem.cancelReasonName) ||
            str(firstRawItem.cancelReasonText) ||
            str(firstRawItem.reason);
          const by =
            str(raw.cancelledBy) ||
            str(raw.cancelBy) ||
            str(firstRawItem.cancelledBy) ||
            str(firstRawItem.cancelBy);
          const combined = combineCancelReason(by, reason);
          return combined ? { cancelReason: combined } : {};
        })()
      : {}),
    canPrintLabel: !isCancelled && Boolean(pkgNo),
    labelBlockedReason: !pkgNo ? "Paket no bekleniyor" : "",
    totalPrice: num(asRecord(raw.totalPrice).amount ?? raw.totalPrice, 0),
    currency: str(asRecord(raw.totalPrice).currency) || "TRY",
    items: lines,
  };
}

async function fetchHepsiburadaOrders(
  channel: ResolvedChannelConfig,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  const merchantId = (channel.credentials.merchantId || "").trim();
  const username = (channel.credentials.username || merchantId).trim();
  const password = (channel.credentials.password || channel.credentials.secretKey || "").trim();
  const userAgent = (channel.credentials.userAgent || "OmniCommerce_dev").trim();
  const apiBase = resolveProviderBaseUrl("hepsiburada", channel.credentials.apiBaseUrl);
  if (!merchantId || !password) {
    return { orders: [], cancelled: [], warning: `${channel.label}: Hepsiburada API bilgileri eksik.` };
  }

  const headers = {
    Authorization: `Basic ${encodeBasicAuth(username, password)}`,
    "User-Agent": userAgent,
    Accept: "application/json",
  };

  const activeUrl = `${apiBase}/packages/merchantid/${encodeURIComponent(merchantId)}?offset=0&limit=100&timespan=336`;
  const cancelUrl = `${apiBase}/orders/merchantid/${encodeURIComponent(merchantId)}/cancelled?offset=0&limit=100&timespan=336`;

  const [activeRes, cancelRes] = await Promise.all([
    fetch(activeUrl, { headers, signal: AbortSignal.timeout(12000) }),
    fetch(cancelUrl, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null),
  ]);

  if (!activeRes.ok) {
    return {
      orders: [],
      cancelled: [],
      warning: `${channel.label}: Hepsiburada sipariş çekimi başarısız (HTTP ${activeRes.status}).`,
    };
  }

  const activeJson = await activeRes.json().catch(() => []);
  const firstItems = Array.isArray(activeJson) ? activeJson : asArray(asRecord(activeJson).items);
  const isFullHbPage = (count: number): boolean =>
    count >= 100 || count === 10 || count === 20 || count === 25 || count === 50;
  const seenHb = new Set<string>();
  const rawList: unknown[] = [];
  const ingestHbPage = (items: unknown[]): number => {
    let added = 0;
    for (const item of items) {
      const r = asRecord(item);
      const key = str(r.packageNumber) || str(r.id);
      if (key) {
        if (seenHb.has(key)) continue;
        seenHb.add(key);
      }
      rawList.push(item);
      added += 1;
    }
    return added;
  };
  ingestHbPage(firstItems);
  let offset = firstItems.length;
  let incomplete: "limit" | "error" | undefined;
  const HB_MAX_PAGES = 10;
  if (isFullHbPage(firstItems.length)) {
    for (let page = 2; page <= HB_MAX_PAGES; page += 1) {
      const pageUrl = `${apiBase}/packages/merchantid/${encodeURIComponent(merchantId)}?offset=${offset}&limit=100&timespan=336`;
      const pageRes = await fetch(pageUrl, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
      if (!pageRes || !pageRes.ok) {
        incomplete = "error";
        break;
      }
      let pageJson: unknown;
      try {
        pageJson = await pageRes.json();
      } catch {
        incomplete = "error";
        break;
      }
      const pageItems = Array.isArray(pageJson) ? pageJson : asArray(asRecord(pageJson).items);
      if (pageItems.length === 0) break;
      const added = ingestHbPage(pageItems);
      if (added === 0) break;
      offset += pageItems.length;
      if (!isFullHbPage(pageItems.length)) break;
      if (page === HB_MAX_PAGES) {
        incomplete = "limit";
      }
    }
  }
  const orders = disambiguateMultiPackageOrderCodes(
    rawList.map((item) => mapHepsiburadaPackage(asRecord(item), channel, false)),
  );

  let cancelled: AdapterOrderRecord[] = [];
  let cancelWarning: string | undefined;
  const hbCancelFailMsg = `${channel.label}: Hepsiburada iptal sorgusu başarısız; iptal durumu doğrulanamadı.`;
  if (!cancelRes || !cancelRes.ok) {
    cancelWarning = hbCancelFailMsg;
  } else {
    let firstCancelJson: unknown;
    let firstCancelParsed = true;
    try {
      firstCancelJson = await cancelRes.json();
    } catch {
      firstCancelParsed = false;
      cancelWarning = hbCancelFailMsg;
    }
    if (firstCancelParsed) {
      const firstCancelItems = Array.isArray(firstCancelJson)
        ? firstCancelJson
        : asArray(asRecord(firstCancelJson).items);
      const seenHbCancel = new Set<string>();
      const rawCancelList: unknown[] = [];
      const ingestHbCancelPage = (items: unknown[]): number => {
        let added = 0;
        for (const item of items) {
          let exactKey = "";
          try {
            exactKey = JSON.stringify(item);
          } catch {
            exactKey = "";
          }
          if (exactKey) {
            if (seenHbCancel.has(exactKey)) continue;
            seenHbCancel.add(exactKey);
          }
          rawCancelList.push(item);
          added += 1;
        }
        return added;
      };
      ingestHbCancelPage(firstCancelItems);
      let cancelOffset = firstCancelItems.length;
      const HB_CANCEL_MAX_PAGES = 5;
      if (isFullHbPage(firstCancelItems.length)) {
        for (let page = 2; page <= HB_CANCEL_MAX_PAGES; page += 1) {
          const pageUrl = `${apiBase}/orders/merchantid/${encodeURIComponent(merchantId)}/cancelled?offset=${cancelOffset}&limit=100&timespan=336`;
          const pageRes = await fetch(pageUrl, { headers, signal: AbortSignal.timeout(12000) }).catch(() => null);
          if (!pageRes || !pageRes.ok) {
            cancelWarning = hbCancelFailMsg;
            break;
          }
          let pageJson: unknown;
          try {
            pageJson = await pageRes.json();
          } catch {
            cancelWarning = hbCancelFailMsg;
            break;
          }
          const pageItems = Array.isArray(pageJson) ? pageJson : asArray(asRecord(pageJson).items);
          if (pageItems.length === 0) break;
          const added = ingestHbCancelPage(pageItems);
          if (added === 0) break;
          cancelOffset += pageItems.length;
          if (!isFullHbPage(pageItems.length)) break;
        }
      }
      cancelled = disambiguateMultiPackageOrderCodes(
        rawCancelList.map((item) => mapHepsiburadaPackage(asRecord(item), channel, true)),
      );
    }
  }

  const warning = combineWarnings(
    incomplete ? formatIncompleteWarning(channel.label, incomplete) : undefined,
    cancelWarning,
  );
  if (opts?.includeAllStatuses) {
    return {
      orders: disambiguateMultiPackageOrderCodes([...orders, ...cancelled]),
      cancelled: [],
      ...(incomplete ? { incomplete } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  return {
    orders,
    cancelled,
    ...(incomplete ? { incomplete } : {}),
    ...(warning ? { warning } : {}),
  };
}

export async function fetchHepsiburadaCommonLabel(
  channel: ResolvedChannelConfig,
  packageNumber: string,
  steps?: CargoQueryStep[],
): Promise<{ imageDataUrl?: string; zpl?: string; error?: string }> {
  const merchantId = (channel.credentials.merchantId || "").trim();
  const username = (channel.credentials.username || merchantId).trim();
  const password = (channel.credentials.password || channel.credentials.secretKey || "").trim();
  const userAgent = (channel.credentials.userAgent || "OmniCommerce_dev").trim();
  const apiBase = resolveProviderBaseUrl("hepsiburada", channel.credentials.apiBaseUrl);
  if (!merchantId || !password || !packageNumber) {
    return { error: "Hepsiburada kimlik veya paket numarası eksik." };
  }

  const headers = {
    Authorization: `Basic ${encodeBasicAuth(username, password)}`,
    "User-Agent": userAgent,
  };
  const pngUrl = `${apiBase}/packages/merchantid/${encodeURIComponent(merchantId)}/packagenumber/${encodeURIComponent(packageNumber)}/labels?format=png`;
  const t0 = Date.now();
  const pngRes = await fetch(pngUrl, { headers, signal: AbortSignal.timeout(12000) });
  const ct = pngRes.headers.get("content-type") || "";
  if (pngRes.ok && ct.includes("image/")) {
    const buf = await pngRes.arrayBuffer();
    const b64 = arrayBufferToBase64(buf);
    steps?.push({
      title: "Hepsiburada Ortak Barkod (PNG)",
      method: "GET",
      url: maskCarrierTraceUrl(pngUrl),
      status: pngRes.status,
      ok: true,
      durationMs: Date.now() - t0,
      requestPreview: `packageNumber=${packageNumber}`,
      responsePreview: `image/png (${buf.byteLength} byte)`,
    });
    return { imageDataUrl: `data:image/png;base64,${b64}` };
  }

  const errText = await pngRes.text().catch(() => "");
  steps?.push({
    title: "Hepsiburada Ortak Barkod (PNG)",
    method: "GET",
    url: maskCarrierTraceUrl(pngUrl),
    status: pngRes.status,
    ok: false,
    durationMs: Date.now() - t0,
    requestPreview: `packageNumber=${packageNumber}`,
    responsePreview: summarizeCarrierResponse(errText, pngRes.status),
  });

  const zplUrl = `${apiBase}/packages/merchantid/${encodeURIComponent(merchantId)}/packagenumber/${encodeURIComponent(packageNumber)}/labels?format=zpl`;
  const t1 = Date.now();
  const zplRes = await fetch(zplUrl, { headers, signal: AbortSignal.timeout(12000) });
  const zplText = await zplRes.text().catch(() => "");
  steps?.push({
    title: "Hepsiburada Ortak Barkod (ZPL)",
    method: "GET",
    url: maskCarrierTraceUrl(zplUrl),
    status: zplRes.status,
    ok: zplRes.ok,
    durationMs: Date.now() - t1,
    requestPreview: `packageNumber=${packageNumber}`,
    responsePreview: summarizeCarrierResponse(zplText, zplRes.status),
  });
  if (zplRes.ok && zplText.includes("^XA")) {
    return { zpl: zplText };
  }
  return { error: `Hepsiburada ortak barkod alınamadı (HTTP ${pngRes.status})` };
}

// ---------- N11 ADAPTER ----------

export function isIstanbulWeekday(nowMs = Date.now()): boolean {
  const istanbulDay = new Date(nowMs + 3 * 60 * 60 * 1000).getUTCDay();
  return istanbulDay >= 1 && istanbulDay <= 5;
}

async function approveN11CreatedPackages(
  apiBase: string,
  headers: Record<string, string>,
  createdPackages: readonly Record<string, unknown>[],
  nowMs = Date.now(),
): Promise<number> {
  if (!isIstanbulWeekday(nowMs) || createdPackages.length === 0) return 0;
  const lineIds: number[] = [];
  const seenLineIds = new Set<number>();
  for (const pkg of createdPackages) {
    if (str(pkg.shipmentPackageStatus) && str(pkg.shipmentPackageStatus) !== "Created") continue;
    for (const rawLine of asArray(pkg.lines)) {
      const line = asRecord(rawLine);
      const idNum = Number(line.orderLineId ?? line.id);
      if (Number.isSafeInteger(idNum) && idNum > 0 && !seenLineIds.has(idNum)) {
        seenLineIds.add(idNum);
        lineIds.push(idNum);
      }
    }
  }
  if (lineIds.length === 0) return 0;

  let approvedCount = 0;
  const batchLimit = Math.min(lineIds.length, 50);
  const chunk = lineIds.slice(0, batchLimit);
  try {
    const res = await fetch(`${apiBase}/rest/order/v1/update`, {
      method: "PUT",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        lines: chunk.map((lineId) => ({ lineId })),
        status: "Picking",
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return 0;
    const json = asRecord(await res.json().catch(() => ({})));
    for (const item of asArray(json.content)) {
      if (str(asRecord(item).status).toUpperCase() === "SUCCESS") {
        approvedCount += 1;
      }
    }
  } catch {
    return 0;
  }
  return approvedCount;
}

async function fetchN11Orders(
  channel: ResolvedChannelConfig,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  const appKey = (channel.credentials.appKey || "").trim();
  const appSecret = (channel.credentials.appSecret || "").trim();
  const apiBase = resolveProviderBaseUrl("n11", channel.credentials.apiBaseUrl);
  if (!appKey || !appSecret) {
    return { orders: [], cancelled: [], warning: `${channel.label}: N11 API bilgileri eksik.` };
  }

  const headers = { appKey, appSecret, Accept: "application/json" };
  const shouldFetchShippedForPacking =
    !opts?.includeAllStatuses &&
    Boolean(
      (opts?.includeShippedOrderCodes && opts.includeShippedOrderCodes.size > 0) ||
      (opts?.includeShippedPackageKeys && opts.includeShippedPackageKeys.size > 0),
    );
  const [createdRes, pickingRes, cancelRes, shippedRes, deliveredRes] = await Promise.all([
    fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=Created&orderByDirection=DESC&size=100`, {
      headers,
      signal: AbortSignal.timeout(12000),
    }),
    fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=Picking&orderByDirection=DESC&size=100`, {
      headers,
      signal: AbortSignal.timeout(12000),
    }).catch(() => null),
    fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=Cancelled&orderByDirection=DESC&size=100`, {
      headers,
      signal: AbortSignal.timeout(12000),
    }).catch(() => null),
    opts?.includeAllStatuses || shouldFetchShippedForPacking
      ? fetch(
          `${apiBase}/rest/delivery/v1/shipmentPackages?status=Shipped&orderByDirection=DESC&size=${opts?.includeAllStatuses ? 100 : 50}`,
          {
            headers,
            signal: AbortSignal.timeout(12000),
          },
        ).catch(() => null)
      : Promise.resolve(null),
    opts?.includeAllStatuses
      ? fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=Delivered&orderByDirection=DESC&size=100`, {
          headers,
          signal: AbortSignal.timeout(12000),
        }).catch(() => null)
      : Promise.resolve(null),
  ]);

  if (!createdRes.ok) {
    return {
      orders: [],
      cancelled: [],
      warning: `${channel.label}: N11 sipariş çekimi başarısız (HTTP ${createdRes.status}).`,
    };
  }

  const mapN11 = (raw: Record<string, unknown>, isCancelled: boolean): AdapterOrderRecord => {
    const orderNumber = str(raw.orderNumber) || str(raw.id);
    const prefix = channel.codePrefix || "N11-";
    const ship = asRecord(raw.shippingAddress);
    const inv = asRecord(raw.billingAddress);
    const customerName = str(ship.fullName) || str(raw.customerfullName) || "-";
    const invName = str(inv.fullName);
    const dateMs = parseFlexibleDateMs(raw.lastModifiedDate || raw.createDate);
    const lines = asArray(raw.lines).map((line): AdapterOrderLine => {
      const l = asRecord(line);
      return {
        productName: str(l.productName) || str(l.stockCode) || "Ürün",
        barcode: str(l.barcode) || str(l.stockCode),
        verifiedBarcode: str(l.barcode),
        sku: str(l.stockCode),
        variant: str(l.variantAttributes),
        qty: Math.max(1, num(l.quantity, 1)),
      };
    });
    // N11: cargoSenderNumber is the marketplace campaign code required by DHL/MNG (marketPlaceSaleCode)
    const trackingNumber = str(raw.cargoSenderNumber) || str(raw.cargoTrackingNumber);
    const n11CargoTrack = str(raw.cargoTrackingNumber);
    const secondaryTrackingNumber =
      n11CargoTrack && n11CargoTrack.toUpperCase() !== trackingNumber.toUpperCase()
        ? n11CargoTrack
        : "";
    return {
      orderCode: `${prefix}${orderNumber}`,
      rawOrderCode: orderNumber,
      channelId: channel.id,
      channelLabel: channel.label,
      channelProvider: channel.provider,
      channelColor: channel.badgeColor,
      dateStr: formatIstanbulDate(dateMs),
      dateMs,
      processStatus: isCancelled ? "İptal Edildi" : str(raw.shipmentPackageStatus) || "Yeni Sipariş",
      customerName,
      customerSub: invName && invName.toLowerCase() !== customerName.toLowerCase() ? `Fatura: ${invName}` : "",
      addressSummary: [str(ship.address), str(ship.district), str(ship.city)].filter(Boolean).join(" - "),
      cityDistrict: [str(ship.district), str(ship.city)].filter(Boolean).join(" / "),
      phone: str(ship.gsm),
      desi: Math.max(1, lines.reduce((s, l) => s + l.qty, 0)),
      cargo: normalizeCarrierName(str(raw.cargoProviderName)),
      trackingNumber,
      ...(secondaryTrackingNumber ? { secondaryTrackingNumber } : {}),
      shipmentPackageId: str(raw.id),
      isBayi: false,
      isCancelled,
      ...(isCancelled
        ? (() => {
            const firstRawLine = asRecord(asArray(raw.lines)[0]);
            const reason = combineCancelReason(
              str(raw.cancelledBy) || str(firstRawLine.cancelledBy),
              str(raw.cancelReason) || str(raw.reason) || str(firstRawLine.cancelReason) || str(firstRawLine.reason),
            );
            return reason ? { cancelReason: reason } : {};
          })()
        : {}),
      canPrintLabel: !isCancelled && Boolean(trackingNumber),
      labelBlockedReason: !trackingNumber ? "Gönderi kodu bekleniyor" : "",
      totalPrice: num(raw.totalAmount, 0),
      currency: "TRY",
      items: lines,
    };
  };

  const createdJson = asRecord(await createdRes.json().catch(() => ({})));
  const pickingOk = Boolean(pickingRes && pickingRes.ok);
  let pickingJson = pickingOk ? asRecord(await pickingRes!.json().catch(() => ({}))) : {};
  let cancelOk = Boolean(cancelRes && cancelRes.ok);
  let cancelJson: Record<string, unknown> = {};
  if (cancelOk) {
    try {
      cancelJson = asRecord(await cancelRes!.json());
    } catch {
      cancelOk = false;
      cancelJson = {};
    }
  }
  const shippedJson = shippedRes && shippedRes.ok ? asRecord(await shippedRes.json().catch(() => ({}))) : {};
  const deliveredJson = deliveredRes && deliveredRes.ok ? asRecord(await deliveredRes.json().catch(() => ({}))) : {};

  const dedupeN11Items = (items: Record<string, unknown>[]): Record<string, unknown>[] => {
    const seen = new Set<string>();
    const out: Record<string, unknown>[] = [];
    for (const item of items) {
      const key = str(item.id);
      if (key) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      out.push(item);
    }
    return out;
  };

  let createdItems = dedupeN11Items(asArray(createdJson.content).map((item) => asRecord(item)));
  let pickingItems = dedupeN11Items(asArray(pickingJson.content).map((item) => asRecord(item)));
  let incomplete: "limit" | "error" | undefined = !pickingOk ? "error" : undefined;

  const N11_MAX_PAGES = 10;
  const fetchExtraN11Pages = async (
    status: string,
    totalPagesRaw: unknown,
    maxPagesLimit = N11_MAX_PAGES,
  ): Promise<{ items: Record<string, unknown>[]; incomplete?: "limit" | "error" }> => {
    const rawTotalPages = Math.max(1, num(totalPagesRaw, 1));
    const totalPages = Math.min(maxPagesLimit, rawTotalPages);
    let pageIncomplete: "limit" | "error" | undefined = rawTotalPages > maxPagesLimit ? "limit" : undefined;
    if (totalPages <= 1) return { items: [], ...(pageIncomplete ? { incomplete: pageIncomplete } : {}) };
    const pages = await Promise.all(
      Array.from({ length: totalPages - 1 }, (_, idx) =>
        fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=${status}&orderByDirection=DESC&size=100&page=${idx + 1}`, {
          headers,
          signal: AbortSignal.timeout(12000),
        })
          .then(async (r) => {
            if (!r.ok) return { ok: false as const, content: [] as Record<string, unknown>[] };
            try {
              const parsed = asRecord(await r.json());
              return { ok: true as const, content: asArray(parsed.content).map((item) => asRecord(item)) };
            } catch {
              return { ok: false as const, content: [] as Record<string, unknown>[] };
            }
          })
          .catch(() => ({ ok: false as const, content: [] as Record<string, unknown>[] })),
      ),
    );
    const extra: Record<string, unknown>[] = [];
    for (const pg of pages) {
      if (!pg.ok) {
        pageIncomplete = mergeIncomplete(pageIncomplete, "error");
        continue;
      }
      extra.push(...pg.content);
    }
    return { items: extra, ...(pageIncomplete ? { incomplete: pageIncomplete } : {}) };
  };

  const [extraCreated, extraPicking, extraCancelled] = await Promise.all([
    fetchExtraN11Pages("Created", createdJson.totalPages, 10),
    pickingOk
      ? fetchExtraN11Pages("Picking", pickingJson.totalPages, 10)
      : Promise.resolve({ items: [] as Record<string, unknown>[], incomplete: undefined as "limit" | "error" | undefined }),
    cancelOk
      ? fetchExtraN11Pages("Cancelled", cancelJson.totalPages, 3)
      : Promise.resolve({ items: [] as Record<string, unknown>[], incomplete: undefined as "limit" | "error" | undefined }),
  ]);
  if (extraCreated.items.length > 0) createdItems = dedupeN11Items([...createdItems, ...extraCreated.items]);
  if (extraPicking.items.length > 0) pickingItems = dedupeN11Items([...pickingItems, ...extraPicking.items]);
  const cancelledItems = cancelOk
    ? dedupeN11Items([...asArray(cancelJson.content).map((item) => asRecord(item)), ...extraCancelled.items]).filter((item) => {
        const st = str(item.shipmentPackageStatus);
        return !st || st === "Cancelled";
      })
    : [];
  const cancellationCheckFailed = !cancelOk || extraCancelled.incomplete === "error";
  const cancelWarning = cancellationCheckFailed
    ? `${channel.label}: N11 iptal sorgusu başarısız; iptal durumu doğrulanamadı.`
    : undefined;
  const createdIncomplete = extraCreated.incomplete;
  let pickingIncomplete: "limit" | "error" | undefined = !pickingOk ? "error" : extraPicking.incomplete;
  incomplete = mergeIncomplete(createdIncomplete, pickingIncomplete);

  // Weekday-only (Mon-Fri Istanbul) auto-approval: Created -> Picking via N11 UpdateOrder REST API
  if (!opts?.includeAllStatuses && opts?.autoApproveN11Weekdays && createdItems.length > 0 && isIstanbulWeekday(opts?.nowMs)) {
    const approvedLines = await approveN11CreatedPackages(apiBase, headers, createdItems, opts?.nowMs);
    if (approvedLines > 0) {
      try {
        const refreshedPicking = await fetch(`${apiBase}/rest/delivery/v1/shipmentPackages?status=Picking&orderByDirection=DESC&size=100`, {
          headers,
          signal: AbortSignal.timeout(12000),
        });
        if (refreshedPicking.ok) {
          pickingJson = asRecord(await refreshedPicking.json().catch(() => ({})));
          const refreshedFirst = asArray(pickingJson.content).map((item) => asRecord(item));
          const refreshedExtra = await fetchExtraN11Pages("Picking", pickingJson.totalPages);
          pickingItems = dedupeN11Items([...refreshedFirst, ...refreshedExtra.items]);
          pickingIncomplete = refreshedExtra.incomplete;
          incomplete = mergeIncomplete(createdIncomplete, pickingIncomplete);
          const pickingIdSet = new Set(pickingItems.map((p) => str(p.id) || str(p.orderNumber)).filter(Boolean));
          createdItems = createdItems.filter((c) => !pickingIdSet.has(str(c.id) || str(c.orderNumber)));
        }
      } catch {
        // Keep initial snapshot if refresh fails
      }
    }
  }

  const activeIdSet = new Set(
    [...createdItems, ...pickingItems].map((p) => str(p.id) || str(p.orderNumber)).filter(Boolean),
  );
  const prefix = channel.codePrefix || "N11-";
  const shippedRawItems = asArray(shippedJson.content).map((item) => asRecord(item));
  const shippedItems = opts?.includeAllStatuses
    ? shippedRawItems
    : shippedRawItems.filter((item) => {
        const key = str(item.id) || str(item.orderNumber);
        if (key && activeIdSet.has(key)) return false;
        const orderNumber = str(item.orderNumber) || str(item.id);
        const displayOrderCode = `${prefix}${orderNumber}`;
        if (opts?.includeShippedPackageKeys && opts.includeShippedPackageKeys.size > 0 && opts.tenantId) {
          const trackingNumber = str(item.cargoSenderNumber) || str(item.cargoTrackingNumber);
          const pkgKey = buildOrderPackageKey({
            tenantId: opts.tenantId,
            channelId: channel.id,
            rawOrderCode: orderNumber,
            orderCode: displayOrderCode,
            shipmentPackageId: str(item.id),
            trackingNumber,
          });
          if (opts.includeShippedPackageKeys.has(pkgKey)) return true;
        }
        return Boolean(opts?.includeShippedOrderCodes?.has(displayOrderCode));
      });

  const orders = [
    ...createdItems,
    ...pickingItems,
    ...shippedItems,
    ...asArray(deliveredJson.content).map((item) => asRecord(item)),
  ].map((item) => mapN11(item, false));
  const cancelled = cancelledItems.map((item) => mapN11(item, true));
  const warning = combineWarnings(
    incomplete ? formatIncompleteWarning(channel.label, incomplete) : undefined,
    cancelWarning,
  );

  if (opts?.includeAllStatuses) {
    return {
      orders: [...orders, ...cancelled],
      cancelled: [],
      ...(incomplete ? { incomplete } : {}),
      ...(warning ? { warning } : {}),
      ...(cancellationCheckFailed ? { cancellationCheckFailed: true } : {}),
    };
  }

  return {
    orders,
    cancelled,
    ...(incomplete ? { incomplete } : {}),
    ...(warning ? { warning } : {}),
    ...(cancellationCheckFailed ? { cancellationCheckFailed: true } : {}),
  };
}

// ---------- AMAZON SP-API ADAPTER ----------

async function fetchAmazonOrders(
  channel: ResolvedChannelConfig,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  const clientId = (channel.credentials.clientId || "").trim();
  const clientSecret = (channel.credentials.clientSecret || "").trim();
  const refreshToken = (channel.credentials.refreshToken || "").trim();
  const marketplaceId = (channel.credentials.marketplaceId || "A33AVAJ2PDY3EV").trim();
  const endpoint = resolveProviderBaseUrl("amazon", channel.credentials.endpoint || channel.credentials.apiBaseUrl);
  const lwaBase = resolveProviderBaseUrl("amazon_lwa", channel.credentials.tokenBaseUrl);

  if (!clientId || !clientSecret || !refreshToken) {
    return { orders: [], cancelled: [], warning: `${channel.label}: Amazon SP-API bilgileri eksik.` };
  }

  const tokenForm = new URLSearchParams();
  tokenForm.set("grant_type", "refresh_token");
  tokenForm.set("refresh_token", refreshToken);
  tokenForm.set("client_id", clientId);
  tokenForm.set("client_secret", clientSecret);

  const tokenRes = await fetch(`${lwaBase}/auth/o2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: tokenForm.toString(),
    signal: AbortSignal.timeout(12000),
  });
  const tokenJson = asRecord(await tokenRes.json().catch(() => ({})));
  const accessToken = str(tokenJson.access_token);
  if (!tokenRes.ok || !accessToken) {
    return {
      orders: [],
      cancelled: [],
      warning: `${channel.label}: Amazon LWA token alınamadı (HTTP ${tokenRes.status}).`,
    };
  }

  const daysBack = Math.min(365, Math.max(1, opts?.daysBack ?? 14));
  const createdAfter = new Date(Date.now() - daysBack * 24 * 3600 * 1000).toISOString();
  const statuses = opts?.includeAllStatuses
    ? "Pending,Unshipped,PartiallyShipped,Shipped,Canceled"
    : "Unshipped,PartiallyShipped,Canceled";
  const url = `${endpoint}/orders/v0/orders?MarketplaceIds=${encodeURIComponent(marketplaceId)}&OrderStatuses=${statuses}&FulfillmentChannels=MFN&CreatedAfter=${encodeURIComponent(createdAfter)}`;
  const ordRes = await fetch(url, {
    headers: { "x-amz-access-token": accessToken, Accept: "application/json" },
    signal: AbortSignal.timeout(12000),
  });
  if (!ordRes.ok) {
    return {
      orders: [],
      cancelled: [],
      warning: `${channel.label}: Amazon sipariş çekimi başarısız (HTTP ${ordRes.status}).`,
    };
  }

  const ordJson = asRecord(await ordRes.json().catch(() => ({})));
  const firstPayload = asRecord(ordJson.payload);
  const prefix = channel.codePrefix || "AMZ-";
  const AMAZON_MAX_PAGES = 3;
  const seenAmz = new Set<string>();
  const rawOrders: Record<string, unknown>[] = [];
  const ingestAmzOrders = (items: unknown[]) => {
    for (const item of items) {
      const o = asRecord(item);
      const id = str(o.AmazonOrderId);
      if (id) {
        if (seenAmz.has(id)) continue;
        seenAmz.add(id);
      }
      rawOrders.push(o);
    }
  };
  ingestAmzOrders(asArray(firstPayload.Orders));

  let nextToken = str(firstPayload.NextToken);
  let incomplete: "limit" | "error" | undefined;
  for (let page = 2; page <= AMAZON_MAX_PAGES && nextToken; page += 1) {
    const nextUrl = `${endpoint}/orders/v0/orders?MarketplaceIds=${encodeURIComponent(marketplaceId)}&NextToken=${encodeURIComponent(nextToken)}`;
    let pageRes: Response;
    try {
      pageRes = await fetch(nextUrl, {
        headers: { "x-amz-access-token": accessToken, Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
    } catch {
      incomplete = "error";
      nextToken = "";
      break;
    }
    if (!pageRes.ok) {
      incomplete = "error";
      nextToken = "";
      break;
    }
    let pageJson: Record<string, unknown>;
    try {
      pageJson = asRecord(await pageRes.json());
    } catch {
      incomplete = "error";
      nextToken = "";
      break;
    }
    const pagePayload = asRecord(pageJson.payload);
    ingestAmzOrders(asArray(pagePayload.Orders));
    nextToken = str(pagePayload.NextToken);
  }
  if (!incomplete && nextToken) {
    incomplete = "limit";
  }

  const mappedOrders = rawOrders.map((o): AdapterOrderRecord => {
    const id = str(o.AmazonOrderId);
    const ship = asRecord(o.ShippingAddress);
    const dateMs = parseFlexibleDateMs(o.PurchaseDate);
    const rawStatus = str(o.OrderStatus);
    const isCancelled = rawStatus === "Canceled";
    const orderTotal = asRecord(o.OrderTotal);
    return {
      orderCode: `${prefix}${id}`,
      rawOrderCode: id,
      channelId: channel.id,
      channelLabel: channel.label,
      channelProvider: channel.provider,
      channelColor: channel.badgeColor,
      dateStr: formatIstanbulDate(dateMs),
      dateMs,
      processStatus:
        rawStatus === "Unshipped"
          ? "Yeni Sipariş"
          : rawStatus === "Shipped"
            ? "Kargoya Verildi"
            : rawStatus === "Canceled"
              ? "İptal Edildi"
              : rawStatus || "Açık",
      customerName: str(ship.Name) || str(asRecord(o.BuyerInfo).BuyerName) || "Amazon Müşteri",
      customerSub: "",
      addressSummary: [str(ship.AddressLine1), str(ship.City)].filter(Boolean).join(" - "),
      cityDistrict: [str(ship.District || ship.StateOrRegion), str(ship.City)].filter(Boolean).join(" / "),
      phone: str(ship.Phone),
      desi: Math.max(1, num(o.NumberOfItemsUnshipped ?? o.NumberOfItemsShipped, 1)),
      cargo: "Amazon MFN",
      trackingNumber: id,
      shipmentPackageId: id,
      isBayi: false,
      isCancelled,
      canPrintLabel: !isCancelled,
      labelBlockedReason: "",
      totalPrice: num(orderTotal.Amount, 0),
      currency: str(orderTotal.CurrencyCode) || "TRY",
      items: [],
    };
  });

  const warning = incomplete ? formatIncompleteWarning(channel.label, incomplete) : undefined;
  if (opts?.includeAllStatuses) {
    return {
      orders: mappedOrders,
      cancelled: [],
      ...(incomplete ? { incomplete } : {}),
      ...(warning ? { warning } : {}),
    };
  }
  const orders = mappedOrders.filter((r) => !r.isCancelled);
  const cancelled = mappedOrders.filter((r) => r.isCancelled);
  return {
    orders,
    cancelled,
    ...(incomplete ? { incomplete } : {}),
    ...(warning ? { warning } : {}),
  };
}

// ---------- DISPATCHER ----------

export async function fetchOrdersForChannel(
  channel: ResolvedChannelConfig,
  opts?: FetchChannelOrdersOptions,
): Promise<FetchChannelOrdersResult> {
  if (!channel.isEnabled) return { orders: [], cancelled: [] };
  const statusScope = opts?.includeAllStatuses ? "all" : "ops";
  const daysScope = opts?.daysBack ?? 0;
  const isN11ApproveRequest =
    channel.provider === "n11" &&
    !opts?.includeAllStatuses &&
    Boolean(opts?.autoApproveN11Weekdays) &&
    isIstanbulWeekday(opts?.nowMs);
  const tenantScope = opts?.tenantId ?? "";
  const roCacheKey = `${tenantScope}|${channel.id}|${statusScope}|ro|${daysScope}`;
  const approveCacheKey = `${tenantScope}|${channel.id}|${statusScope}|approve|${daysScope}`;
  const cacheKey = isN11ApproveRequest ? approveCacheKey : roCacheKey;

  if (!opts?.forceRefresh) {
    const now = Date.now();
    const cached = CHANNEL_ORDERS_CACHE.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }
    if (channel.provider === "n11" && !isN11ApproveRequest) {
      const approvedCached = CHANNEL_ORDERS_CACHE.get(approveCacheKey);
      if (approvedCached && approvedCached.expiresAt > now) {
        return approvedCached.result;
      }
    }
  }
  try {
    let result: FetchChannelOrdersResult;
    switch (channel.provider) {
      case "tsoft_rest": {
        if (!opts?.tokenCtx) {
          throw new Error("T-Soft REST v1 tokenCtx zorunludur.");
        }
        result = await fetchTsoftOrders(channel, opts.tokenCtx, opts);
        break;
      }
      case "trendyol":
        result = await fetchTrendyolOrders(channel, opts);
        break;
      case "hepsiburada":
        result = await fetchHepsiburadaOrders(channel, opts);
        break;
      case "n11":
        result = await fetchN11Orders(channel, opts);
        break;
      case "amazon":
        result = await fetchAmazonOrders(channel, opts);
        break;
      case "dhl_mng":
      case "hepsijet":
        return { orders: [], cancelled: [] };
    }
    const isOnlyLimitWarning =
      !result.failed &&
      !result.cancellationCheckFailed &&
      result.incomplete === "limit" &&
      result.warning === formatIncompleteWarning(channel.label, "limit");
    if (!result.warning || isOnlyLimitWarning) {
      const entry = { result, expiresAt: Date.now() + CHANNEL_ORDERS_TTL_MS };
      CHANNEL_ORDERS_CACHE.set(cacheKey, entry);
      if (channel.provider === "n11") {
        if (isN11ApproveRequest) {
          CHANNEL_ORDERS_CACHE.set(roCacheKey, entry);
        } else if (opts?.forceRefresh) {
          CHANNEL_ORDERS_CACHE.delete(approveCacheKey);
        }
      }
    }
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { orders: [], cancelled: [], failed: true, warning: `${channel.label}: ${msg}` };
  }
}

export async function testOrderChannelConnection(
  channel: ResolvedChannelConfig,
  tokenCtx: TsoftRestTokenContext,
): Promise<{ ok: boolean; message: string }> {
  try {
    switch (channel.provider) {
      case "tsoft_rest": {
        const res = await fetchTsoftOrders(channel, tokenCtx);
        if (res.warning) return { ok: false, message: res.warning };
        return { ok: true, message: `T-Soft REST v1 doğrulandı (${res.orders.length} bekleyen sipariş).` };
      }
      case "trendyol": {
        const res = await fetchTrendyolOrders(channel);
        if (res.warning) return { ok: false, message: res.warning };
        return { ok: true, message: `Trendyol bağlantısı başarılı (${res.orders.length} aktif sipariş).` };
      }
      case "hepsiburada": {
        const res = await fetchHepsiburadaOrders(channel);
        if (res.warning) return { ok: false, message: res.warning };
        return { ok: true, message: `Hepsiburada bağlantısı başarılı (${res.orders.length} aktif paket).` };
      }
      case "n11": {
        const res = await fetchN11Orders(channel);
        if (res.warning) return { ok: false, message: res.warning };
        return { ok: true, message: `N11 bağlantısı başarılı (${res.orders.length} aktif paket).` };
      }
      case "amazon": {
        const res = await fetchAmazonOrders(channel);
        if (res.warning) return { ok: false, message: res.warning };
        return { ok: true, message: `Amazon SP-API bağlantısı başarılı (${res.orders.length} aktif sipariş).` };
      }
      case "dhl_mng":
        return await testDhlMngConnection(channel);
      case "hepsijet":
        return await testHepsijetConnection(channel);
    }
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

export function buildFallbackLabelData(order: AdapterOrderRecord): CargoLabelFallbackData {
  return {
    orderCode: order.orderCode,
    trackingNumber: order.trackingNumber || order.rawOrderCode,
    cargo: order.cargo,
    channelLabel: order.channelLabel,
    customerName: order.customerName,
    customerSub: order.customerSub,
    addressSummary: order.addressSummary,
    phone: order.phone,
    desi: order.desi,
    items: order.items.map((i) => ({ name: i.productName, variant: i.variant, qty: i.qty })),
  };
}

export function toOrderLineDetails(items: readonly AdapterOrderLine[]): OrderLineItemDetail[] {
  return items.map((i) => ({
    productName: i.productName,
    barcode: i.barcode,
    sku: i.sku,
    variant: i.variant,
    qty: i.qty,
    scannedQty: 0,
    scannedAt: null,
  }));
}
