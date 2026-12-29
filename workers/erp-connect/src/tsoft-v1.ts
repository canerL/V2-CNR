import type { CatalogImageItem } from "@omni-commerce/shared-contracts";
import { normalizeStoreDomain } from "./tsoft-v3.js";

interface CachedV1Token {
  readonly token: string;
  readonly expiresAtMs: number;
}

const v1TokenCache = new Map<string, CachedV1Token>();
const v1GroupCodeCache = new Map<string, { readonly code: string; readonly expiresAtMs: number }>();

export interface TSoftV1ProductExtras {
  readonly categoryIds: readonly string[];
  readonly primaryCategoryId?: string;
  readonly dealerPrice?: number;
  readonly dealerActive?: boolean;
  readonly dealerDebug?: string;
  readonly images?: readonly CatalogImageItem[];
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractTsoftV1Message(payload: Record<string, unknown>): string {
  const rawMsg = payload.message;
  const items = Array.isArray(rawMsg) ? rawMsg : rawMsg ? [rawMsg] : [];
  const parts: string[] = [];
  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) continue;
    const code = String(rec.code ?? "").trim();
    const texts = Array.isArray(rec.text) ? rec.text.map((t) => String(t).trim()).filter(Boolean) : [];
    const singleText = typeof rec.text === "string" ? rec.text.trim() : "";
    const text = texts.length > 0 ? texts.join(" ") : singleText;
    if (code === "AUI002") {
      parts.push("Geçersiz REST v1 webservis kullanıcı adı veya şifre (AUI002).");
    } else if (code === "AUI007") {
      parts.push("Mağazada REST v1 webservis lisansı aktif değil (AUI007).");
    } else if (code === "AUI008") {
      parts.push("Webservis kullanıcısı pasif durumda (AUI008).");
    } else if (code === "AUI0010") {
      parts.push("Sunucu IP adresi REST v1 için yetkili değil (AUI0010).");
    } else if (code || text) {
      parts.push([code, text].filter(Boolean).join(": "));
    }
  }
  return parts.join(" ").trim();
}

function parseV1ExpirationMs(rawExp: unknown): number {
  const fallback = Date.now() + 10 * 60_000;
  if (typeof rawExp === "number" && Number.isFinite(rawExp)) {
    const ms = rawExp > 1e12 ? rawExp : rawExp * 1000;
    return ms > Date.now() + 30_000 ? ms - 30_000 : fallback;
  }
  if (typeof rawExp === "string" && rawExp.trim()) {
    const trimmed = rawExp.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      const ms = n > 1e12 ? n : n * 1000;
      return ms > Date.now() + 30_000 ? ms - 30_000 : fallback;
    }
    const parsed = Date.parse(trimmed.replace(" ", "T"));
    if (Number.isFinite(parsed) && parsed > Date.now() + 30_000) {
      return parsed - 30_000;
    }
  }
  return fallback;
}

export async function tsoftV1Login(
  storeDomain: string,
  username: string,
  password: string,
  forceRefresh = false,
): Promise<string> {
  const domain = normalizeStoreDomain(storeDomain);
  const user = username.trim();
  const pass = password.trim();
  if (!user || !pass) {
    throw new Error("REST v1 kullanıcı adı ve şifre boş olamaz.");
  }

  const cacheKey = `${domain}::${user}`;
  if (!forceRefresh) {
    const cached = v1TokenCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached.token;
    }
  }

  const url = `https://${domain}/rest1/auth/login/${encodeURIComponent(user)}`;
  const body = new URLSearchParams({ pass });
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: body.toString(),
  });

  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`REST v1 giriş yanıtı JSON değil (HTTP ${res.status}).`);
  }

  const dataArr = Array.isArray(json.data) ? json.data : json.data ? [json.data] : [];
  const first = asRecord(dataArr[0]);
  const token = typeof first?.token === "string" ? first.token.trim() : "";

  if (!res.ok || json.success === false || !token) {
    const detail = extractTsoftV1Message(json) || `REST v1 girişi başarısız (HTTP ${res.status}).`;
    throw new Error(detail);
  }

  const expiresAtMs = parseV1ExpirationMs(first?.expirationTime);
  v1TokenCache.set(cacheKey, { token, expiresAtMs });
  return token;
}

export async function tsoftV1TestConnection(
  storeDomain: string,
  username: string,
  password: string,
): Promise<{ readonly ok: true; readonly message: string }> {
  await tsoftV1Login(storeDomain, username, password, true);
  return {
    ok: true,
    message: "T-Soft REST v1 oturumu başarıyla doğrulandı.",
  };
}

async function tsoftV1Post(
  storeDomain: string,
  path: string,
  params: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  const domain = normalizeStoreDomain(storeDomain);
  const url = `https://${domain}/rest1/${path.replace(/^\/+/, "")}`;
  const body = new URLSearchParams(params);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: body.toString(),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    return json;
  } catch {
    return null;
  }
}

function normalizeNumericId(val: unknown): string {
  const raw = String(val ?? "").trim();
  if (!raw) return "";
  if (/^\d+$/.test(raw)) return raw;
  // T-Soft REST v1 sometimes prefixes category codes as "T123"
  const prefixed = /^T(\d+)$/i.exec(raw);
  if (prefixed?.[1]) return prefixed[1];
  return "";
}

function collectCategoryIdsFromValue(val: unknown, out: Set<string>): void {
  if (val === null || val === undefined) return;
  if (typeof val === "number" || typeof val === "string") {
    const str = String(val).trim();
    if (!str) return;
    if (str.includes(",") || str.includes(";") || str.includes("|")) {
      for (const part of str.split(/[,;|]+/)) {
        const id = normalizeNumericId(part);
        if (id) out.add(id);
      }
      return;
    }
    const id = normalizeNumericId(str);
    if (id) out.add(id);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) {
      collectCategoryIdsFromValue(item, out);
    }
    return;
  }
  const rec = asRecord(val);
  if (rec) {
    for (const key of ["CategoryId", "categoryId", "CATEGORY_ID", "CategoryCode", "categoryCode", "id", "Id"]) {
      const id = normalizeNumericId(rec[key]);
      if (id) {
        out.add(id);
        break;
      }
    }
  }
}

function parseNonNegativePrice(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return val;
  if (typeof val === "string" && val.trim()) {
    const cleaned = val.trim().replace(",", ".");
    const num = Number(cleaned);
    if (Number.isFinite(num) && num >= 0) return num;
  }
  return undefined;
}

function parseBooleanFlag(val: unknown): boolean | undefined {
  if (val === undefined || val === null || val === "") return undefined;
  if (typeof val === "boolean") return val;
  if (typeof val === "number") return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (s === "1" || s === "true" || s === "yes" || s === "aktif" || s === "active") return true;
  if (s === "0" || s === "false" || s === "no" || s === "pasif" || s === "passive") return false;
  return undefined;
}

async function resolveV1CustomerGroupCode(
  storeDomain: string,
  token: string,
  dealerGroupId: string,
  dealerGroupName?: string,
): Promise<string> {
  const digits = dealerGroupId.replace(/\D/g, "");
  if (!digits) return "";
  const cacheKey = `${normalizeStoreDomain(storeDomain)}::${digits}`;
  const cached = v1GroupCodeCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.code;
  }
  const fallback = `T${digits}`;
  const nameNeedle = (dealerGroupName ?? "").trim().toLocaleLowerCase("tr");
  const endpoints = ["customer/getCustomerGroups", "customer/getCustomerGroup", "customer/getGroups"];
  for (const ep of endpoints) {
    try {
      const res = await tsoftV1Post(storeDomain, ep, { token, limit: "200" });
      const items = Array.isArray(res?.data) ? res.data : [];
      if (items.length === 0) continue;
      for (const item of items) {
        const rec = asRecord(item);
        if (!rec) continue;
        const id = normalizeNumericId(rec.GroupId ?? rec.CustomerGroupId ?? rec.Id ?? rec.id);
        const recName = String(rec.Name ?? rec.GroupName ?? rec.CustomerGroupName ?? rec.Title ?? "").trim().toLocaleLowerCase("tr");
        if (id !== digits && (!nameNeedle || recName !== nameNeedle)) continue;
        const code = String(rec.GroupCode ?? rec.CustomerGroupCode ?? rec.Code ?? rec.WsCode ?? "").trim();
        if (code) {
          v1GroupCodeCache.set(cacheKey, { code, expiresAtMs: Date.now() + 15 * 60_000 });
          return code;
        }
      }
    } catch {
      // try next
    }
  }
  v1GroupCodeCache.set(cacheKey, { code: fallback, expiresAtMs: Date.now() + 5 * 60_000 });
  return fallback;
}

function matchesDealerGroup(
  rawIdOrCode: unknown,
  targetDigits: string,
  targetCodesUpper: ReadonlySet<string>,
): boolean {
  const str = String(rawIdOrCode ?? "").trim();
  if (!str) return false;
  if (targetCodesUpper.has(str.toUpperCase())) return true;
  return normalizeNumericId(str) === targetDigits;
}

function extractDealerExtrasFromProduct(
  product: Record<string, unknown>,
  dealerGroupId: string,
  resolvedGroupCode?: string,
): { readonly dealerPrice?: number; readonly dealerActive?: boolean; readonly dealerDebug?: string } {
  if (!dealerGroupId) return {};
  const targetDigits = dealerGroupId.replace(/\D/g, "");
  if (!targetDigits) return {};

  const targetCodesUpper = new Set<string>([`T${targetDigits}`, targetDigits]);
  if (resolvedGroupCode?.trim()) {
    targetCodesUpper.add(resolvedGroupCode.trim().toUpperCase());
  }

  let dealerPrice: number | undefined;
  let dealerActive: boolean | undefined;

  const inspectEntry = (entry: unknown): void => {
    if (entry === null || entry === undefined) return;
    const directNum = parseNonNegativePrice(entry);
    if (directNum !== undefined) {
      dealerPrice = directNum;
      return;
    }
    const rec = asRecord(entry);
    if (!rec) return;
    const p = parseNonNegativePrice(
      rec.DiscountedPrice ??
        rec.DiscountedSellingPrice ??
        rec.SellingPrice ??
        rec.FinalPrice ??
        rec.ManuelPrice ??
        rec.ManualPrice ??
        rec.GroupPrice ??
        rec.ProductPrice ??
        rec.NetPrice ??
        rec.SpecialPrice ??
        rec.SpecialPriceValue ??
        rec.specialPriceValue ??
        rec.Price ??
        rec.Amount ??
        rec.Value,
    );
    if (p !== undefined) {
      dealerPrice = p;
    }
    const flag = parseBooleanFlag(
      rec.IsVisible ?? rec.Visible ?? rec.Visibility ?? rec.IsActive ?? rec.Active ?? rec.Status,
    );
    if (flag !== undefined) {
      dealerActive = flag;
    }
  };

  // 1. Direct keys on product (including dynamic scan for resolved group code)
  for (const [k, v] of Object.entries(product)) {
    const kUpper = k.toUpperCase();
    if (
      targetCodesUpper.has(kUpper) ||
      Array.from(targetCodesUpper).some(
        (code) => kUpper === `PRICE_${code}` || kUpper === `CUSTOMERGROUPPRICE_${code}` || kUpper === `SPECIALPRICE_${code}`,
      ) ||
      k === "CustomerGroupPrice"
    ) {
      inspectEntry(v);
    }
  }

  // 2. Array or map containers for customer group / special prices
  const priceListCandidates = [
    product.DiscountedPrices,
    product.SpecialPrices,
    product.CustomerGroupPrices,
    product.CustomerGroupSpecialPrices,
    product.ProductPrices,
    product.GroupPrices,
    product.PriceList,
  ];
  for (const list of priceListCandidates) {
    if (Array.isArray(list)) {
      for (const entry of list) {
        const rec = asRecord(entry);
        if (!rec) continue;
        const gMatch =
          matchesDealerGroup(rec.CustomerGroupCode, targetDigits, targetCodesUpper) ||
          matchesDealerGroup(rec.GroupCode, targetDigits, targetCodesUpper) ||
          matchesDealerGroup(rec.Code, targetDigits, targetCodesUpper) ||
          matchesDealerGroup(
            rec.CustomerGroupId ?? rec.GroupId ?? rec.customerGroupId ?? rec.groupId ?? rec.Id,
            targetDigits,
            targetCodesUpper,
          );
        if (!gMatch) continue;
        inspectEntry(rec);
      }
    } else {
      const mapRec = asRecord(list);
      if (mapRec) {
        for (const [mk, mv] of Object.entries(mapRec)) {
          if (matchesDealerGroup(mk, targetDigits, targetCodesUpper)) {
            inspectEntry(mv);
          }
        }
      }
    }
  }

  // 3. Official REST v1 field: CustomerGroupDisplay.
  // T-Soft stores dash-wrapped numeric IDs like "-0--2--9-" (or delimited codes like "T9|T28").
  if (typeof product.CustomerGroupDisplay === "string" && product.CustomerGroupDisplay.trim()) {
    const disp = product.CustomerGroupDisplay.trim();
    const numericTokens: readonly string[] = disp.match(/\d+/g) ?? [];
    const codeParts = disp
      .split(/[,;|\s]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (numericTokens.length > 0 || codeParts.length > 0) {
      const matchedById = numericTokens.includes(targetDigits);
      const matchedByCode = codeParts.some((p) => matchesDealerGroup(p, targetDigits, targetCodesUpper));
      dealerActive = matchedById || matchedByCode;
    }
  }

  const visibilityCandidates = [
    product.CustomerGroupVisibility,
    product.CustomerGroups,
    product.VisibleCustomerGroups,
  ];
  for (const list of visibilityCandidates) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string" || typeof entry === "number") {
        if (matchesDealerGroup(entry, targetDigits, targetCodesUpper)) {
          dealerActive = true;
        }
        continue;
      }
      const rec = asRecord(entry);
      if (!rec) continue;
      const gMatch =
        matchesDealerGroup(rec.CustomerGroupCode ?? rec.GroupCode ?? rec.Code, targetDigits, targetCodesUpper) ||
        matchesDealerGroup(
          rec.CustomerGroupId ?? rec.GroupId ?? rec.customerGroupId ?? rec.groupId ?? rec.Id,
          targetDigits,
          targetCodesUpper,
        );
      if (!gMatch) continue;
      const flag = parseBooleanFlag(rec.Status ?? rec.IsActive ?? rec.Visible ?? rec.Visibility ?? rec.Active);
      dealerActive = flag !== undefined ? flag : true;
    }
  }

  // If a special price was returned without an explicit visibility flag, infer active from price > 0
  if (dealerActive === undefined && dealerPrice !== undefined) {
    dealerActive = dealerPrice > 0;
  }

  const debugParts: string[] = [`grp=${resolvedGroupCode || `T${targetDigits}`}`];
  for (const [k, v] of Object.entries(product)) {
    if (/(?:group|special|dealer|display)/i.test(k) && !/^(?:DisplayWithVat|VendorDisplayOnly)$/i.test(k)) {
      const raw = typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
      debugParts.push(`${k}=${raw.slice(0, 70)}`);
    }
  }
  const dealerDebug = debugParts.join(" | ").slice(0, 260);

  return {
    ...(dealerPrice !== undefined ? { dealerPrice } : {}),
    ...(dealerActive !== undefined ? { dealerActive } : {}),
    dealerDebug,
  };
}

export async function tsoftV1FetchProductExtras(
  storeDomain: string,
  username: string,
  password: string,
  externalProductId: string,
  productCode?: string,
  dealerGroupId?: string,
  dealerGroupName?: string,
): Promise<TSoftV1ProductExtras> {
  const user = username.trim();
  const pass = password.trim();
  if (!user || !pass || !externalProductId.trim()) {
    return { categoryIds: [] };
  }

  try {
    let token = await tsoftV1Login(storeDomain, user, pass);
    const prodId = externalProductId.trim();
    const resolvedGroupCode = dealerGroupId
      ? await resolveV1CustomerGroupCode(storeDomain, token, dealerGroupId, dealerGroupName)
      : "";
    const dealerDigits = dealerGroupId?.replace(/\D/g, "") ?? "";
    const customerGroupParam = Array.from(
      new Set([resolvedGroupCode, dealerDigits ? `T${dealerDigits}` : ""].filter(Boolean)),
    ).join("|");

    const tryFetchProduct = async (authToken: string): Promise<Record<string, unknown> | null> => {
      const commonParams: Record<string, string> = {
        token: authToken,
        limit: "5",
        FetchAllCategories: "true",
        FetchRelatedProducts: "true",
        FetchDiscountedPrice: "true",
        FetchDiscountedPriceDetail: "true",
        FetchImageUrls: "true",
        ...(customerGroupParam ? { CustomerGroupCode: customerGroupParam } : {}),
      };

      const queries: Array<{ path: string; params: Record<string, string> }> = [];
      if (productCode?.trim()) {
        queries.push({
          path: "product/get",
          params: { ...commonParams, f: `ProductCode|${productCode.trim()}|equal` },
        });
      }
      queries.push(
        {
          path: "product/get",
          params: { ...commonParams, f: `ProductId|${prodId}|equal` },
        },
        {
          path: "product/getProducts",
          params: { ...commonParams, ProductId: prodId },
        },
        {
          path: "product/getProducts",
          params: { ...commonParams, f: `ProductId|${prodId}|equal` },
        },
      );
      if (productCode?.trim()) {
        queries.push({
          path: "product/getProducts",
          params: { ...commonParams, ProductCode: productCode.trim() },
        });
      }

      for (const q of queries) {
        const res = await tsoftV1Post(storeDomain, q.path, q.params);
        if (!res) continue;
        if (res.success === false) {
          const msg = extractTsoftV1Message(res);
          if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
            return { __tokenExpired: true };
          }
          continue;
        }
        const items = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        for (const item of items) {
          const rec = asRecord(item);
          if (!rec) continue;
          const recId = normalizeNumericId(rec.ProductId ?? rec.Id ?? rec.id);
          if (!recId || recId === prodId) {
            return rec;
          }
        }
      }
      return null;
    };

    let product = await tryFetchProduct(token);
    if (product?.__tokenExpired) {
      token = await tsoftV1Login(storeDomain, user, pass, true);
      product = await tryFetchProduct(token);
    }

    const catSet = new Set<string>();
    let primaryCategoryId: string | undefined;

    if (product && !product.__tokenExpired) {
      const defCat = normalizeNumericId(
        product.DefaultCategoryId ?? product.defaultCategoryId ?? product.DefaultCategoryCode,
      );
      if (defCat) {
        primaryCategoryId = defCat;
        catSet.add(defCat);
      }

      collectCategoryIdsFromValue(product.Categories, catSet);
      collectCategoryIdsFromValue(product.AllCategories, catSet);
      collectCategoryIdsFromValue(product.CategoryList, catSet);
      collectCategoryIdsFromValue(product.CategoryIds, catSet);
      collectCategoryIdsFromValue(product.CategoryCodes, catSet);
      collectCategoryIdsFromValue(product.AdditionalCategories, catSet);
      collectCategoryIdsFromValue(product.ExtraCategories, catSet);
    }

    if (catSet.size <= 1) {
      const catRes = await tsoftV1Post(storeDomain, "product/getProductCategories", {
        token,
        ProductId: prodId,
      });
      if (catRes && catRes.success !== false) {
        collectCategoryIdsFromValue(catRes.data, catSet);
      }
    }

    const dealerExtras =
      product && !product.__tokenExpired && dealerGroupId
        ? extractDealerExtrasFromProduct(product, dealerGroupId, resolvedGroupCode)
        : {};

    let v1Images = product && !product.__tokenExpired ? extractV1ProductImages(storeDomain, product) : [];
    const resolvedCode = String(product?.ProductCode ?? productCode ?? "").trim();
    if (v1Images.length === 0 && resolvedCode) {
      const byCodeRes = await tsoftV1Post(storeDomain, `product/getProductByCode/${encodeURIComponent(resolvedCode)}`, {
        token,
        FetchImageUrls: "true",
      });
      if (byCodeRes && byCodeRes.success !== false) {
        const items = Array.isArray(byCodeRes.data) ? byCodeRes.data : byCodeRes.data ? [byCodeRes.data] : [];
        for (const item of items) {
          const rec = asRecord(item);
          if (!rec) continue;
          const imgs = extractV1ProductImages(storeDomain, rec);
          if (imgs.length > 0) {
            v1Images = imgs;
            break;
          }
        }
      }
    }

    return {
      categoryIds: Array.from(catSet),
      ...(primaryCategoryId ? { primaryCategoryId } : {}),
      ...(v1Images.length > 0 ? { images: v1Images } : {}),
      ...dealerExtras,
    };
  } catch {
    return { categoryIds: [] };
  }
}

export interface TSoftV1BatchProductExtras {
  readonly dealerActive?: boolean;
  readonly dealerPrice?: number;
  readonly images?: readonly CatalogImageItem[];
}

export async function tsoftV1FetchProductsDealerBatch(
  storeDomain: string,
  username: string,
  password: string,
  productIds: readonly string[],
  dealerGroupId?: string,
  dealerGroupName?: string,
): Promise<Map<string, TSoftV1BatchProductExtras>> {
  const result = new Map<string, TSoftV1BatchProductExtras>();
  const user = username.trim();
  const pass = password.trim();
  const uniqueIds = Array.from(
    new Set(productIds.map((id) => normalizeNumericId(id)).filter(Boolean)),
  );
  if (!user || !pass || uniqueIds.length === 0) {
    return result;
  }

  try {
    let token = await tsoftV1Login(storeDomain, user, pass);
    const resolvedGroupCode = dealerGroupId
      ? await resolveV1CustomerGroupCode(storeDomain, token, dealerGroupId, dealerGroupName)
      : "";
    const dealerDigits = dealerGroupId?.replace(/\D/g, "") ?? "";
    const customerGroupParam = Array.from(
      new Set([resolvedGroupCode, dealerDigits ? `T${dealerDigits}` : ""].filter(Boolean)),
    ).join("|");

    const fetchChunk = async (
      authToken: string,
      chunkIds: readonly string[],
    ): Promise<{ readonly items: readonly Record<string, unknown>[]; readonly tokenExpired: boolean }> => {
      const commonParams: Record<string, string> = {
        token: authToken,
        ProductIds: chunkIds.join("|"),
        limit: String(Math.min(500, Math.max(chunkIds.length, 50))),
        FetchImageUrls: "true",
        ...(customerGroupParam ? { CustomerGroupCode: customerGroupParam } : {}),
      };

      const paths = ["product/get", "product/getProducts"];
      for (const path of paths) {
        const res = await tsoftV1Post(storeDomain, path, commonParams);
        if (!res) continue;
        if (res.success === false) {
          const msg = extractTsoftV1Message(res);
          if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
            return { items: [], tokenExpired: true };
          }
          continue;
        }
        const rawItems = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        const records = rawItems
          .map((item) => asRecord(item))
          .filter((rec): rec is Record<string, unknown> => rec !== null);
        return { items: records, tokenExpired: false };
      }
      return { items: [], tokenExpired: false };
    };

    const chunkSize = 200;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const chunk = uniqueIds.slice(i, i + chunkSize);
      let chunkRes = await fetchChunk(token, chunk);
      if (chunkRes.tokenExpired) {
        token = await tsoftV1Login(storeDomain, user, pass, true);
        chunkRes = await fetchChunk(token, chunk);
      }
      for (const rec of chunkRes.items) {
        const recId = normalizeNumericId(rec.ProductId ?? rec.Id ?? rec.id);
        if (!recId) continue;
        const dealerExtras = dealerGroupId
          ? extractDealerExtrasFromProduct(rec, dealerGroupId, resolvedGroupCode)
          : {};
        const imgs = extractV1ProductImages(storeDomain, rec);
        result.set(recId, {
          ...(dealerExtras.dealerActive !== undefined ? { dealerActive: dealerExtras.dealerActive } : {}),
          ...(dealerExtras.dealerPrice !== undefined ? { dealerPrice: dealerExtras.dealerPrice } : {}),
          ...(imgs.length > 0 ? { images: imgs } : {}),
        });
      }
    }
  } catch {
    // non-fatal batch fallback
  }

  return result;
}

function normalizeV1ImageUrl(storeDomain: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const domain = normalizeStoreDomain(storeDomain);
  let url = trimmed;
  if (url.startsWith("//")) {
    url = `https:${url}`;
  } else if (/^http:\/\//i.test(url)) {
    url = url.replace(/^http:\/\//i, "https://");
  } else if (!/^https?:\/\//i.test(url)) {
    url = `https://${domain}/${url.replace(/^\/+/, "")}`;
  }
  return url.replace(/ /g, "%20");
}

function extractV1ProductImages(storeDomain: string, product: Record<string, unknown>): readonly CatalogImageItem[] {
  const collected: Array<{ url: string; order: number }> = [];
  const seen = new Set<string>();

  const pushUrl = (raw: unknown, order: number): void => {
    if (typeof raw !== "string") return;
    const normalized = normalizeV1ImageUrl(storeDomain, raw);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    collected.push({ url: normalized, order });
  };

  const rawList = product.ImageUrls ?? product.imageUrls ?? product.Images ?? product.images;
  if (Array.isArray(rawList)) {
    rawList.forEach((entry, idx) => {
      if (typeof entry === "string") {
        pushUrl(entry, idx);
        return;
      }
      const rec = asRecord(entry);
      if (!rec) return;
      const urlCandidate =
        rec.Original ?? rec.Big ?? rec.Large ?? rec.ImageUrl ?? rec.ImageUrls ?? rec.Url ?? rec.url ?? rec.Path ?? rec.path;
      const listNo = Number(rec.ListNo ?? rec.listNo ?? rec.Order ?? rec.order ?? idx);
      pushUrl(urlCandidate, Number.isFinite(listNo) ? listNo : idx);
    });
  } else if (typeof rawList === "string" && rawList.trim()) {
    try {
      const parsed = JSON.parse(rawList) as unknown;
      if (Array.isArray(parsed)) {
        parsed.forEach((entry, idx) => {
          if (typeof entry === "string") pushUrl(entry, idx);
          else {
            const rec = asRecord(entry);
            if (rec) {
              const urlCandidate = rec.Original ?? rec.Big ?? rec.Large ?? rec.ImageUrl ?? rec.ImageUrls ?? rec.Url ?? rec.url ?? rec.Path;
              const listNo = Number(rec.ListNo ?? rec.Order ?? idx);
              pushUrl(urlCandidate, Number.isFinite(listNo) ? listNo : idx);
            }
          }
        });
      }
    } catch {
      pushUrl(rawList, 0);
    }
  }

  if (collected.length === 0) {
    pushUrl(product.ImageUrl ?? product.imageUrl ?? product.DefaultImageUrl, 0);
  }

  collected.sort((a, b) => a.order - b.order);
  return collected.map((item, idx) => ({
    id: `v1_img_${idx}`,
    url: item.url,
    sortOrder: idx,
    isCover: idx === 0,
  }));
}

function mergeCustomerGroupDisplay(existingDisplay: string, targetGroupId: string, enable: boolean): string {
  const target = targetGroupId.replace(/\D/g, "");
  const ids = new Set<string>(existingDisplay.match(/\d+/g) ?? []);
  if (ids.size === 0) {
    ids.add("0");
  }
  if (target) {
    if (enable) {
      ids.add(target);
    } else {
      ids.delete(target);
    }
  }
  return Array.from(ids)
    .sort((a, b) => Number(a) - Number(b))
    .map((id) => `-${id}-`)
    .join("");
}

export async function tsoftV1UpdateDealerVisibilityAndPrice(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly externalProductId: string;
  readonly productCode?: string;
  readonly dealerGroupId: string;
  readonly dealerGroupName?: string;
  readonly dealerActive: boolean;
  readonly dealerPrice?: number;
}): Promise<{
  readonly verified: boolean;
  readonly updatedDisplay: string;
  readonly priceUpdated: boolean;
  readonly priceDebug?: string;
  readonly lastErrorMsg?: string;
}> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const prodId = params.externalProductId.trim();
  const groupDigits = params.dealerGroupId.replace(/\D/g, "");
  if (!user || !pass) {
    throw new Error("T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil.");
  }
  if (!prodId && !params.productCode?.trim()) {
    throw new Error("T-Soft ürün ID veya ürün kodu bulunamadı.");
  }
  if (!groupDigits) {
    throw new Error("Geçerli bayi üye grubu ID'si bulunamadı.");
  }

  let token = await tsoftV1Login(params.storeDomain, user, pass);

  const fetchCurrentProduct = async (authToken: string): Promise<Record<string, unknown> | null> => {
    const queries: Array<{ path: string; qParams: Record<string, string> }> = [];
    if (params.productCode?.trim()) {
      queries.push({
        path: "product/get",
        qParams: { token: authToken, limit: "5", f: `ProductCode|${params.productCode.trim()}|equal` },
      });
    }
    if (prodId) {
      queries.push(
        {
          path: "product/get",
          qParams: { token: authToken, limit: "5", f: `ProductId|${prodId}|equal` },
        },
        {
          path: "product/getProducts",
          qParams: { token: authToken, limit: "5", ProductId: prodId },
        },
      );
    }
    for (const q of queries) {
      const res = await tsoftV1Post(params.storeDomain, q.path, q.qParams);
      if (!res) continue;
      if (res.success === false) {
        const msg = extractTsoftV1Message(res);
        if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
          return { __tokenExpired: true };
        }
        continue;
      }
      const items = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
      for (const item of items) {
        const rec = asRecord(item);
        if (!rec) continue;
        const recId = normalizeNumericId(rec.ProductId ?? rec.Id ?? rec.id);
        if (!prodId || !recId || recId === prodId) {
          return rec;
        }
      }
    }
    return null;
  };

  let currentProduct = await fetchCurrentProduct(token);
  if (currentProduct?.__tokenExpired) {
    token = await tsoftV1Login(params.storeDomain, user, pass, true);
    currentProduct = await fetchCurrentProduct(token);
  }

  const resolvedProductCode =
    (typeof currentProduct?.ProductCode === "string" && currentProduct.ProductCode.trim()) ||
    params.productCode?.trim() ||
    "";
  if (!resolvedProductCode) {
    throw new Error(`T-Soft (#${prodId}) ürün kodu REST v1 üzerinden okunamadı.`);
  }

  const currentDisplay =
    typeof currentProduct?.CustomerGroupDisplay === "string" ? currentProduct.CustomerGroupDisplay : "";
  const existingIds = Array.from(new Set(currentDisplay.match(/\d+/g) ?? []));
  const preservedIds = existingIds.filter((id) => id !== groupDigits);
  if (preservedIds.length === 0) {
    // [Ziyaretçiler] (ID: 0) varsayılan müşteri grubu asla kazara düşürülmemeli
    preservedIds.push("0");
  }

  const idSet = new Set<string>(preservedIds);
  if (params.dealerActive) {
    idSet.add(groupDigits);
  } else {
    idSet.delete(groupDigits);
  }
  const sortedIds = Array.from(idSet).sort((a, b) => Number(a) - Number(b));

  // T-Soft'ta [Ziyaretçiler] grubunun kodu "T0" değil "TZ0"dır (ID: 0, display: -0-).
  // "T0" gönderildiğinde T-Soft bu kodu tanımayıp Ziyaretçiler grubunu pasife düşürür.
  const formatCandidates = Array.from(
    new Set([
      sortedIds.map((id) => (id === "0" ? "TZ0" : `T${id}`)).join("|"),
      sortedIds.map((id) => `-${id}-`).join(""),
      sortedIds.join("|"),
      sortedIds.map((id) => (id === "0" ? "0" : `T${id}`)).join("|"),
    ]),
  );

  const checkLiveMatches = async (): Promise<{
    matched: boolean;
    liveDisplay: string;
    preservedOk: boolean;
  }> => {
    const afterProd = await fetchCurrentProduct(token);
    const liveDisp = typeof afterProd?.CustomerGroupDisplay === "string" ? afterProd.CustomerGroupDisplay : "";
    const liveIds: readonly string[] = liveDisp.match(/\d+/g) ?? [];
    const isNowActive = liveIds.includes(groupDigits);
    const preservedOk = preservedIds.every((pid) => liveIds.includes(pid));
    return {
      matched: isNowActive === params.dealerActive && preservedOk,
      liveDisplay: liveDisp,
      preservedOk,
    };
  };

  let verified = false;
  let finalDisplay = currentDisplay;
  let lastErrorMsg = "";
  let priceUpdated = false;
  let priceDebug = "";

  // 1. Adım: Önce yalnızca hedef üye grubuna dokunan product/updateCustomerGroupPrice endpoint'ini çalıştır.
  // Bu çağrı [Ziyaretçiler] dahil diğer gruplara dokunmadan sadece ilgili grubun görünürlüğünü ve fiyatını günceller.
  const resolvedGroupCode = await resolveV1CustomerGroupCode(
    params.storeDomain,
    token,
    groupDigits,
    params.dealerGroupName,
  );
  const groupCode = resolvedGroupCode || (groupDigits === "0" ? "TZ0" : `T${groupDigits}`);
  const hasDealerPrice = params.dealerActive && typeof params.dealerPrice === "number" && params.dealerPrice > 0;
  const priceRow: Record<string, unknown> = hasDealerPrice
    ? {
        ProductCode: resolvedProductCode,
        CustomerGroupCode: groupCode,
        DiscountType: "",
        Percentage: "",
        DiscountedPrice: String(Number(params.dealerPrice!.toFixed(2))),
        IsVisible: true,
      }
    : {
        ProductCode: resolvedProductCode,
        CustomerGroupCode: groupCode,
        IsVisible: params.dealerActive,
      };

  let priceRes = await tsoftV1Post(params.storeDomain, "product/updateCustomerGroupPrice", {
    token,
    data: JSON.stringify([priceRow]),
  });
  if (priceRes?.success === false) {
    const msg = extractTsoftV1Message(priceRes);
    if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
      token = await tsoftV1Login(params.storeDomain, user, pass, true);
      priceRes = await tsoftV1Post(params.storeDomain, "product/updateCustomerGroupPrice", {
        token,
        data: JSON.stringify([priceRow]),
      });
    }
  }

  if (priceRes && priceRes.success !== false) {
    priceUpdated = hasDealerPrice || !params.dealerActive;
    priceDebug = `product/updateCustomerGroupPrice=OK (${groupCode})`;
    const afterPriceCheck = await checkLiveMatches();
    if (afterPriceCheck.liveDisplay) {
      finalDisplay = afterPriceCheck.liveDisplay;
    }
    if (afterPriceCheck.matched) {
      verified = true;
    }
  } else {
    const msg = priceRes ? extractTsoftV1Message(priceRes) : "no-response";
    priceDebug = `product/updateCustomerGroupPrice:${msg.slice(0, 80)}`;
  }

  // 2. Adım: Yalnızca updateCustomerGroupPrice canlı görünürlüğü tam eşleştirmediyse
  // (veya önceki hatalı yazımdan dolayı [Ziyaretçiler] eksik kaldıysa) CustomerGroupDisplay güncelle.
  if (!verified) {
    for (const candidate of formatCandidates) {
      const updateRow: Record<string, unknown> = {
        ProductCode: resolvedProductCode,
        CustomerGroupDisplay: candidate,
      };

      let updateRes = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
        token,
        data: JSON.stringify([updateRow]),
      });
      if (updateRes?.success === false) {
        const msg = extractTsoftV1Message(updateRes);
        if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
          token = await tsoftV1Login(params.storeDomain, user, pass, true);
          updateRes = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
            token,
            data: JSON.stringify([updateRow]),
          });
        }
      }
      if (!updateRes || updateRes.success === false) {
        lastErrorMsg = updateRes ? extractTsoftV1Message(updateRes) : "Boş yanıt";
        continue;
      }

      const check = await checkLiveMatches();
      finalDisplay = check.liveDisplay || candidate;
      if (check.matched) {
        verified = true;
        break;
      }
    }
  }

  return {
    verified,
    updatedDisplay: finalDisplay,
    priceUpdated,
    ...(priceDebug ? { priceDebug } : {}),
    ...(lastErrorMsg ? { lastErrorMsg } : {}),
  };
}

function parseTsoftV1DateToIsoDay(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s || s === "0") return null;

  if (/^\d{9,13}$/.test(s)) {
    const n = Number(s);
    const ms = s.length > 10 ? n : n * 1000;
    const d = new Date(ms);
    const yr = d.getUTCFullYear();
    if (yr >= 2000 && yr <= 2100) return d.toISOString().slice(0, 10);
    return null;
  }

  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (isoMatch) {
    const yr = Number(isoMatch[1]);
    if (yr >= 2000 && yr <= 2100) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    return null;
  }

  const parsed = Date.parse(s.replace(" ", "T"));
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    const yr = d.getUTCFullYear();
    if (yr >= 2000 && yr <= 2100) return d.toISOString().slice(0, 10);
  }
  return null;
}

/**
 * Fetches sub-product stock/update timestamps from T-Soft REST v1 by barcode list
 * (`subProduct/getSubProducts` with `product/getProductByBarcode` fallback) as a secondary movement date source.
 */
export async function tsoftV1FetchSubProductMovements(
  storeDomain: string,
  username: string,
  password: string,
  barcodes: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const result = new Map<string, string>();
  const uniqueBarcodes = Array.from(new Set(barcodes.map((b) => b.trim()).filter(Boolean)));
  if (uniqueBarcodes.length === 0) return result;

  const user = username.trim();
  const pass = password.trim();
  if (!user || !pass) return result;

  let token = await tsoftV1Login(storeDomain, user, pass);

  const collectFromRows = (rows: readonly unknown[]): void => {
    for (const item of rows) {
      const rec = asRecord(item);
      if (!rec) continue;
      const barcode = String(rec.Barcode ?? rec.barcode ?? "").trim();
      if (!barcode) continue;
      const dateVal =
        parseTsoftV1DateToIsoDay(rec.StockUpdateDate) ??
        parseTsoftV1DateToIsoDay(rec.UpdateDate) ??
        parseTsoftV1DateToIsoDay(rec.UpdateDateTimeStamp) ??
        parseTsoftV1DateToIsoDay(rec.PriceUpdateDate);
      if (dateVal) {
        const prev = result.get(barcode);
        if (!prev || dateVal > prev) {
          result.set(barcode, dateVal);
        }
      }
    }
  };

  // 1) Try subProduct/getSubProducts with barcode IN filter (for variant/sub-product barcodes)
  const runSubProductBatch = async (t: string): Promise<Record<string, unknown> | null> =>
    tsoftV1Post(storeDomain, "subProduct/getSubProducts", {
      token: t,
      f: `Barcode|${uniqueBarcodes.join(",")}|in`,
      limit: String(Math.max(50, uniqueBarcodes.length)),
    });

  let subRes = await runSubProductBatch(token);
  if (subRes?.success === false) {
    const msg = extractTsoftV1Message(subRes);
    if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
      token = await tsoftV1Login(storeDomain, user, pass, true);
      subRes = await runSubProductBatch(token);
    }
  }
  if (subRes && subRes.success !== false) {
    const dataArr = Array.isArray(subRes.data) ? subRes.data : subRes.data ? [subRes.data] : [];
    collectFromRows(dataArr);
  }

  // 2) Fallback: product/getProductByBarcode for any still-missing barcodes
  const stillMissing = uniqueBarcodes.filter((bc) => !result.has(bc));
  if (stillMissing.length > 0) {
    const res = await tsoftV1Post(storeDomain, "product/getProductByBarcode", {
      token,
      Barcodes: stillMissing.join("|"),
    });
    if (res && res.success !== false) {
      const dataArr = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
      collectFromRows(dataArr);
    }
  }

  return result;
}

async function resolveV1ProductCodeAndLiveCategories(
  storeDomain: string,
  user: string,
  pass: string,
  token: string,
  prodId: string,
  knownProductCode?: string,
): Promise<{
  token: string;
  productCode: string;
  liveCategoryIds: string[];
  livePrimaryCategoryId: string;
}> {
  let activeToken = token;
  let resolvedCode = knownProductCode?.trim() ?? "";
  const liveCategorySet = new Set<string>();
  let livePrimaryCategoryId = "";

  const fetchInfo = async (authToken: string): Promise<{ tokenExpired?: boolean; found: boolean }> => {
    const queries: Array<{ path: string; qParams: Record<string, string> }> = prodId
      ? [
          {
            path: "product/get",
            qParams: { token: authToken, limit: "5", f: `ProductId|${prodId}|equal`, FetchAllCategories: "true" },
          },
          {
            path: "product/getProducts",
            qParams: { token: authToken, limit: "5", ProductId: prodId, FetchAllCategories: "true" },
          },
        ]
      : [
          {
            path: "product/get",
            qParams: { token: authToken, limit: "5", f: `ProductCode|${resolvedCode}|equal`, FetchAllCategories: "true" },
          },
        ];

    for (const q of queries) {
      const res = await tsoftV1Post(storeDomain, q.path, q.qParams);
      if (!res) continue;
      if (res.success === false) {
        const msg = extractTsoftV1Message(res);
        if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
          return { tokenExpired: true, found: false };
        }
        continue;
      }
      const items = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
      for (const item of items) {
        const rec = asRecord(item);
        if (!rec) continue;
        const recId = normalizeNumericId(rec.ProductId ?? rec.Id ?? rec.id);
        if (prodId && recId && recId !== prodId) continue;
        const recCode = String(rec.ProductCode ?? rec.WsProductCode ?? "").trim();
        if (recCode && !resolvedCode) resolvedCode = recCode;

        const defCatId = normalizeNumericId(rec.DefaultCategoryId ?? rec.CategoryId);
        if (defCatId) {
          livePrimaryCategoryId = defCatId;
          liveCategorySet.add(defCatId);
        }
        const catsRaw = rec.Categories ?? rec.CategoryIds ?? rec.AllCategories;
        if (Array.isArray(catsRaw)) {
          for (const cItem of catsRaw) {
            if (typeof cItem === "string" || typeof cItem === "number") {
              const cid = normalizeNumericId(cItem);
              if (cid) liveCategorySet.add(cid);
            } else {
              const cRec = asRecord(cItem);
              const cid = normalizeNumericId(cRec?.CategoryId ?? cRec?.Id ?? cRec?.id);
              if (cid) liveCategorySet.add(cid);
            }
          }
        } else if (typeof catsRaw === "string") {
          for (const part of catsRaw.split(/[;,|]/)) {
            const cid = normalizeNumericId(part);
            if (cid) liveCategorySet.add(cid);
          }
        }
        if (resolvedCode || liveCategorySet.size > 0) {
          return { found: true };
        }
      }
    }
    return { found: false };
  };

  let info = await fetchInfo(activeToken);
  if (info.tokenExpired) {
    activeToken = await tsoftV1Login(storeDomain, user, pass, true);
    info = await fetchInfo(activeToken);
  }

  return {
    token: activeToken,
    productCode: resolvedCode,
    liveCategoryIds: Array.from(liveCategorySet),
    livePrimaryCategoryId,
  };
}

export async function tsoftV1FindProductByCode(
  storeDomain: string,
  username: string,
  password: string,
  productCode: string,
  colorCode?: string,
): Promise<{ id: string; productCode: string; visibility: boolean } | null> {
  const user = username.trim();
  const pass = password.trim();
  const base = productCode.trim();
  const color = (colorCode ?? "").trim();
  if (!user || !pass || !base) return null;

  const hasColor = Boolean(color && color.toUpperCase() !== "STD");
  const candidates = hasColor
    ? [`${base}-${color}`, `${base}_${color}`, `${base}${color}`]
    : [base];

  const attemptLookup = async (
    authToken: string,
  ): Promise<{ tokenExpired?: boolean; match?: { id: string; productCode: string; visibility: boolean } }> => {
    for (const cand of candidates) {
      const queries: Array<{ path: string; params: Record<string, string> }> = [
        { path: `product/getProductByCode/${encodeURIComponent(cand)}`, params: { token: authToken } },
        { path: "product/get", params: { token: authToken, limit: "5", f: `ProductCode|${cand}|equal` } },
        { path: "product/getProducts", params: { token: authToken, limit: "5", ProductCode: cand } },
      ];
      for (const q of queries) {
        const res = await tsoftV1Post(storeDomain, q.path, q.params);
        if (!res) continue;
        if (res.success === false) {
          const msg = extractTsoftV1Message(res);
          if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
            return { tokenExpired: true };
          }
          continue;
        }
        const items = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
        const candUp = cand.toUpperCase();
        for (const item of items) {
          const rec = asRecord(item);
          if (!rec) continue;
          const pid = normalizeNumericId(rec.ProductId ?? rec.Id ?? rec.id);
          if (!pid) continue;
          const wsCode = String(rec.ProductCode ?? rec.WsProductCode ?? "").trim();
          if (!wsCode || wsCode.toUpperCase() !== candUp) continue;
          const isActRaw = rec.IsActive ?? rec.Active ?? rec.Visibility;
          const visibility =
            isActRaw === undefined || isActRaw === null
              ? true
              : String(isActRaw) !== "0" && String(isActRaw).toLowerCase() !== "false";
          return { match: { id: pid, productCode: wsCode, visibility } };
        }
      }
    }
    return {};
  };

  try {
    let token = await tsoftV1Login(storeDomain, user, pass, false);
    let res = await attemptLookup(token);
    if (res.tokenExpired) {
      token = await tsoftV1Login(storeDomain, user, pass, true);
      res = await attemptLookup(token);
    }
    return res.match ?? null;
  } catch {
    return null;
  }
}

async function resolveV1CategoryCodeMap(
  storeDomain: string,
  user: string,
  pass: string,
  token: string,
): Promise<{ token: string; idToCode: Map<string, string> }> {
  let activeToken = token;
  const idToCode = new Map<string, string>();

  const fetchCats = async (authToken: string): Promise<{ tokenExpired?: boolean }> => {
    let start = 0;
    const limit = 500;
    for (let page = 0; page < 8; page += 1) {
      const res = await tsoftV1Post(storeDomain, "category/getCategories", {
        token: authToken,
        start: String(start),
        limit: String(limit),
      });
      if (!res) break;
      if (res.success === false) {
        const msg = extractTsoftV1Message(res);
        if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
          return { tokenExpired: true };
        }
        break;
      }
      const items = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
      if (items.length === 0) break;
      for (const item of items) {
        const rec = asRecord(item);
        if (!rec) continue;
        const cid = normalizeNumericId(rec.CategoryId ?? rec.Id ?? rec.id);
        const code = String(rec.CategoryCode ?? rec.WsCategoryCode ?? "").trim();
        if (cid && code) {
          idToCode.set(cid, code);
        }
      }
      if (items.length < limit) break;
      start += limit;
    }
    return {};
  };

  const res1 = await fetchCats(activeToken);
  if (res1.tokenExpired) {
    activeToken = await tsoftV1Login(storeDomain, user, pass, true);
    await fetchCats(activeToken);
  }

  return { token: activeToken, idToCode };
}

/**
 * Updates a product's HTML description (`Details`), optional `CBM` (desi), and manual SEO fields
 * (`SeoSettingsId: "2"`, `SeoTitle`, `SeoDescription`) via T-Soft REST v1 `product/updateProducts`.
 */
export async function tsoftV1UpdateProductDetails(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly externalProductId: string;
  readonly productCode?: string;
  readonly descriptionHtml?: string;
  readonly desi?: number;
  readonly seoTitle?: string;
  readonly seoDescription?: string;
}): Promise<{
  readonly updated: boolean;
  readonly productCode?: string;
  readonly errorMsg?: string;
  readonly rawResponse?: unknown;
}> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const prodId = params.externalProductId.trim();
  if (!user || !pass) {
    return { updated: false, errorMsg: "T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil." };
  }
  if (!prodId && !params.productCode?.trim()) {
    return { updated: false, errorMsg: "T-Soft ürün ID veya ürün kodu bulunamadı." };
  }

  let token = await tsoftV1Login(params.storeDomain, user, pass);
  const resolved = await resolveV1ProductCodeAndLiveCategories(
    params.storeDomain,
    user,
    pass,
    token,
    prodId,
    params.productCode,
  );
  token = resolved.token;
  const resolvedProductCode = resolved.productCode;

  if (!resolvedProductCode) {
    return { updated: false, errorMsg: `T-Soft (#${prodId}) ürün kodu (ProductCode) çözümlenemedi.` };
  }

  const updateRow: Record<string, unknown> = {
    ProductCode: resolvedProductCode,
  };
  if (params.descriptionHtml !== undefined) {
    updateRow.Details = params.descriptionHtml;
  }
  if (params.desi !== undefined && Number.isFinite(params.desi) && params.desi > 0) {
    updateRow.CBM = Number(params.desi.toFixed(2));
  }
  const hasManualSeo =
    (params.seoTitle !== undefined && params.seoTitle.trim().length > 0) ||
    (params.seoDescription !== undefined && params.seoDescription.trim().length > 0);
  if (hasManualSeo) {
    // T-Soft requires SeoSettingsId = "2" ("Manuel SEO oluştur") for custom SeoTitle/SeoDescription to stick
    updateRow.SeoSettingsId = "2";
    if (params.seoTitle !== undefined && params.seoTitle.trim().length > 0) {
      updateRow.SeoTitle = params.seoTitle.trim();
    }
    if (params.seoDescription !== undefined && params.seoDescription.trim().length > 0) {
      updateRow.SeoDescription = params.seoDescription.trim();
    }
  }

  if (Object.keys(updateRow).length <= 1) {
    return { updated: true, productCode: resolvedProductCode };
  }

  let updateRes = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
    token,
    data: JSON.stringify([updateRow]),
  });
  if (updateRes?.success === false) {
    const msg = extractTsoftV1Message(updateRes);
    if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
      token = await tsoftV1Login(params.storeDomain, user, pass, true);
      updateRes = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
        token,
        data: JSON.stringify([updateRow]),
      });
    }
  }

  if (!updateRes || updateRes.success === false) {
    const errMsg = updateRes ? extractTsoftV1Message(updateRes) : "Boş yanıt";
    return {
      updated: false,
      productCode: resolvedProductCode,
      errorMsg: `T-Soft ürün detay/açıklama güncelleme hatası: ${errMsg}`,
      rawResponse: updateRes,
    };
  }

  return { updated: true, productCode: resolvedProductCode, rawResponse: updateRes };
}

/**
 * Synchronizes product categories (default category + added/removed extra categories) via T-Soft REST v1:
 * - `product/updateProducts` (`DefaultCategoryCode`) for primary category
 * - `product/addCategory` for newly selected categories
 * - `product/removeCategory` for unchecked categories
 */
export async function tsoftV1SyncProductCategories(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly externalProductId: string;
  readonly productCode?: string;
  readonly primaryCategoryId: string;
  readonly categoryIds: readonly string[];
}): Promise<{
  readonly ok: boolean;
  readonly added: number;
  readonly removed: number;
  readonly primaryUpdated: boolean;
  readonly primaryFailed: boolean;
  readonly failedAddIds: readonly string[];
  readonly failedRemoveIds: readonly string[];
  readonly errorMsg?: string;
  readonly rawResponse?: unknown;
}> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const prodId = params.externalProductId.trim();
  if (!user || !pass) {
    return {
      ok: false,
      added: 0,
      removed: 0,
      primaryUpdated: false,
      primaryFailed: false,
      failedAddIds: [],
      failedRemoveIds: [],
      errorMsg: "T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil.",
    };
  }

  let token = await tsoftV1Login(params.storeDomain, user, pass);
  const resolved = await resolveV1ProductCodeAndLiveCategories(
    params.storeDomain,
    user,
    pass,
    token,
    prodId,
    params.productCode,
  );
  token = resolved.token;
  const productCode = resolved.productCode;
  if (!productCode) {
    return {
      ok: false,
      added: 0,
      removed: 0,
      primaryUpdated: false,
      primaryFailed: false,
      failedAddIds: [],
      failedRemoveIds: [],
      errorMsg: `T-Soft (#${prodId}) ürün kodu (ProductCode) çözümlenemedi.`,
    };
  }

  const desiredSet = new Set(params.categoryIds.map((c) => c.trim()).filter((c) => /^\d+$/.test(c)));
  const primaryId = params.primaryCategoryId.trim();
  if (/^\d+$/.test(primaryId)) {
    desiredSet.add(primaryId);
  }
  const liveSet = new Set(resolved.liveCategoryIds);

  const catMapRes = await resolveV1CategoryCodeMap(params.storeDomain, user, pass, token);
  token = catMapRes.token;
  const toCatCode = (cid: string): string => catMapRes.idToCode.get(cid) ?? `T${cid}`;

  const rawResponses: Record<string, unknown> = {
    productCode,
    livePrimaryCategoryId: resolved.livePrimaryCategoryId,
    desiredPrimaryCategoryId: primaryId,
    liveCategories: resolved.liveCategoryIds,
    desiredCategories: Array.from(desiredSet),
  };
  const errors: string[] = [];
  let primaryUpdated = false;
  let primaryFailed = false;
  let added = 0;
  let removed = 0;
  const failedAddIds: string[] = [];
  const failedRemoveIds: string[] = [];

  const postWithRefresh = async (path: string, payload: unknown): Promise<Record<string, unknown> | null> => {
    let res = await tsoftV1Post(params.storeDomain, path, {
      token,
      data: JSON.stringify(payload),
    });
    if (res?.success === false) {
      const msg = extractTsoftV1Message(res);
      if ((msg.toLowerCase().includes("token") || msg.includes("AUI")) && !msg.includes("AUI011")) {
        token = await tsoftV1Login(params.storeDomain, user, pass, true);
        res = await tsoftV1Post(params.storeDomain, path, {
          token,
          data: JSON.stringify(payload),
        });
      }
    }
    return res;
  };

  if (/^\d+$/.test(primaryId) && primaryId !== resolved.livePrimaryCategoryId) {
    const primaryCode = toCatCode(primaryId);
    const primRes = await postWithRefresh("product/updateProducts", [
      { ProductCode: productCode, DefaultCategoryCode: primaryCode },
    ]);
    rawResponses.primaryUpdate = primRes;
    if (!primRes || primRes.success === false) {
      primaryFailed = true;
      errors.push(`Ana kategori (${primaryCode}) güncellenemedi: ${primRes ? extractTsoftV1Message(primRes) : "Boş yanıt"}`);
    } else {
      primaryUpdated = true;
    }
  }

  const toAdd = Array.from(desiredSet).filter((cid) => !liveSet.has(cid));
  if (toAdd.length > 0) {
    const addPayload = toAdd.map((cid) => ({
      ProductCode: productCode,
      CategoryCode: toCatCode(cid),
    }));
    const addRes = await postWithRefresh("product/addCategory", addPayload);
    rawResponses.addCategory = addRes;
    if (!addRes || addRes.success === false) {
      failedAddIds.push(...toAdd);
      errors.push(`Kategori ekleme hatası: ${addRes ? extractTsoftV1Message(addRes) : "Boş yanıt"}`);
    } else {
      added = toAdd.length;
    }
  }

  const toRemove = Array.from(liveSet).filter((cid) => !desiredSet.has(cid) && cid !== primaryId);
  if (toRemove.length > 0) {
    const removePayload = toRemove.map((cid) => ({
      ProductCode: productCode,
      CategoryCode: toCatCode(cid),
    }));
    const remRes = await postWithRefresh("product/removeCategory", removePayload);
    rawResponses.removeCategory = remRes;
    if (!remRes || remRes.success === false) {
      failedRemoveIds.push(...toRemove);
      errors.push(`Kategori çıkarma hatası: ${remRes ? extractTsoftV1Message(remRes) : "Boş yanıt"}`);
    } else {
      removed = toRemove.length;
    }
  }

  return {
    ok: errors.length === 0,
    added,
    removed,
    primaryUpdated,
    primaryFailed,
    failedAddIds,
    failedRemoveIds,
    ...(errors.length > 0 ? { errorMsg: errors.join(" | ") } : {}),
    rawResponse: rawResponses,
  };
}

/**
 * Synchronizes product filter values via T-Soft REST v1:
 * - `filter/setFilterValues` for non-empty filter groups
 * - `filter/deleteGroupFromProduct` for cleared filter groups
 */
export async function tsoftV1SyncProductFilters(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly externalProductId: string;
  readonly productCode?: string;
  readonly assignments: readonly {
    readonly groupId: string;
    readonly optionIds: readonly string[];
    readonly decimalValue?: string;
    readonly inputType?: "multi" | "single" | "decimal";
  }[];
}): Promise<{
  readonly ok: boolean;
  readonly appliedGroups: number;
  readonly removedGroups: number;
  readonly failedSetGroupIds: readonly string[];
  readonly failedDeleteGroupIds: readonly string[];
  readonly errorMsg?: string;
  readonly rawResponse?: unknown;
}> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const prodId = params.externalProductId.trim();
  if (!user || !pass) {
    return {
      ok: false,
      appliedGroups: 0,
      removedGroups: 0,
      failedSetGroupIds: [],
      failedDeleteGroupIds: [],
      errorMsg: "T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil.",
    };
  }

  let token = await tsoftV1Login(params.storeDomain, user, pass);
  const resolved = await resolveV1ProductCodeAndLiveCategories(
    params.storeDomain,
    user,
    pass,
    token,
    prodId,
    params.productCode,
  );
  token = resolved.token;
  const productCode = resolved.productCode;
  if (!productCode) {
    return {
      ok: false,
      appliedGroups: 0,
      removedGroups: 0,
      failedSetGroupIds: [],
      failedDeleteGroupIds: [],
      errorMsg: `T-Soft (#${prodId}) ürün kodu (ProductCode) çözümlenemedi.`,
    };
  }

  const setRows: Record<string, unknown>[] = [];
  const deleteRows: Record<string, unknown>[] = [];
  const setGroupIds: string[] = [];
  const deleteGroupIds: string[] = [];

  for (const fa of params.assignments) {
    if (!/^\d+$/.test(fa.groupId)) continue;
    const groupId = Number(fa.groupId);
    const numericOpts = fa.optionIds.filter((o) => /^\d+$/.test(o)).map((o) => Number(o));
    if (fa.inputType === "decimal" && fa.decimalValue && fa.decimalValue.trim().length > 0) {
      const dec = Number(fa.decimalValue.replace(",", "."));
      if (Number.isFinite(dec)) {
        setRows.push({ ProductCode: productCode, GroupId: groupId, Type: "decimal", Value: dec });
        setGroupIds.push(fa.groupId);
      }
    } else if (fa.inputType === "single" && numericOpts[0] !== undefined) {
      setRows.push({ ProductCode: productCode, GroupId: groupId, Type: "single", Value: numericOpts[0] });
      setGroupIds.push(fa.groupId);
    } else if (numericOpts.length > 0) {
      setRows.push({ ProductCode: productCode, GroupId: groupId, Type: "multi", Value: numericOpts });
      setGroupIds.push(fa.groupId);
    } else {
      deleteRows.push({ ProductCode: productCode, GroupId: groupId });
      deleteGroupIds.push(fa.groupId);
    }
  }

  const postWithRefresh = async (path: string, payload: unknown): Promise<Record<string, unknown> | null> => {
    let res = await tsoftV1Post(params.storeDomain, path, {
      token,
      data: JSON.stringify(payload),
    });
    if (res?.success === false) {
      const msg = extractTsoftV1Message(res);
      if ((msg.toLowerCase().includes("token") || msg.includes("AUI")) && !msg.includes("AUI011")) {
        token = await tsoftV1Login(params.storeDomain, user, pass, true);
        res = await tsoftV1Post(params.storeDomain, path, {
          token,
          data: JSON.stringify(payload),
        });
      }
    }
    return res;
  };

  const rawResponses: Record<string, unknown> = { productCode };
  const errors: string[] = [];
  let appliedGroups = 0;
  let removedGroups = 0;
  const failedSetGroupIds: string[] = [];
  const failedDeleteGroupIds: string[] = [];

  if (setRows.length > 0) {
    const setRes = await postWithRefresh("filter/setFilterValues", setRows);
    rawResponses.setFilterValues = setRes;
    if (!setRes || setRes.success === false) {
      failedSetGroupIds.push(...setGroupIds);
      errors.push(`Filtre atama hatası: ${setRes ? extractTsoftV1Message(setRes) : "Boş yanıt"}`);
    } else {
      appliedGroups = setRows.length;
    }
  }

  if (deleteRows.length > 0) {
    const delRes = await postWithRefresh("filter/deleteGroupFromProduct", deleteRows);
    rawResponses.deleteGroupFromProduct = delRes;
    if (!delRes || delRes.success === false) {
      failedDeleteGroupIds.push(...deleteGroupIds);
      errors.push(`Filtre silme hatası: ${delRes ? extractTsoftV1Message(delRes) : "Boş yanıt"}`);
    } else {
      removedGroups = deleteRows.length;
    }
  }

  return {
    ok: errors.length === 0,
    appliedGroups,
    removedGroups,
    failedSetGroupIds,
    failedDeleteGroupIds,
    ...(errors.length > 0 ? { errorMsg: errors.join(" | ") } : {}),
    rawResponse: rawResponses,
  };
}

/**
 * Updates `RelatedProductsBlock1` (pipe-separated WS product codes) via T-Soft REST v1 `product/updateProducts`.
 * Supports including the product's own code (e.g. placing the main product first at #1) and batch cross-relating.
 */
export async function tsoftV1UpdateRelatedProducts(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly updates: readonly {
    readonly productCode: string;
    readonly relatedProductCodes: readonly string[];
  }[];
}): Promise<{
  readonly ok: boolean;
  readonly updatedCount: number;
  readonly errorMsg?: string;
  readonly rawResponse?: unknown;
}> {
  const user = params.username.trim();
  const pass = params.password.trim();
  if (!user || !pass) {
    return { ok: false, updatedCount: 0, errorMsg: "T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil." };
  }
  const rows = params.updates
    .map((u) => ({
      ProductCode: u.productCode.trim(),
      RelatedProductsBlock1: u.relatedProductCodes
        .map((c) => c.trim())
        .filter((c) => c.length > 0)
        .join("|"),
    }))
    .filter((r) => r.ProductCode.length > 0);

  if (rows.length === 0) {
    return { ok: false, updatedCount: 0, errorMsg: "Güncellenecek ilişkili ürün kodu bulunamadı." };
  }

  let token = await tsoftV1Login(params.storeDomain, user, pass);
  let res = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
    token,
    data: JSON.stringify(rows),
  });
  if (res?.success === false) {
    const msg = extractTsoftV1Message(res);
    if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
      token = await tsoftV1Login(params.storeDomain, user, pass, true);
      res = await tsoftV1Post(params.storeDomain, "product/updateProducts", {
        token,
        data: JSON.stringify(rows),
      });
    }
  }

  if (!res || res.success === false) {
    const errMsg = res ? extractTsoftV1Message(res) : "Boş yanıt";
    return {
      ok: false,
      updatedCount: 0,
      errorMsg: `T-Soft REST v1 ilişkili ürün güncelleme hatası: ${errMsg}`,
      rawResponse: res,
    };
  }

  return {
    ok: true,
    updatedCount: rows.length,
    rawResponse: res,
  };
}

export interface TSoftV1DraftVariantInput {
  readonly barcode: string;
  readonly sizeLabel: string;
  readonly sizeCode?: string;
  readonly stock: number;
  readonly listPrice: number;
  readonly salePrice: number;
}

export interface TSoftV1CreateDraftResult {
  readonly ok: boolean;
  readonly created: boolean;
  readonly alreadyExists: boolean;
  readonly externalProductId: string;
  readonly externalProductCode: string;
  readonly variantsCreated: number;
  readonly errorMsg?: string;
}

interface V1PropertyGroupIds {
  readonly colorGroupId: number;
  readonly sizeGroupId: number;
}

const v1PropertyGroupCache = new Map<string, { readonly ids: V1PropertyGroupIds; readonly expiresAtMs: number }>();

function formatTurkishTitleCase(raw: string): string {
  const cleaned = raw.trim().replace(/\s+/g, " ");
  if (!cleaned) return "";
  return cleaned
    .split(" ")
    .map((word) => {
      const lower = word.toLocaleLowerCase("tr");
      const first = lower.charAt(0).toLocaleUpperCase("tr");
      return `${first}${lower.slice(1)}`;
    })
    .join(" ");
}

async function resolveV1PropertyGroupIds(
  storeDomain: string,
  token: string,
): Promise<V1PropertyGroupIds> {
  const domain = normalizeStoreDomain(storeDomain);
  const cached = v1PropertyGroupCache.get(domain);
  if (cached && cached.expiresAtMs > Date.now()) {
    return cached.ids;
  }
  let colorGroupId = 0;
  let sizeGroupId = 0;
  try {
    const res = await tsoftV1Post(storeDomain, "subProduct/getPropertyGroups", { token });
    const items = Array.isArray(res?.data) ? res.data : res?.data ? [res.data] : [];
    for (const item of items) {
      const rec = asRecord(item);
      if (!rec) continue;
      const gid = Number(rec.GroupId ?? rec.Id ?? rec.id ?? 0);
      if (!Number.isFinite(gid) || gid <= 0) continue;
      const name = String(rec.GroupName ?? rec.Name ?? "").trim().toLocaleLowerCase("tr");
      if (colorGroupId === 0 && /(?:renk|color|colour)/.test(name)) {
        colorGroupId = gid;
      } else if (sizeGroupId === 0 && /(?:beden|numara|size|ölçü|olcu)/.test(name)) {
        sizeGroupId = gid;
      }
    }
  } catch {
    // fallback below
  }
  const ids: V1PropertyGroupIds = {
    colorGroupId: colorGroupId > 0 ? colorGroupId : 1,
    sizeGroupId: sizeGroupId > 0 ? sizeGroupId : 2,
  };
  v1PropertyGroupCache.set(domain, { ids, expiresAtMs: Date.now() + 30 * 60_000 });
  return ids;
}

/**
 * Creates a passive (IsActive=0) draft product and its color/size/barcode sub-products via T-Soft REST v1.
 * Includes a strict pre-flight check so existing products are linked rather than duplicated.
 */
export async function tsoftV1CreatePassiveDraftProduct(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly productCode: string;
  readonly colorCode?: string;
  readonly colorName?: string;
  readonly productName: string;
  readonly sellingPrice: number;
  readonly discountedPrice?: number;
  readonly vatPercent: number;
  readonly currency: string;
  readonly totalStock: number;
  readonly defaultCategoryId?: string;
  readonly strictDefaultCategory?: boolean;
  readonly skipSubProducts?: boolean;
  readonly variants: readonly TSoftV1DraftVariantInput[];
}): Promise<TSoftV1CreateDraftResult> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const baseCode = params.productCode.trim();
  const color = (params.colorCode ?? "").trim();
  const hasDistinctColor =
    color.length > 0 &&
    color.toUpperCase() !== "STD" &&
    !baseCode.toUpperCase().endsWith(`-${color.toUpperCase()}`);
  let wsCode = baseCode.slice(0, 30);
  if (hasDistinctColor) {
    const boundedColor = color.length > 14 ? color.slice(-14) : color;
    const colorSuffix = `-${boundedColor}`;
    const prefixMax = Math.max(1, 30 - colorSuffix.length);
    wsCode = `${baseCode.slice(0, prefixMax)}${colorSuffix}`.slice(0, 30);
  }

  if (!user || !pass) {
    return {
      ok: false,
      created: false,
      alreadyExists: false,
      externalProductId: "",
      externalProductCode: wsCode,
      variantsCreated: 0,
      errorMsg: "T-Soft REST v1 kullanıcı adı veya şifresi tanımlı değil.",
    };
  }
  if (!wsCode) {
    return {
      ok: false,
      created: false,
      alreadyExists: false,
      externalProductId: "",
      externalProductCode: "",
      variantsCreated: 0,
      errorMsg: "Ürün Webservis Kodu boş olamaz.",
    };
  }

  try {
    // 1. Strict pre-flight duplicate check
    const existing = await tsoftV1FindProductByCode(params.storeDomain, user, pass, baseCode, color);
    if (existing?.id) {
      return {
        ok: true,
        created: false,
        alreadyExists: true,
        externalProductId: existing.id,
        externalProductCode: existing.productCode || wsCode,
        variantsCreated: 0,
      };
    }

    let token = await tsoftV1Login(params.storeDomain, user, pass);
    const catResolved = await resolveV1CategoryCodeMap(params.storeDomain, user, pass, token);
    token = catResolved.token;

    let defaultCategoryCode = "";
    const requestedCategoryId = params.defaultCategoryId?.trim() ?? "";
    if (requestedCategoryId && catResolved.idToCode.has(requestedCategoryId)) {
      defaultCategoryCode = (catResolved.idToCode.get(requestedCategoryId) ?? "").trim();
    }
    if (!defaultCategoryCode && params.strictDefaultCategory && requestedCategoryId) {
      return {
        ok: false,
        created: false,
        alreadyExists: false,
        externalProductId: "",
        externalProductCode: wsCode,
        variantsCreated: 0,
        errorMsg: `Standart kategori (ID: ${requestedCategoryId}) T-Soft kategorilerinde bulunamadı; başka kategoriye ekleme engellendi.`,
      };
    }
    if (!defaultCategoryCode) {
      for (const code of catResolved.idToCode.values()) {
        if (code.trim()) {
          defaultCategoryCode = code.trim();
          break;
        }
      }
    }

    const currencyCode = params.currency.toUpperCase() === "TRY" ? "TL" : params.currency.toUpperCase();
    const normalPrice = Number((params.sellingPrice > 0 ? params.sellingPrice : (params.discountedPrice ?? 0)).toFixed(4));
    const hasValidDiscount =
      typeof params.discountedPrice === "number" &&
      Number.isFinite(params.discountedPrice) &&
      params.discountedPrice > 0 &&
      normalPrice > 0 &&
      Math.round(params.discountedPrice * 10000) < Math.round(normalPrice * 10000);
    const discountedPrice = hasValidDiscount ? Number(params.discountedPrice!.toFixed(4)) : 0;
    const mainBarcode = params.variants[0]?.barcode ?? wsCode;

    const productPayload = [
      {
        ProductCode: wsCode,
        ProductName: params.productName.trim().slice(0, 200) || wsCode,
        ...(defaultCategoryCode ? { DefaultCategoryCode: defaultCategoryCode } : {}),
        SellingPrice: normalPrice,
        ...(discountedPrice > 0 ? { DiscountedSellingPrice: discountedPrice } : {}),
        Currency: currencyCode,
        Stock: Math.max(0, Math.round(params.totalStock)),
        IsActive: 0,
        Vat: Math.max(0, Math.round(params.vatPercent)),
        DisplayWithVat: 1,
        Barcode: mainBarcode,
      },
    ];

    let createRes = await tsoftV1Post(params.storeDomain, "product/createProducts", {
      token,
      data: JSON.stringify(productPayload),
    });
    if (createRes?.success === false) {
      const msg = extractTsoftV1Message(createRes);
      if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
        token = await tsoftV1Login(params.storeDomain, user, pass, true);
        createRes = await tsoftV1Post(params.storeDomain, "product/createProducts", {
          token,
          data: JSON.stringify(productPayload),
        });
      }
    }

    if (!createRes || createRes.success === false) {
      const errMsg = createRes ? extractTsoftV1Message(createRes) : "Boş yanıt";
      return {
        ok: false,
        created: false,
        alreadyExists: false,
        externalProductId: "",
        externalProductCode: wsCode,
        variantsCreated: 0,
        errorMsg: `T-Soft REST v1 ürün oluşturma hatası: ${errMsg}`,
      };
    }

    const createdLookup = await tsoftV1FindProductByCode(params.storeDomain, user, pass, wsCode);
    const externalProductId = createdLookup?.id ?? "";

    let variantsCreated = 0;
    const validVariants = params.skipSubProducts ? [] : params.variants.filter((v) => v.barcode.trim().length > 0);
    if (validVariants.length > 0) {
      const { colorGroupId, sizeGroupId } = await resolveV1PropertyGroupIds(params.storeDomain, token);
      const colorLabel = (params.colorName?.trim() || color || "STANDART").toLocaleUpperCase("tr");
      const usedSubCodes = new Set<string>();
      const subRows = validVariants.map((v) => {
        const sizeLabel = v.sizeLabel.trim() || "STD";
        const sizeSuffix = (v.sizeCode ?? "").trim() || sizeLabel;
        const subCode = buildUniqueV1SubProductCode(wsCode, sizeSuffix, usedSubCodes);
        const stockInt = Math.max(0, Math.round(v.stock));
        const subNormalPrice = Number((v.listPrice > 0 ? v.listPrice : normalPrice).toFixed(4));
        const rawSubDiscount = v.salePrice > 0 ? v.salePrice : 0;
        const hasValidSubDiscount =
          Number.isFinite(rawSubDiscount) &&
          rawSubDiscount > 0 &&
          subNormalPrice > 0 &&
          Math.round(rawSubDiscount * 10000) < Math.round(subNormalPrice * 10000);
        const subDiscountPrice = hasValidSubDiscount ? Number(rawSubDiscount.toFixed(4)) : 0;
        return {
          MainProductCode: wsCode,
          SubProductCode: subCode,
          Barcode: v.barcode.trim(),
          Property1GroupId: colorGroupId,
          Property1: colorLabel,
          Property2GroupId: sizeGroupId,
          Property2: sizeLabel,
          SellingPrice: subNormalPrice,
          ...(subDiscountPrice > 0 ? { DiscountedSellingPrice: subDiscountPrice } : {}),
          Stock: stockInt,
          IsActive: stockInt > 0 ? 1 : 0,
        };
      });
      const subRes = await tsoftV1Post(params.storeDomain, "subProduct/addSubProducts", {
        token,
        data: JSON.stringify(subRows),
      });
      if (subRes && (subRes.success === true || subRes.success === "true" || subRes.success === 1)) {
        variantsCreated = subRows.length;
      }
    }

    return {
      ok: true,
      created: true,
      alreadyExists: false,
      externalProductId,
      externalProductCode: wsCode,
      variantsCreated,
    };
  } catch (err) {
    return {
      ok: false,
      created: false,
      alreadyExists: false,
      externalProductId: "",
      externalProductCode: wsCode,
      variantsCreated: 0,
      errorMsg: err instanceof Error ? err.message : "T-Soft pasif taslak oluşturma hatası.",
    };
  }
}

function buildUniqueV1SubProductCode(
  mainCode: string,
  rawSizeSuffix: string,
  usedSubCodes: Set<string>,
): string {
  const MAX_LEN = 30;
  const cleanMain = mainCode.trim();
  const cleanSuffix = (rawSizeSuffix.trim() || "STD").replace(/\s+/g, "");
  const boundedSuffix = cleanSuffix.length > 16 ? cleanSuffix.slice(-16) : cleanSuffix;
  const baseSuffixPart = `-${boundedSuffix}`;
  const basePrefixMax = Math.max(1, MAX_LEN - baseSuffixPart.length);
  let candidate = `${cleanMain.slice(0, basePrefixMax)}${baseSuffixPart}`.slice(0, MAX_LEN);
  let attempt = 1;
  while (usedSubCodes.has(candidate.toUpperCase())) {
    attempt += 1;
    const disambig = `-${boundedSuffix}-${attempt}`;
    const prefixMax = Math.max(1, MAX_LEN - disambig.length);
    candidate = `${cleanMain.slice(0, prefixMax)}${disambig}`.slice(0, MAX_LEN);
  }
  usedSubCodes.add(candidate.toUpperCase());
  return candidate;
}

export interface TSoftV1AddSubProductsResult {
  readonly ok: boolean;
  readonly createdCount: number;
  readonly ambiguous?: boolean;
  readonly errorMsg?: string;
}

/**
 * Adds missing size/barcode sub-products to an already-existing T-Soft product via REST v1 `subProduct/addSubProducts`.
 */
export async function tsoftV1AddMissingSubProducts(params: {
  readonly storeDomain: string;
  readonly username: string;
  readonly password: string;
  readonly mainProductCode: string;
  readonly colorName?: string;
  readonly defaultSalePrice: number;
  readonly existingSubCodes?: ReadonlySet<string>;
  readonly variants: readonly TSoftV1DraftVariantInput[];
}): Promise<TSoftV1AddSubProductsResult> {
  const user = params.username.trim();
  const pass = params.password.trim();
  const mainCode = params.mainProductCode.trim();
  const validVariants = params.variants.filter((v) => v.barcode.trim().length > 0);
  if (!user || !pass || !mainCode || validVariants.length === 0) {
    return { ok: false, createdCount: 0, errorMsg: "Eksik varyant ekleme parametreleri." };
  }
  try {
    let token = await tsoftV1Login(params.storeDomain, user, pass);
    const { colorGroupId, sizeGroupId } = await resolveV1PropertyGroupIds(params.storeDomain, token);
    const colorLabel = formatTurkishTitleCase(params.colorName?.trim() || "Standart") || "Standart";
    const usedSubCodes = new Set<string>(
      Array.from(params.existingSubCodes ?? [], (s) => s.trim().toUpperCase()).filter(Boolean),
    );
    const subRows = validVariants.map((v) => {
      const sizeLabel = v.sizeLabel.trim() || "STD";
      const sizeSuffix = (v.sizeCode ?? "").trim() || sizeLabel;
      const subCode = buildUniqueV1SubProductCode(mainCode, sizeSuffix, usedSubCodes);
      const stockInt = Math.max(0, Math.round(v.stock));
      const subNormalPrice = Number((v.listPrice > 0 ? v.listPrice : params.defaultSalePrice).toFixed(4));
      const rawSubDiscount = v.salePrice > 0 ? v.salePrice : 0;
      const hasValidSubDiscount =
        Number.isFinite(rawSubDiscount) &&
        rawSubDiscount > 0 &&
        subNormalPrice > 0 &&
        Math.round(rawSubDiscount * 10000) < Math.round(subNormalPrice * 10000);
      const subDiscountPrice = hasValidSubDiscount ? Number(rawSubDiscount.toFixed(4)) : 0;
      return {
        MainProductCode: mainCode,
        SubProductCode: subCode,
        Barcode: v.barcode.trim(),
        Property1GroupId: colorGroupId,
        Property1: colorLabel,
        Property2GroupId: sizeGroupId,
        Property2: sizeLabel,
        SellingPrice: subNormalPrice,
        ...(subDiscountPrice > 0 ? { DiscountedSellingPrice: subDiscountPrice } : {}),
        Stock: stockInt,
        IsActive: 1,
      };
    });

    let subRes = await tsoftV1Post(params.storeDomain, "subProduct/addSubProducts", {
      token,
      data: JSON.stringify(subRows),
    });
    if (subRes?.success === false) {
      const msg = extractTsoftV1Message(subRes);
      if (msg.toLowerCase().includes("token") || msg.includes("AUI")) {
        token = await tsoftV1Login(params.storeDomain, user, pass, true);
        subRes = await tsoftV1Post(params.storeDomain, "subProduct/addSubProducts", {
          token,
          data: JSON.stringify(subRows),
        });
      }
    }
    if (!subRes) {
      return {
        ok: false,
        createdCount: 0,
        ambiguous: true,
        errorMsg: "T-Soft alt ürün ekleme yanıtı alınamadı (belirsiz sonuç).",
      };
    }
    if (subRes.success === false || subRes.success === "false" || subRes.success === 0) {
      return {
        ok: false,
        createdCount: 0,
        ambiguous: false,
        errorMsg: extractTsoftV1Message(subRes),
      };
    }
    const isExplicitSuccess = subRes.success === true || subRes.success === "true" || subRes.success === 1;
    if (!isExplicitSuccess) {
      return {
        ok: false,
        createdCount: 0,
        ambiguous: true,
        errorMsg: "T-Soft alt ürün ekleme açık başarı yanıtı döndürmedi (belirsiz sonuç).",
      };
    }
    return { ok: true, createdCount: subRows.length };
  } catch (err) {
    return {
      ok: false,
      createdCount: 0,
      ambiguous: true,
      errorMsg: err instanceof Error ? err.message : "T-Soft alt ürün ekleme hatası.",
    };
  }
}
