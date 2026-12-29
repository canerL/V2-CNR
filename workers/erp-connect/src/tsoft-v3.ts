import type {
  CatalogCategoryNode,
  CatalogImageItem,
  StorefrontAssignedFilter,
  StorefrontCustomerGroup,
  StorefrontFilterGroup,
  StorefrontFilterOption,
  StorefrontRelatedProduct,
} from "@omni-commerce/shared-contracts";
import { evaluatePricePair } from "./pricing-policy";

export interface TsoftTokenResult {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly expiresAt: string;
}

export interface TsoftProductRecord {
  readonly id: string;
  readonly name: string;
  readonly productCode: string;
  readonly catalogCode: string;
  readonly barcode: string;
  readonly slug: string;
  readonly seoTitle: string;
  readonly seoDescription: string;
  readonly descriptionHtml: string;
  readonly desi: number;
  readonly categoryId: string;
  readonly categoryIds: readonly string[];
  readonly categoryName: string;
  readonly categoryPath: string;
  readonly visibility: boolean;
  readonly hasImage: boolean;
  readonly images: readonly CatalogImageItem[];
  readonly relatedProductIds: readonly string[];
  readonly price: number;
  readonly discountPrice: number;
  readonly showWithDiscount: boolean | null;
  readonly stock: number;
}

export interface TsoftProductsPageResult {
  readonly products: readonly TsoftProductRecord[];
  readonly currentPage: number;
  readonly lastPage: number;
  readonly total: number;
}

export function normalizeStoreDomain(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
  if (!cleaned || !cleaned.includes(".")) {
    throw new Error("Geçerli bir mağaza alan adı girin.");
  }
  return cleaned;
}

function buildBaseUrl(storeDomain: string, apiVersion: string): string {
  const domain = normalizeStoreDomain(storeDomain);
  const version = (apiVersion || "2026-01").trim();
  return `https://${domain}/api/v3/admin/${version}`;
}

function resolveImageUrl(storeDomain: string, rawUrl: string): string {
  const u = rawUrl.trim();
  if (!u) return "";
  if (u.startsWith("data:")) return u;
  if (/^https:\/\//i.test(u)) return u;
  if (/^http:\/\//i.test(u)) return u.replace(/^http:\/\//i, "https://");
  const domain = normalizeStoreDomain(storeDomain);
  if (u.startsWith("//")) return `https:${u}`;
  const cleanPath = u.startsWith("/") ? u : `/${u}`;
  return `https://${domain}${cleanPath}`;
}

function findAbsoluteUrlRecursive(obj: unknown, depth = 0): string {
  if (depth > 3 || !obj) return "";
  if (typeof obj === "string") {
    const s = obj.trim();
    if (/^(https?:)?\/\//i.test(s) && s.length > 10) return s;
    return "";
  }
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findAbsoluteUrlRecursive(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  if (typeof obj === "object") {
    const rec = obj as Record<string, unknown>;
    // Always prefer full-resolution / original / big URLs before generic 'url' (which T-Soft often returns as /Data/K/ thumbnail)
    const priorityKeys = [
      "originalUrl",
      "largeUrl",
      "bigImageUrl",
      "bigUrl",
      "fullUrl",
      "original",
      "large",
      "big",
      "url",
      "imageUrl",
      "image",
      "cdnUrl",
      "mediumUrl",
      "mediumImageUrl",
      "medium",
      "urls",
      "sizes",
      "src",
      "path",
      "imagePath",
      "smallUrl",
      "thumbUrl",
      "small",
    ];
    for (const k of priorityKeys) {
      if (k in rec) {
        const found = findAbsoluteUrlRecursive(rec[k], depth + 1);
        if (found) return found;
      }
    }
    for (const val of Object.values(rec)) {
      const found = findAbsoluteUrlRecursive(val, depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function extractImageUrlFromObject(attrs: Record<string, unknown>): string {
  // Pass 1: always prefer an explicit absolute URL anywhere in attributes
  const abs = findAbsoluteUrlRecursive(attrs);
  if (abs) return abs;

  // Pass 2: fallback to relative image paths
  const relKeys = [
    "url",
    "imageUrl",
    "image_url",
    "image",
    "img",
    "originalUrl",
    "largeUrl",
    "bigImageUrl",
    "big",
    "mediumUrl",
    "medium",
    "smallUrl",
    "small",
    "original",
    "imagePath",
    "image_path",
    "path",
    "src",
    "file",
    "fileName",
    "filename",
    "file_name",
  ];
  for (const key of relKeys) {
    const val = attrs[key];
    if (typeof val === "string" && val.trim().length > 3 && /[/.]/.test(val.trim())) {
      return val.trim();
    }
  }
  return "";
}

function isUsableDescription(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const plain = val
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .trim();
  if (!plain) return false;
  if (/^\d{1,6}$/.test(plain)) return false;
  return true;
}

function extractDescriptionHtml(attrs: Record<string, unknown>): string {
  const directKeys = [
    "description",
    "productDetail",
    "detail",
    "content",
    "details",
    "longDescription",
    "shortDescription",
  ];

  const translations = attrs.translations;
  if (translations && typeof translations === "object") {
    if (Array.isArray(translations)) {
      const trItem =
        translations.find((t) => {
          const lang = String((t as Record<string, unknown>)?.language ?? (t as Record<string, unknown>)?.lang ?? "").toLowerCase();
          return lang === "tr" || lang === "tr-tr";
        }) ?? translations[0];
      if (trItem && typeof trItem === "object") {
        const tObj = trItem as Record<string, unknown>;
        for (const k of directKeys) {
          if (isUsableDescription(tObj[k])) return tObj[k].trim();
        }
      }
    } else {
      const tMap = translations as Record<string, unknown>;
      const preferred = (tMap.tr ?? tMap.TR ?? tMap["tr-TR"] ?? Object.values(tMap)[0]) as
        | Record<string, unknown>
        | undefined;
      if (preferred && typeof preferred === "object") {
        for (const k of directKeys) {
          if (isUsableDescription(preferred[k])) return preferred[k].trim();
        }
      }
    }
  }

  for (const k of directKeys) {
    if (isUsableDescription(attrs[k])) return attrs[k].trim();
  }
  return "";
}

function extractCategoryIds(
  attrs: Record<string, unknown>,
  rels: Record<string, { data?: unknown }>,
): { primaryCategoryId: string; categoryIds: readonly string[] } {
  const primary =
    attrs.categoryId !== undefined && attrs.categoryId !== null && String(attrs.categoryId).trim() !== "0"
      ? String(attrs.categoryId).trim()
      : "";
  const set = new Set<string>();
  if (primary) set.add(primary);

  const pushAny = (val: unknown): void => {
    if (Array.isArray(val)) {
      for (const el of val) {
        if (typeof el === "string" || typeof el === "number") {
          const s = String(el).trim();
          if (s && s !== "0") set.add(s);
        } else if (el && typeof el === "object") {
          const rec = el as Record<string, unknown>;
          const id = String(rec.id ?? rec.categoryId ?? "").trim();
          if (id && id !== "0") set.add(id);
        }
      }
    } else if (typeof val === "string" && val.includes(",")) {
      for (const part of val.split(",")) {
        const s = part.trim();
        if (s && s !== "0") set.add(s);
      }
    }
  };

  pushAny(attrs.categoryIds);
  pushAny(attrs.categories);
  pushAny(attrs.additionalCategoryIds);
  pushAny(attrs.secondaryCategoryIds);
  pushAny(attrs.allCategoryIds);

  for (const relKey of ["categories", "additionalCategories", "category"]) {
    const relData = rels[relKey]?.data;
    if (Array.isArray(relData)) {
      pushAny(relData);
    } else if (relData && typeof relData === "object") {
      const id = String((relData as Record<string, unknown>).id ?? "").trim();
      if (id && id !== "0") set.add(id);
    }
  }

  return {
    primaryCategoryId: primary || Array.from(set)[0] || "",
    categoryIds: Array.from(set),
  };
}

function extractDesi(attrs: Record<string, unknown>): number {
  for (const k of ["cbm", "desi", "volumetricWeight", "dezi", "weight"]) {
    const num = Number(attrs[k]);
    if (Number.isFinite(num) && num > 0) return num;
  }
  return 0;
}

function extractJsonApiError(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      errors?: Array<{ detail?: string; title?: string; status?: string }>;
      message?: string;
    };
    const first = parsed.errors?.[0];
    if (first?.detail) return `HTTP ${status}: ${first.detail}`;
    if (first?.title) return `HTTP ${status}: ${first.title}`;
    if (parsed.message) return `HTTP ${status}: ${parsed.message}`;
  } catch {
    // non-json error
  }
  const snippet = bodyText.trim().slice(0, 180);
  return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status}`;
}

export async function tsoftRequestAccessToken(
  storeDomain: string,
  apiVersion: string,
  clientId: string,
  clientSecret: string,
): Promise<TsoftTokenResult> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/auth/client-tokens`, {
    method: "POST",
    headers: {
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
    },
    body: JSON.stringify({
      data: {
        type: "client-tokens",
        attributes: {
          clientId: clientId.trim(),
          clientSecret: clientSecret.trim(),
        },
      },
    }),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft token alınamadı (${extractJsonApiError(res.status, text)})`);
  }

  const parsed = JSON.parse(text) as {
    data?: {
      attributes?: {
        accessToken?: string;
        expiresIn?: number;
      };
    };
  };
  const accessToken = parsed.data?.attributes?.accessToken;
  if (!accessToken) {
    throw new Error("T-Soft token yanıtında accessToken bulunamadı.");
  }
  const expiresIn = Number(parsed.data?.attributes?.expiresIn ?? 86400);
  const safeMs = Math.max(300, expiresIn - 300) * 1000;
  return {
    accessToken,
    expiresIn,
    expiresAt: new Date(Date.now() + safeMs).toISOString(),
  };
}

async function tsoftGetJson(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  pathAndQuery: string,
): Promise<Record<string, unknown>> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}${pathAndQuery}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
    },
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(extractJsonApiError(res.status, text));
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export async function tsoftFetchCustomerGroups(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
): Promise<readonly StorefrontCustomerGroup[]> {
  try {
    const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, "/customer/customer-groups?page[size]=100");
    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    return items
      .map((item) => {
        const id = String(item.id ?? "");
        const attrs = (item.attributes ?? {}) as Record<string, unknown>;
        const name = String(attrs.name ?? attrs.title ?? `Grup #${id}`).trim();
        const codeRaw = attrs.code ?? attrs.wsCode ?? attrs.wsAccountCode ?? attrs.groupCode;
        const code = codeRaw ? String(codeRaw).trim() : undefined;
        return { id, name, ...(code ? { code } : {}) };
      })
      .filter((g) => g.id.length > 0);
  } catch {
    return [];
  }
}

export async function tsoftTestConnection(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
): Promise<{ totalProducts: number; customerGroups: readonly StorefrontCustomerGroup[] }> {
  const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, "/catalog/products?page[size]=1");
  const meta = (json.meta ?? {}) as { page?: { total?: number } };
  const totalProducts = Number(meta.page?.total ?? 0);
  const customerGroups = await tsoftFetchCustomerGroups(storeDomain, apiVersion, accessToken);
  return { totalProducts, customerGroups };
}

function isCategoryRecordActive(attrs: Record<string, unknown>): boolean {
  const passiveRaw = attrs.isPassive ?? attrs.passive ?? attrs.isDeleted ?? attrs.deleted;
  if (passiveRaw !== undefined && passiveRaw !== null) {
    const s = String(passiveRaw).trim().toLowerCase();
    if (passiveRaw === true || s === "1" || s === "true") return false;
  }
  const activeRaw = attrs.isActive ?? attrs.active ?? attrs.isVisible ?? attrs.visibility ?? attrs.status;
  if (activeRaw !== undefined && activeRaw !== null) {
    const s = String(activeRaw).trim().toLowerCase();
    if (activeRaw === false || s === "0" || s === "false" || s === "passive" || s === "inactive") return false;
  }
  return true;
}

export async function tsoftFetchAllCategories(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  maxPages = 20,
): Promise<{ categories: readonly CatalogCategoryNode[]; pagesProcessed: number }> {
  // Pass 1: Prefer T-Soft's official nested storefront category tree (excludes old/duplicate raw records)
  try {
    const treeJson = await tsoftGetJson(storeDomain, apiVersion, accessToken, "/catalog/category-trees?page[size]=200");
    const treeItems = Array.isArray(treeJson.data) ? (treeJson.data as Array<Record<string, unknown>>) : [];
    if (treeItems.length > 0) {
      const flattened: CatalogCategoryNode[] = [];
      const seen = new Set<string>();

      const walkTreeNode = (raw: Record<string, unknown>, parentId: string, parentPath: string[], depth: number): void => {
        if (depth > 12) return;
        const attrs = (raw.attributes && typeof raw.attributes === "object" ? raw.attributes : raw) as Record<string, unknown>;
        const id = String(raw.id ?? attrs.id ?? attrs.categoryId ?? "").trim();
        if (!id || id === "0" || seen.has(id)) return;
        if (!isCategoryRecordActive(attrs)) return;
        seen.add(id);

        const name = String(attrs.name ?? attrs.title ?? `Kategori ${id}`).trim();
        const sortOrder = Number(attrs.listNo ?? attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? 0) || 0;
        const nextPath = [...parentPath, name];
        flattened.push({
          categoryId: id,
          parentId,
          name,
          fullPath: nextPath.join(" > "),
          sortOrder,
          isActive: true,
        });

        const children = attrs.children ?? raw.children;
        if (Array.isArray(children)) {
          for (const child of children) {
            if (child && typeof child === "object") {
              walkTreeNode(child as Record<string, unknown>, id, nextPath, depth + 1);
            }
          }
        }
      };

      for (const root of treeItems) {
        walkTreeNode(root, "", [], 0);
      }

      const hasAnyChild = flattened.some((c) => c.parentId !== "");
      if (flattened.length > 0 && hasAnyChild) {
        return { categories: flattened, pagesProcessed: 1 };
      }
    }
  } catch {
    // Fallback to paginated /catalog/categories
  }

  const rawNodes: Array<{
    categoryId: string;
    parentId: string;
    name: string;
    sortOrder: number;
    isActive: boolean;
  }> = [];

  let page = 1;
  let lastPage = 1;
  let pagesProcessed = 0;

  while (page <= lastPage && pagesProcessed < maxPages) {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/categories?page[size]=100&page[number]=${page}`,
    );
    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    const meta = (json.meta ?? {}) as { page?: { lastPage?: number } };
    lastPage = Math.max(1, Number(meta.page?.lastPage ?? 1));
    pagesProcessed += 1;

    for (const item of items) {
      const id = String(item.id ?? "").trim();
      if (!id) continue;
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const rels = (item.relationships ?? {}) as Record<string, { data?: { id?: string } | null }>;
      const parentVal =
        attrs.parentId ?? attrs.parentCategoryId ?? attrs.parent ?? rels.parent?.data?.id ?? "";
      const parentId =
        parentVal === null || parentVal === undefined || String(parentVal) === "0" ? "" : String(parentVal).trim();
      const name = String(attrs.name ?? attrs.title ?? `Kategori ${id}`).trim();
      const sortOrder = Number(attrs.listNo ?? attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? 0) || 0;
      const isActive = isCategoryRecordActive(attrs);
      rawNodes.push({ categoryId: id, parentId, name, sortOrder, isActive });
    }
    page += 1;
  }

  const byId = new Map(rawNodes.map((n) => [n.categoryId, n]));
  const categories: CatalogCategoryNode[] = rawNodes.map((n) => {
    const chain: string[] = [n.name];
    let cur = n.parentId;
    let guard = 0;
    while (cur && byId.has(cur) && guard < 12) {
      const parent = byId.get(cur)!;
      chain.unshift(parent.name);
      cur = parent.parentId;
      guard += 1;
    }
    return {
      categoryId: n.categoryId,
      parentId: n.parentId,
      name: n.name,
      fullPath: chain.join(" > "),
      sortOrder: n.sortOrder,
      isActive: n.isActive,
    };
  });

  return { categories, pagesProcessed };
}

function parseIncludedImages(
  storeDomain: string,
  included: readonly Record<string, unknown>[],
): Map<string, { url: string; sortOrder: number; id: string }> {
  const map = new Map<string, { url: string; sortOrder: number; id: string }>();
  for (const inc of included) {
    const type = String(inc.type ?? "").toLowerCase();
    if (!type.includes("image")) continue;
    const id = String(inc.id ?? "").trim();
    if (!id) continue;
    const attrs = (inc.attributes ?? {}) as Record<string, unknown>;
    const rawUrl = extractImageUrlFromObject(attrs);
    if (!rawUrl && !/^\d+$/.test(id)) continue;
    const sortOrder = Number(attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? attrs.listNo ?? 0) || 0;
    map.set(id, {
      id,
      url: rawUrl ? resolveImageUrl(storeDomain, rawUrl) : "",
      sortOrder,
    });
  }
  return map;
}

function parseProductItem(
  storeDomain: string,
  item: Record<string, unknown>,
  includedImages: Map<string, { url: string; sortOrder: number; id: string }>,
): TsoftProductRecord | null {
  const id = String(item.id ?? "").trim();
  if (!id) return null;
  const attrs = (item.attributes ?? {}) as Record<string, unknown>;
  const rels = (item.relationships ?? {}) as Record<string, { data?: unknown }>;

  const images: CatalogImageItem[] = [];
  const relImages = rels.images?.data;
  if (Array.isArray(relImages)) {
    const collected: Array<{ id: string; url: string; sortOrder: number }> = [];
    for (const ref of relImages) {
      const refId = String((ref as { id?: string }).id ?? "").trim();
      const found = includedImages.get(refId);
      if (found) collected.push(found);
    }
    collected.sort((a, b) => a.sortOrder - b.sortOrder);
    collected.forEach((img, idx) => {
      images.push({
        id: img.id,
        url: img.url,
        sortOrder: idx,
        isCover: idx === 0,
      });
    });
  } else if (Array.isArray(attrs.images)) {
    (attrs.images as Array<unknown>).forEach((entry, idx) => {
      const urlStr =
        typeof entry === "string"
          ? entry
          : extractImageUrlFromObject((entry ?? {}) as Record<string, unknown>);
      const resolved = resolveImageUrl(storeDomain, urlStr);
      if (resolved) {
        images.push({
          id: `tsoft_${id}_${idx}`,
          url: resolved,
          sortOrder: idx,
          isCover: idx === 0,
        });
      }
    });
  }

  const rawRelated = Array.isArray(attrs.relatedProductIds)
    ? (attrs.relatedProductIds as unknown[]).map((v) => String(v))
    : [];

  const { primaryCategoryId, categoryIds } = extractCategoryIds(attrs, rels);

  return {
    id,
    name: String(attrs.name ?? "").trim(),
    productCode: String(attrs.productCode ?? attrs.wsProductCode ?? "").trim(),
    catalogCode: String(attrs.catalogCode ?? "").trim(),
    barcode: String(attrs.barcode ?? "").trim(),
    slug: String(attrs.slug ?? "").trim(),
    seoTitle: String(attrs.seoTitle ?? "").trim(),
    seoDescription: String(attrs.seoDescription ?? "").trim(),
    descriptionHtml: extractDescriptionHtml(attrs),
    desi: extractDesi(attrs),
    categoryId: primaryCategoryId,
    categoryIds,
    categoryName: String(attrs.categoryName ?? "").trim(),
    categoryPath: String(attrs.categoryPath ?? "").trim(),
    visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
    hasImage: Boolean(attrs.hasImage) || images.length > 0,
    images,
    relatedProductIds: rawRelated,
    price: Number(attrs.price ?? 0) || 0,
    discountPrice: Number(attrs.discountPrice ?? 0) || 0,
    showWithDiscount:
      attrs.showWithDiscount === undefined || attrs.showWithDiscount === null
        ? null
        : attrs.showWithDiscount === true ||
          attrs.showWithDiscount === 1 ||
          attrs.showWithDiscount === "1" ||
          attrs.showWithDiscount === "true",
    stock: Number(attrs.stock ?? 0) || 0,
  };
}

export async function tsoftFetchProductsPage(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  pageNumber: number,
  pageSize = 50,
): Promise<TsoftProductsPageResult> {
  const json = await tsoftGetJson(
    storeDomain,
    apiVersion,
    accessToken,
    `/catalog/products?include=images&page[size]=${pageSize}&page[number]=${pageNumber}`,
  );
  const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
  const included = Array.isArray(json.included) ? (json.included as Array<Record<string, unknown>>) : [];
  const includedImages = parseIncludedImages(storeDomain, included);

  const products: TsoftProductRecord[] = [];
  for (const item of items) {
    const parsed = parseProductItem(storeDomain, item, includedImages);
    if (parsed) products.push(parsed);
  }

  const meta = (json.meta ?? {}) as {
    page?: { currentPage?: number; lastPage?: number; total?: number };
  };
  return {
    products,
    currentPage: Number(meta.page?.currentPage ?? pageNumber),
    lastPage: Math.max(1, Number(meta.page?.lastPage ?? 1)),
    total: Number(meta.page?.total ?? products.length),
  };
}

export async function tsoftFetchSingleProduct(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<TsoftProductRecord | null> {
  const json = await tsoftGetJson(
    storeDomain,
    apiVersion,
    accessToken,
    `/catalog/products/${encodeURIComponent(productId)}?include=images`,
  );
  const item = (json.data ?? null) as Record<string, unknown> | null;
  if (!item) return null;
  const included = Array.isArray(json.included) ? (json.included as Array<Record<string, unknown>>) : [];
  const includedImages = parseIncludedImages(storeDomain, included);
  return parseProductItem(storeDomain, item, includedImages);
}

export async function tsoftFetchProductDesiFromVariants(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<number> {
  try {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/variants?filter[productId]=${encodeURIComponent(productId)}&page[size]=5`,
    );
    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    for (const item of items) {
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const val = extractDesi(attrs);
      if (val > 0) return val;
    }
    return 0;
  } catch {
    return 0;
  }
}

async function probeImageReachable(url: string, referer: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "follow",
      headers: {
        Referer: referer,
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
      },
    });
    if (!res.ok) return false;
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    return ct.startsWith("image/");
  } catch {
    return false;
  }
}

function imageSizeRank(url: string): number {
  if (/-B\.(?:jpe?g|png|webp|avif)/i.test(url) || /\/(?:buyuk|orjinal|original|large)\//i.test(url)) return 3;
  if (/-O\.(?:jpe?g|png|webp|avif)/i.test(url) || /\/(?:orta|medium)\//i.test(url)) return 2;
  if (/-K\.(?:jpe?g|png|webp|avif)/i.test(url) || /\/(?:kucuk|thumb|minik|small)\//i.test(url)) return 0;
  return 1;
}

function imageDedupKey(url: string): string {
  const clean = url.split("?")[0] ?? url;
  return clean
    .replace(/-(?:B|O|K)(?=\.(?:jpe?g|png|webp|avif)$)/i, "")
    .replace(/\/(?:buyuk|orjinal|original|large|orta|medium|kucuk|thumb|minik|small)\//i, "/")
    .toLowerCase();
}

function normalizeAltMatch(val: string): string {
  return val
    .replace(/&amp;/gi, "&")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractBestSrcFromImgTag(tag: string): string {
  const attrNames = [
    "data-zoom-image",
    "data-big",
    "data-large",
    "data-original",
    "data-src",
    "data-lazy",
    "src",
  ];
  for (const attr of attrNames) {
    const re = new RegExp(`\\b${attr}\\s*=\\s*["']([^"']+)["']`, "i");
    const m = tag.match(re);
    const val = m?.[1]?.trim() ?? "";
    if (val && !val.startsWith("data:") && !val.includes("blank.") && !val.includes("placeholder")) {
      return val;
    }
  }
  const srcsetMatch = tag.match(/\b(?:data-)?srcset\s*=\s*["']([^"']+)["']/i);
  if (srcsetMatch?.[1]) {
    const parts = srcsetMatch[1]
      .split(",")
      .map((p) => p.trim().split(/\s+/)[0] ?? "")
      .filter((u) => u && !u.startsWith("data:"));
    if (parts.length > 0) return parts[parts.length - 1]!;
  }
  return "";
}

async function scrapeProductPageImages(
  storeDomain: string,
  slug: string,
  productName = "",
): Promise<readonly CatalogImageItem[]> {
  const cleanSlug = slug.trim().replace(/^\/+/, "");
  if (!cleanSlug) return [];
  const domain = normalizeStoreDomain(storeDomain);
  const pageUrl = `https://${domain}/${cleanSlug}`;
  try {
    const res = await fetch(pageUrl, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        Accept: "text/html,application/xhtml+xml",
      },
    });
    if (!res.ok) return [];
    const html = await res.text();

    const bestByKey = new Map<string, { url: string; rank: number; order: number }>();
    let seq = 0;
    const registerUrl = (raw: string, allowSmall = false, allowAnyImageUrl = false): void => {
      const cleaned = raw.trim().replace(/&amp;/g, "&").replace(/\\\//g, "/");
      if (!cleaned || cleaned.startsWith("data:") || cleaned.endsWith(".svg")) return;
      const u = resolveImageUrl(domain, cleaned);
      if (!u || !/^https:\/\//i.test(u)) return;
      if (!allowAnyImageUrl && !/\.(?:jpe?g|png|webp|avif)(?:\?.*)?$/i.test(u)) return;
      const rank = imageSizeRank(u);
      if (!allowSmall && rank === 0) return;
      const key = imageDedupKey(u);
      const existing = bestByKey.get(key);
      if (!existing) {
        bestByKey.set(key, { url: u, rank, order: seq++ });
      } else if (rank > existing.rank) {
        bestByKey.set(key, { url: u, rank, order: existing.order });
      }
    };

    // 1. Direct gallery <img> tags matching the product's name in alt (e.g. "Product Name - 1", "- 2", "- 3", "- 4")
    const normProdName = normalizeAltMatch(productName);
    if (normProdName.length >= 4) {
      const numberedMatches: Array<{ num: number; url: string }> = [];
      const plainMatches: string[] = [];
      const imgTags = html.matchAll(/<img\b[^>]*>/gi);
      for (const m of imgTags) {
        const tag = m[0];
        if (!tag) continue;
        const altMatch = tag.match(/\balt\s*=\s*["']([^"']+)["']/i);
        if (!altMatch?.[1]) continue;
        const rawAlt = altMatch[1];
        const normAlt = normalizeAltMatch(rawAlt);
        if (!normAlt.startsWith(normProdName)) continue;
        const src = extractBestSrcFromImgTag(tag);
        if (!src) continue;
        const numMatch = rawAlt.match(/[-–]\s*(\d{1,2})\s*$/);
        if (numMatch?.[1]) {
          numberedMatches.push({ num: Number(numMatch[1]), url: src });
        } else {
          plainMatches.push(src);
        }
      }
      if (numberedMatches.length > 0) {
        numberedMatches.sort((a, b) => a.num - b.num);
        for (const item of numberedMatches) {
          registerUrl(item.url, true, true);
        }
      } else {
        for (const src of plainMatches) {
          registerUrl(src, true, true);
        }
      }
    }

    // 2. og:image (cover image)
    let ogUrl = "";
    const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
      ?? html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    if (ogMatch?.[1]) {
      ogUrl = resolveImageUrl(domain, ogMatch[1].replace(/&amp;/g, "&"));
      registerUrl(ogUrl, true, true);
    }

    // 3. Schema.org JSON-LD Product.image array
    const ldMatches = html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi);
    for (const m of ldMatches) {
      const body = m[1]?.trim();
      if (!body) continue;
      try {
        const parsed = JSON.parse(body) as Record<string, unknown> | Array<Record<string, unknown>>;
        const nodes = Array.isArray(parsed) ? parsed : [parsed];
        for (const node of nodes) {
          const imgField = node?.image;
          if (typeof imgField === "string") {
            registerUrl(imgField, true, true);
          } else if (Array.isArray(imgField)) {
            for (const entry of imgField) {
              if (typeof entry === "string") registerUrl(entry, true, true);
              else if (entry && typeof entry === "object" && typeof (entry as { url?: unknown }).url === "string") {
                registerUrl((entry as { url: string }).url, true, true);
              }
            }
          }
        }
      } catch {
        // ignore malformed JSON-LD
      }
    }

    // 4. Fallback: scan HTML for slug / og-prefix / T-Soft Data URLs only if gallery wasn't already found
    if (bestByKey.size <= 1) {
      const slugParts = cleanSlug.toLowerCase().split("-").filter((w) => w.length >= 2);
      const slugStem = slugParts.slice(0, Math.min(3, slugParts.length)).join("-");
      let ogStem = "";
      if (ogUrl) {
        try {
          const ogFile = new URL(ogUrl).pathname.split("/").pop() ?? "";
          const ogParts = ogFile.toLowerCase().split("-").filter((w) => w.length >= 2);
          if (ogParts.length >= 2) ogStem = ogParts.slice(0, Math.min(3, ogParts.length)).join("-");
        } catch {
          // ignore
        }
      }

      const allImgCandidates = html.matchAll(/(?:https?:\/\/[^"'\s<>\\]+|\/[A-Za-z0-9_\-./%]+)\.(?:jpe?g|png|webp|avif)(?:\?[^"'\s<>\\]*)?/gi);
      for (const m of allImgCandidates) {
        const raw = m[0];
        if (!raw) continue;
        const low = raw.toLowerCase();
        const matchesProduct =
          (slugStem.length >= 5 && low.includes(slugStem)) ||
          (ogStem.length >= 5 && low.includes(ogStem)) ||
          low.includes("/data/urunresimleri/") ||
          low.includes("/data/ecommercecatalog/");
        if (matchesProduct) {
          registerUrl(raw, false, false);
        }
      }
    }

    return Array.from(bestByKey.values())
      .sort((a, b) => a.order - b.order)
      .slice(0, 12)
      .map((entry, idx) => ({
        id: `page_${idx}`,
        url: entry.url,
        sortOrder: idx,
        isCover: idx === 0,
      }));
  } catch {
    return [];
  }
}

export async function tsoftResolveReachableImageUrls(
  storeDomain: string,
  images: readonly CatalogImageItem[],
  slug?: string,
  productName?: string,
): Promise<readonly CatalogImageItem[]> {
  const domain = normalizeStoreDomain(storeDomain);
  const referer = `https://${domain}/`;

  if (images.length > 0) {
    const first = images[0]!;
    if (first.url.startsWith("data:")) return images;
    // Upgrade T-Soft /Data/K/ (small thumbnail) or /Data/O/ (medium) URLs to /Data/B/ (full-res) when reachable
    const upgradedFirst = first.url.replace(/\/Data\/[KO]\//i, "/Data/B/").replace(/\/Data\/UrunResimleri\/kucuk\//i, "/Data/UrunResimleri/buyuk/");
    if (upgradedFirst !== first.url && (await probeImageReachable(upgradedFirst, referer))) {
      return images.map((img) =>
        img.url.startsWith("data:")
          ? img
          : {
              ...img,
              url: img.url
                .replace(/\/Data\/[KO]\//i, "/Data/B/")
                .replace(/\/Data\/UrunResimleri\/kucuk\//i, "/Data/UrunResimleri/buyuk/"),
            },
      );
    }
    const directOk = await probeImageReachable(first.url, referer);
    if (directOk) return images;

    let tail = "";
    try {
      const parsed = new URL(first.url);
      tail = parsed.pathname.replace(/^\/+/, "");
    } catch {
      tail = first.url.replace(/^\/+/, "");
    }

    if (tail && !tail.startsWith("Data/")) {
      const prefixes = [
        `https://${domain}/Data/UrunResimleri/buyuk/`,
        `https://${domain}/Data/UrunResimleri/orjinal/`,
        `https://${domain}/Data/UrunResimleri/`,
        `https://${domain}/Data/EcommerceCatalog/`,
        `https://${domain}/Data/`,
        `https://${domain}/uploads/`,
      ];
      for (const prefix of prefixes) {
        if (await probeImageReachable(`${prefix}${tail}`, referer)) {
          return images.map((img) => {
            if (img.url.startsWith("data:")) return img;
            let imgTail = "";
            try {
              imgTail = new URL(img.url).pathname.replace(/^\/+/, "");
            } catch {
              imgTail = img.url.replace(/^\/+/, "");
            }
            return { ...img, url: `${prefix}${imgTail}` };
          });
        }
      }
    }
  }

  if (slug) {
    const scraped = await scrapeProductPageImages(domain, slug, productName ?? "");
    if (scraped.length > 0) return scraped;
  }

  return images;
}

export async function tsoftFetchProductDealerSpecialPrice(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  dealerGroupId: string,
): Promise<{ price?: number; active?: boolean }> {
  if (!dealerGroupId) return {};
  const endpoints = [
    `/catalog/product-special-prices?filter[productId]=${encodeURIComponent(productId)}&page[size]=50`,
    `/catalog/special-prices?filter[productId]=${encodeURIComponent(productId)}&page[size]=50`,
  ];
  for (const ep of endpoints) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, ep);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      for (const item of items) {
        const attrs = (item.attributes ?? {}) as Record<string, unknown>;
        const rels = (item.relationships ?? {}) as Record<string, { data?: { id?: string } | null }>;
        const gId = String(
          attrs.customerGroupId ?? attrs.groupId ?? rels.customerGroup?.data?.id ?? "",
        ).trim();
        if (gId !== dealerGroupId) continue;
        const rawPrice =
          attrs.finalPrice ?? attrs.specialPriceValue ?? attrs.specialPrice ?? attrs.price ?? attrs.value;
        const numPrice = Number(rawPrice);
        const rawStatus = attrs.status ?? attrs.visibility ?? attrs.isActive;
        const active =
          rawStatus !== undefined
            ? Boolean(rawStatus) && String(rawStatus) !== "0" && String(rawStatus).toLowerCase() !== "false"
            : undefined;
        return {
          ...(Number.isFinite(numPrice) && numPrice > 0 ? { price: numPrice } : {}),
          ...(active !== undefined ? { active } : {}),
        };
      }
    } catch {
      // try next endpoint
    }
  }
  return {};
}

export async function tsoftFetchProductsDealerSpecialPricesBatch(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productIds: readonly string[],
  dealerGroupId: string,
): Promise<Map<string, { price?: number; active?: boolean }>> {
  const result = new Map<string, { price?: number; active?: boolean }>();
  const uniqueIds = Array.from(new Set(productIds.map((id) => id.trim()).filter(Boolean)));
  if (!dealerGroupId || uniqueIds.length === 0) return result;

  const joined = uniqueIds.join(",");
  const endpoints = [
    `/catalog/product-special-prices?filter[productId]=${encodeURIComponent(joined)}&page[size]=100`,
    `/catalog/special-prices?filter[productId]=${encodeURIComponent(joined)}&page[size]=100`,
  ];
  for (const ep of endpoints) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, ep);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      if (items.length === 0) continue;
      for (const item of items) {
        const attrs = (item.attributes ?? {}) as Record<string, unknown>;
        const rels = (item.relationships ?? {}) as Record<string, { data?: { id?: string } | null }>;
        const gId = String(
          attrs.customerGroupId ?? attrs.groupId ?? rels.customerGroup?.data?.id ?? "",
        ).trim();
        if (gId !== dealerGroupId) continue;
        const pId = String(attrs.productId ?? rels.product?.data?.id ?? "").trim();
        if (!pId) continue;
        const rawPrice =
          attrs.finalPrice ?? attrs.specialPriceValue ?? attrs.specialPrice ?? attrs.price ?? attrs.value;
        const numPrice = Number(rawPrice);
        const rawStatus = attrs.status ?? attrs.visibility ?? attrs.isActive;
        const active =
          rawStatus !== undefined
            ? Boolean(rawStatus) && String(rawStatus) !== "0" && String(rawStatus).toLowerCase() !== "false"
            : undefined;
        result.set(pId, {
          ...(Number.isFinite(numPrice) && numPrice > 0 ? { price: numPrice } : {}),
          ...(active !== undefined ? { active } : {}),
        });
      }
      if (result.size > 0) return result;
    } catch {
      // try next endpoint
    }
  }
  return result;
}

export interface TsoftFetchProductImagesDetailedResult {
  images: readonly CatalogImageItem[];
  source: string;
  errors: string[];
}

export async function tsoftFetchProductImagesDetailed(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<TsoftFetchProductImagesDetailedResult> {
  const errors: string[] = [];
  const parseListItems = (items: Array<Record<string, unknown>>): CatalogImageItem[] => {
    const collected: Array<{ id: string; url: string; sortOrder: number }> = [];
    for (const item of items) {
      const id = String(item.id ?? "").trim();
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const rawUrl = extractImageUrlFromObject(attrs);
      if (!rawUrl && !/^\d+$/.test(id)) continue;
      const sortOrder = Number(attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? attrs.listNo ?? 0) || 0;
      collected.push({
        id: id || `img_${collected.length}`,
        url: rawUrl ? resolveImageUrl(storeDomain, rawUrl) : "",
        sortOrder,
      });
    }
    collected.sort((a, b) => a.sortOrder - b.sortOrder);
    return collected.map((img, idx) => ({
      id: img.id,
      url: img.url,
      sortOrder: idx,
      isCover: idx === 0,
    }));
  };

  const endpoints = [
    { name: "product-images?filter[productId]&page[size]=50", path: `/catalog/product-images?filter[productId]=${encodeURIComponent(productId)}&page[size]=50` },
    { name: "product-images?filter[productId]", path: `/catalog/product-images?filter[productId]=${encodeURIComponent(productId)}` },
  ];

  for (const ep of endpoints) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, ep.path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      const parsed = parseListItems(items);
      if (parsed.length > 0) {
        return { images: parsed, source: ep.name, errors };
      }
    } catch (err) {
      errors.push(`${ep.name}: ${err instanceof Error ? err.message : "hata"}`);
    }
  }

  // Fallback: /catalog/products/{id}?include=images
  try {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/products/${encodeURIComponent(productId)}?include=images`,
    );
    const included = Array.isArray(json.included) ? (json.included as Array<Record<string, unknown>>) : [];
    const includedMap = parseIncludedImages(storeDomain, included);
    const dataObj = (json.data ?? {}) as Record<string, unknown>;
    const rels = (dataObj.relationships ?? {}) as Record<string, { data?: unknown }>;
    const relImages = Array.isArray(rels.images?.data) ? (rels.images.data as Array<Record<string, unknown>>) : [];

    const collected: Array<{ id: string; url: string; sortOrder: number }> = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < relImages.length; i += 1) {
      const refId = String(relImages[i]?.id ?? "").trim();
      if (!refId || seenIds.has(refId)) continue;
      seenIds.add(refId);
      const inc = includedMap.get(refId);
      collected.push({
        id: refId,
        url: inc?.url ?? "",
        sortOrder: inc?.sortOrder ?? i,
      });
    }
    for (const [incId, inc] of includedMap.entries()) {
      if (seenIds.has(incId)) continue;
      seenIds.add(incId);
      collected.push(inc);
    }
    collected.sort((a, b) => a.sortOrder - b.sortOrder);
    const parsed = collected.map((img, idx) => ({
      id: img.id,
      url: img.url,
      sortOrder: idx,
      isCover: idx === 0,
    }));
    if (parsed.length > 0) {
      return { images: parsed, source: "products/{id}?include=images", errors };
    }
  } catch (err) {
    errors.push(`products?include=images: ${err instanceof Error ? err.message : "hata"}`);
  }

  return { images: [], source: "none", errors };
}

export async function tsoftFetchProductImages(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<readonly CatalogImageItem[]> {
  const res = await tsoftFetchProductImagesDetailed(storeDomain, apiVersion, accessToken, productId);
  return res.images;
}

function decodeImageDataUri(dataUri: string): { bytes: Uint8Array; mime: string; ext: string } | null {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(dataUri.trim());
  if (!match) return null;
  const mime = (match[1] ?? "image/jpeg").toLowerCase();
  const b64 = (match[2] ?? "").replace(/\s+/g, "");
  const binStr = atob(b64);
  const bytes = new Uint8Array(binStr.length);
  for (let i = 0; i < binStr.length; i += 1) {
    bytes[i] = binStr.charCodeAt(i);
  }
  const ext = mime.includes("png")
    ? "png"
    : mime.includes("webp")
      ? "webp"
      : mime.includes("gif")
        ? "gif"
        : "jpg";
  return { bytes, mime, ext };
}

export async function tsoftUploadProductImage(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  imageUrlOrDataUri: string,
  listNo: number,
): Promise<{ id: string; url: string }> {
  let bytes: Uint8Array;
  let mime = "image/jpeg";
  let ext = "jpg";

  const trimmed = imageUrlOrDataUri.trim();
  if (trimmed.startsWith("data:image/")) {
    const decoded = decodeImageDataUri(trimmed);
    if (!decoded) throw new Error("Geçersiz görsel veri formatı (base64).");
    bytes = decoded.bytes;
    mime = decoded.mime;
    ext = decoded.ext;
  } else if (/^https?:\/\//i.test(trimmed)) {
    const domain = normalizeStoreDomain(storeDomain);
    const reqHeaders = {
      Referer: `https://${domain}/`,
      "User-Agent": "Mozilla/5.0",
    };
    const hiResUrl = trimmed
      .replace(/\/Data\/[KO]\//i, "/Data/B/")
      .replace(/\/Data\/UrunResimleri\/kucuk\//i, "/Data/UrunResimleri/buyuk/");
    let dl = hiResUrl !== trimmed ? await fetch(hiResUrl, { headers: reqHeaders }) : null;
    if (!dl || !dl.ok) {
      dl = await fetch(trimmed, { headers: reqHeaders });
    }
    if (!dl.ok) throw new Error(`Görsel indirilemedi (HTTP ${dl.status})`);
    const ct = (dl.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("png")) {
      mime = "image/png";
      ext = "png";
    } else if (ct.includes("webp")) {
      mime = "image/webp";
      ext = "webp";
    } else if (ct.includes("gif")) {
      mime = "image/gif";
      ext = "gif";
    }
    bytes = new Uint8Array(await dl.arrayBuffer());
  } else {
    throw new Error("Desteklenmeyen görsel kaynağı.");
  }

  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const form = new FormData();
  form.append("productId", String(productId));
  form.append("listNo", String(Math.max(1, listNo)));
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: mime });
  form.append("img1", blob, `product_${productId}_${listNo}.${ext}`);

  const res = await fetch(`${baseUrl}/catalog/product-images/-actions/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
    },
    body: form,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft görsel yükleme hatası (${extractJsonApiError(res.status, text)})`);
  }
  let parsedId = "";
  let parsedUrl = "";
  try {
    const json = JSON.parse(text) as {
      data?: Record<string, unknown> | Array<Record<string, unknown>>;
    };
    const item = Array.isArray(json.data) ? json.data[0] : json.data;
    if (item) {
      parsedId = String(item.id ?? "").trim();
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      parsedUrl = resolveImageUrl(storeDomain, extractImageUrlFromObject(attrs));
    }
  } catch {
    // Ignore parse error; caller re-fetches image list
  }
  return { id: parsedId, url: parsedUrl };
}

export async function tsoftDeleteProductImage(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  imageId: string,
): Promise<void> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/product-images/${encodeURIComponent(imageId)}`, {
    method: "DELETE",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
    },
  });
  if (!res.ok && res.status !== 404) {
    const text = await res.text();
    throw new Error(`T-Soft görsel silme hatası (${extractJsonApiError(res.status, text)})`);
  }
}

export async function tsoftSortProductImages(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  orderedNumericIds: readonly number[],
): Promise<boolean> {
  if (orderedNumericIds.length <= 1) return true;
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/product-images/-actions/sort`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ order: orderedNumericIds }),
  }).catch(() => null);
  if (res && res.ok) return true;

  // Fallback: PATCH each image's listNo
  let anyOk = false;
  for (let i = 0; i < orderedNumericIds.length; i += 1) {
    const imgId = orderedNumericIds[i];
    if (imgId === undefined) continue;
    const pRes = await fetch(`${baseUrl}/catalog/product-images/${imgId}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "product-images",
          id: String(imgId),
          attributes: { listNo: i + 1 },
        },
      }),
    }).catch(() => null);
    if (pRes && pRes.ok) anyOk = true;
  }
  return anyOk;
}

export async function tsoftFetchProductRelateds(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<readonly StorefrontRelatedProduct[]> {
  try {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/products/${encodeURIComponent(productId)}/-actions/relateds`,
    );
    const meta = (json.meta ?? {}) as {
      related?: Array<{ id?: number | string; name?: string; stock?: number }>;
    };
    const relList = Array.isArray(meta.related) ? meta.related : [];
    if (relList.length === 0) return [];

    const idList = relList
      .map((r) => String(r.id ?? "").trim())
      .filter((x) => /^\d+$/.test(x))
      .slice(0, 50);

    const metaById = new Map<string, { productCode: string; visibility: boolean; stock: number; name: string }>();
    if (idList.length > 0) {
      try {
        const batchJson = await tsoftGetJson(
          storeDomain,
          apiVersion,
          accessToken,
          `/catalog/products?filter[id]=${encodeURIComponent(idList.join(","))}&page[size]=50`,
        );
        const batchItems = Array.isArray(batchJson.data) ? (batchJson.data as Array<Record<string, unknown>>) : [];
        for (const it of batchItems) {
          const itId = String(it.id ?? "").trim();
          const attrs = (it.attributes ?? {}) as Record<string, unknown>;
          if (!itId) continue;
          metaById.set(itId, {
            productCode: String(attrs.productCode ?? attrs.wsProductCode ?? "").trim(),
            visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
            stock: Number(attrs.stock ?? 0) || 0,
            name: String(attrs.name ?? "").trim(),
          });
        }
      } catch {
        // enrichment is optional
      }
    }

    const results: StorefrontRelatedProduct[] = [];
    for (const r of relList) {
      const rid = String(r.id ?? "").trim();
      if (!rid) continue;
      const enriched = metaById.get(rid);
      results.push({
        id: rid,
        name: enriched?.name || String(r.name ?? `Ürün #${rid}`).trim(),
        productCode: enriched?.productCode || "",
        stock: Number(r.stock ?? enriched?.stock ?? 0) || 0,
        visibility: enriched?.visibility ?? true,
      });
    }
    return results;
  } catch {
    return [];
  }
}

export async function tsoftResolveProductCodesByIds(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productIds: readonly string[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const uniqueIds = Array.from(
    new Set(productIds.map((id) => String(id).trim()).filter((id) => /^\d+$/.test(id))),
  );
  if (uniqueIds.length === 0) return result;

  for (let i = 0; i < uniqueIds.length; i += 50) {
    const chunk = uniqueIds.slice(i, i + 50);
    try {
      const json = await tsoftGetJson(
        storeDomain,
        apiVersion,
        accessToken,
        `/catalog/products?filter[id]=${encodeURIComponent(chunk.join(","))}&page[size]=50`,
      );
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      for (const it of items) {
        const id = String(it.id ?? "").trim();
        const attrs = (it.attributes ?? {}) as Record<string, unknown>;
        const code = String(attrs.wsProductCode ?? attrs.productCode ?? "").trim();
        if (id && code) {
          result.set(id, code);
        }
      }
    } catch {
      // Ignore chunk error and continue with other chunks
    }
  }
  return result;
}

export async function tsoftSearchProducts(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  query: string,
  searchFields = "name,productCode,catalogCode,barcode",
): Promise<readonly StorefrontRelatedProduct[]> {
  const q = query.trim();
  if (!q) return [];
  const params = new URLSearchParams();
  params.set("filter[search]", q);
  if (searchFields) params.set("filter[searchFields]", searchFields);
  params.set("page[size]", "40");
  const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, `/catalog/products?${params.toString()}`);
  const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
  const results: StorefrontRelatedProduct[] = [];
  for (const item of items) {
    const id = String(item.id ?? "").trim();
    if (!id) continue;
    const attrs = (item.attributes ?? {}) as Record<string, unknown>;
    results.push({
      id,
      name: String(attrs.name ?? `Ürün #${id}`).trim(),
      productCode: String(attrs.productCode ?? attrs.wsProductCode ?? attrs.code ?? "").trim(),
      stock: Number(attrs.stock ?? 0) || 0,
      visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
    });
  }
  return results;
}

export async function tsoftFindProductByCode(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productCode: string,
  colorCode?: string,
): Promise<{ id: string; productCode: string; visibility: boolean } | null> {
  const base = productCode.trim();
  const color = (colorCode ?? "").trim();
  if (!base) return null;

  const hasColor = Boolean(color && color.toUpperCase() !== "STD");
  const exactCandidates: string[] = [];
  if (hasColor) {
    exactCandidates.push(`${base}-${color}`, `${base}_${color}`, `${base}${color}`);
  } else {
    exactCandidates.push(base);
  }
  const exactSet = new Set(exactCandidates.map((c) => c.toUpperCase()));

  const paths: string[] = [];
  for (const cand of exactCandidates.slice(0, 2)) {
    paths.push(`/catalog/products?filter[productCode]=${encodeURIComponent(cand)}&page[size]=10`);
    paths.push(`/catalog/products?filter[wsProductCode]=${encodeURIComponent(cand)}&page[size]=10`);
    paths.push(
      `/catalog/products?filter[search]=${encodeURIComponent(cand)}&filter[searchFields]=productCode,wsProductCode,catalogCode,barcode&page[size]=20`,
    );
  }
  paths.push(
    `/catalog/products?filter[search]=${encodeURIComponent(base)}&filter[searchFields]=productCode,wsProductCode,catalogCode&page[size]=50`,
  );

  for (const path of paths) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      for (const item of items) {
        const id = String(item.id ?? "").trim();
        if (!id) continue;
        const attrs = (item.attributes ?? {}) as Record<string, unknown>;
        const wsCode = String(attrs.productCode ?? attrs.wsProductCode ?? attrs.code ?? "").trim();
        const wsUp = wsCode.toUpperCase();
        if (wsUp && exactSet.has(wsUp)) {
          return {
            id,
            productCode: wsCode,
            visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
          };
        }
      }
      if (!hasColor && items.length === 1) {
        const only = items[0]!;
        const id = String(only.id ?? "").trim();
        if (id) {
          const attrs = (only.attributes ?? {}) as Record<string, unknown>;
          return {
            id,
            productCode: String(attrs.productCode ?? attrs.wsProductCode ?? attrs.code ?? base).trim(),
            visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
          };
        }
      }
    } catch {
      // Try next query variant
    }
  }

  return null;
}

export async function tsoftFindProductBySlug(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  slug: string,
): Promise<{ id: string; productCode: string; name: string; slug: string } | null> {
  const target = slug.trim().replace(/^\/+/, "").toLowerCase();
  if (!target) return null;

  const paths = [
    `/catalog/products?filter[slug]=${encodeURIComponent(target)}&page[size]=10`,
    `/catalog/products?filter[search]=${encodeURIComponent(target)}&filter[searchFields]=slug&page[size]=20`,
  ];

  for (const path of paths) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      for (const item of items) {
        const id = String(item.id ?? "").trim();
        if (!id) continue;
        const attrs = (item.attributes ?? {}) as Record<string, unknown>;
        const itemSlug = String(attrs.slug ?? "").trim().replace(/^\/+/, "").toLowerCase();
        if (itemSlug === target) {
          return {
            id,
            productCode: String(attrs.productCode ?? attrs.wsProductCode ?? attrs.code ?? "").trim(),
            name: String(attrs.name ?? "").trim(),
            slug: itemSlug,
          };
        }
      }
    } catch {
      // Try next query variant
    }
  }

  return null;
}

export async function tsoftCrossRelateProduct(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  type: "related" | "substitution" | "accessories" = "related",
): Promise<void> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/products/${encodeURIComponent(productId)}/-actions/cross-relate`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ type }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft çapraz bağlama hatası (${extractJsonApiError(res.status, text)})`);
  }
}

export async function tsoftFetchFilterGroupsAndOptions(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
): Promise<readonly StorefrontFilterGroup[]> {
  try {
    const groupItems: Array<Record<string, unknown>> = [];
    let grpPage = 1;
    let grpLastPage = 1;
    while (grpPage <= grpLastPage && grpPage <= 5) {
      const groupsJson = await tsoftGetJson(
        storeDomain,
        apiVersion,
        accessToken,
        `/catalog/filter-groups?page[size]=100&page[number]=${grpPage}`,
      );
      const pageItems = Array.isArray(groupsJson.data) ? (groupsJson.data as Array<Record<string, unknown>>) : [];
      groupItems.push(...pageItems);
      const grpMeta = (groupsJson.meta ?? {}) as { page?: { lastPage?: number } };
      grpLastPage = Math.max(1, Number(grpMeta.page?.lastPage ?? 1));
      if (pageItems.length === 0) break;
      grpPage += 1;
    }
    if (groupItems.length === 0) return [];

    const optionsByGroup = new Map<string, StorefrontFilterOption[]>();
    let optPage = 1;
    let optLastPage = 1;
    while (optPage <= optLastPage && optPage <= 10) {
      try {
        const optJson = await tsoftGetJson(
          storeDomain,
          apiVersion,
          accessToken,
          `/catalog/filter-options?page[size]=200&page[number]=${optPage}`,
        );
        const optItems = Array.isArray(optJson.data) ? (optJson.data as Array<Record<string, unknown>>) : [];
        const meta = (optJson.meta ?? {}) as { page?: { lastPage?: number } };
        optLastPage = Math.max(1, Number(meta.page?.lastPage ?? 1));
        for (const item of optItems) {
          const id = String(item.id ?? "").trim();
          const attrs = (item.attributes ?? {}) as Record<string, unknown>;
          const rels = (item.relationships ?? {}) as Record<string, { data?: { id?: string } | null }>;
          const groupId = String(
            attrs.groupId ?? attrs.filterGroupId ?? rels.filterGroup?.data?.id ?? rels.group?.data?.id ?? "",
          ).trim();
          const name = String(attrs.name ?? attrs.value ?? attrs.title ?? `Seçenek #${id}`).trim();
          if (!id || !groupId) continue;
          const list = optionsByGroup.get(groupId) ?? [];
          list.push({ id, groupId, name });
          optionsByGroup.set(groupId, list);
        }
        if (optItems.length === 0) break;
        optPage += 1;
      } catch {
        break;
      }
    }

    const results: StorefrontFilterGroup[] = [];
    for (const item of groupItems) {
      const id = String(item.id ?? "").trim();
      if (!id) continue;
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const name = String(attrs.name ?? attrs.title ?? `Filtre #${id}`).trim();
      // T-Soft filter types: 0 = multi, 1 = single, 2 = decimal (or string equivalents)
      const rawType = String(attrs.type ?? attrs.inputType ?? "multi").trim().toLowerCase();
      const inputType: "multi" | "single" | "decimal" =
        rawType === "2" || rawType.includes("decimal") || rawType.includes("numeric")
          ? "decimal"
          : rawType === "1" || rawType.includes("single") || rawType === "radio" || rawType === "select"
            ? "single"
            : "multi";
      const options = optionsByGroup.get(id) ?? [];
      results.push({ id, name, inputType, options });
    }
    return results;
  } catch {
    return [];
  }
}

export async function tsoftFetchProductFilters(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  filterGroups: readonly StorefrontFilterGroup[] = [],
): Promise<readonly StorefrontAssignedFilter[]> {
  try {
    let json: Record<string, unknown>;
    try {
      json = await tsoftGetJson(
        storeDomain,
        apiVersion,
        accessToken,
        `/catalog/product-filters?filter[productId]=${encodeURIComponent(productId)}&include=group&page[size]=100`,
      );
    } catch {
      json = await tsoftGetJson(
        storeDomain,
        apiVersion,
        accessToken,
        `/catalog/product-filters?filter[productId]=${encodeURIComponent(productId)}&page[size]=100`,
      );
    }

    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    const optionToGroup = new Map<string, string>();
    for (const g of filterGroups) {
      for (const o of g.options) {
        optionToGroup.set(o.id, g.id);
      }
    }

    const byGroup = new Map<string, { optionIds: Set<string>; decimalValue?: string }>();

    const addOpt = (gId: string, oId: string): void => {
      const cleanO = oId.trim();
      if (!cleanO || cleanO === "0") return;
      const resolvedG = gId.trim() || optionToGroup.get(cleanO) || "";
      if (!resolvedG) return;
      const entry = byGroup.get(resolvedG) ?? { optionIds: new Set<string>() };
      entry.optionIds.add(cleanO);
      byGroup.set(resolvedG, entry);
    };

    for (const item of items) {
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const rels = (item.relationships ?? {}) as Record<string, { data?: unknown }>;

      let groupId = String(
        attrs.groupId ??
          attrs.filterGroupId ??
          attrs.group_id ??
          attrs.filter_group_id ??
          (rels.filterGroup?.data as { id?: string } | undefined)?.id ??
          (rels.group?.data as { id?: string } | undefined)?.id ??
          "",
      ).trim();

      // Scalar option ID fields
      for (const key of [
        "optionId",
        "filterOptionId",
        "option_id",
        "filter_option_id",
        "valueId",
        "filterValueId",
        "single",
      ]) {
        const v = attrs[key];
        if (v !== undefined && v !== null && String(v).trim() !== "" && String(v) !== "0") {
          addOpt(groupId, String(v));
        }
      }

      // Array option ID fields
      for (const key of ["optionIds", "filterOptionIds", "multi", "values", "options"]) {
        const arr = attrs[key];
        if (Array.isArray(arr)) {
          for (const el of arr) {
            if (typeof el === "string" || typeof el === "number") {
              addOpt(groupId, String(el));
            } else if (el && typeof el === "object") {
              const rec = el as Record<string, unknown>;
              const oid = String(rec.id ?? rec.optionId ?? rec.filterOptionId ?? "").trim();
              if (oid) addOpt(groupId, oid);
            }
          }
        }
      }

      // Relationship option IDs
      for (const relKey of ["filterOption", "option", "filterOptions", "options", "filterValue"]) {
        const relData = rels[relKey]?.data;
        if (Array.isArray(relData)) {
          for (const el of relData) {
            const oid = String((el as { id?: string })?.id ?? "").trim();
            if (oid) addOpt(groupId, oid);
          }
        } else if (relData && typeof relData === "object") {
          const oid = String((relData as { id?: string }).id ?? "").trim();
          if (oid) addOpt(groupId, oid);
        }
      }

      // Decimal value
      if (attrs.decimalValue !== undefined && attrs.decimalValue !== null && String(attrs.decimalValue).trim() !== "") {
        if (!groupId && attrs.filterGroupId) groupId = String(attrs.filterGroupId).trim();
        if (groupId) {
          const entry = byGroup.get(groupId) ?? { optionIds: new Set<string>() };
          entry.decimalValue = String(attrs.decimalValue).trim();
          byGroup.set(groupId, entry);
        }
      }
    }

    return Array.from(byGroup.entries()).map(([groupId, val]) => ({
      groupId,
      optionIds: Array.from(val.optionIds),
      ...(val.decimalValue ? { decimalValue: val.decimalValue } : {}),
    }));
  } catch {
    return [];
  }
}

export async function tsoftPatchProduct(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/products/${encodeURIComponent(productId)}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
    },
    body: JSON.stringify({
      data: {
        type: "products",
        id: productId,
        attributes,
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft ürün güncelleme hatası (${extractJsonApiError(res.status, text)})`);
  }
}

export interface TsoftPatchProductDiscountResult {
  readonly priceSaved: boolean;
  readonly showWithDiscountSaved: boolean;
  readonly showWithDiscountError: string | null;
}

/**
 * Patches parent product attributes, isolating `showWithDiscount` (which requires `write_products` scope)
 * from `price`/`discountPrice`/`stock` if a combined PATCH fails with 403/422.
 */
export async function tsoftPatchProductWithDiscountFallback(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  baseAttributes: Record<string, unknown>,
  showWithDiscount: boolean | undefined,
): Promise<TsoftPatchProductDiscountResult> {
  const hasBase = Object.keys(baseAttributes).length > 0;
  if (showWithDiscount === undefined) {
    if (hasBase) {
      await tsoftPatchProduct(storeDomain, apiVersion, accessToken, productId, baseAttributes);
    }
    return { priceSaved: hasBase, showWithDiscountSaved: true, showWithDiscountError: null };
  }

  const combined = { ...baseAttributes, showWithDiscount };
  try {
    await tsoftPatchProduct(storeDomain, apiVersion, accessToken, productId, combined);
    return { priceSaved: hasBase, showWithDiscountSaved: true, showWithDiscountError: null };
  } catch (combinedErr) {
    const msg = combinedErr instanceof Error ? combinedErr.message : String(combinedErr);
    const isScopeOrFieldErr = /403|422|showWithDiscount|write_products|scope/i.test(msg);
    if (!hasBase || !isScopeOrFieldErr) {
      if (!hasBase) {
        return { priceSaved: false, showWithDiscountSaved: false, showWithDiscountError: msg };
      }
      throw combinedErr;
    }
    // Save base price/stock fields without showWithDiscount first so pricing is never lost
    await tsoftPatchProduct(storeDomain, apiVersion, accessToken, productId, baseAttributes);
    // Retry showWithDiscount alone to capture exact error cleanly
    try {
      await tsoftPatchProduct(storeDomain, apiVersion, accessToken, productId, { showWithDiscount });
      return { priceSaved: true, showWithDiscountSaved: true, showWithDiscountError: null };
    } catch (flagErr) {
      return {
        priceSaved: true,
        showWithDiscountSaved: false,
        showWithDiscountError: flagErr instanceof Error ? flagErr.message : String(flagErr),
      };
    }
  }
}

export interface TsoftBatchPriceRowResult {
  readonly index: number;
  readonly status: "updated" | "failed";
  readonly id: string;
  readonly errorDetail: string | null;
}

export interface TsoftBatchPriceResponse {
  readonly updated: number;
  readonly failed: number;
  readonly results: readonly TsoftBatchPriceRowResult[];
}

function parseBatchPriceMeta(json: Record<string, unknown>): TsoftBatchPriceResponse {
  const meta = (json.meta ?? {}) as {
    updated?: number;
    failed?: number;
    results?: Array<{
      index?: number;
      status?: string;
      id?: string | number;
      errors?: Array<{ status?: string; detail?: string; title?: string }>;
    }>;
  };
  const rawResults = Array.isArray(meta.results) ? meta.results : [];
  const results: TsoftBatchPriceRowResult[] = rawResults.map((r, i) => {
    const isOk = String(r.status ?? "").toLowerCase() === "updated";
    const firstErr = Array.isArray(r.errors) && r.errors.length > 0 ? r.errors[0] : null;
    const errorDetail = isOk
      ? null
      : String(firstErr?.detail ?? firstErr?.title ?? "Batch fiyat satırı başarısız").trim();
    return {
      index: typeof r.index === "number" ? r.index : i,
      status: isOk ? "updated" : "failed",
      id: r.id !== undefined && r.id !== null ? String(r.id) : "",
      errorDetail,
    };
  });
  const updated = results.length > 0
    ? results.filter((r) => r.status === "updated").length
    : Number(meta.updated ?? 0);
  const failed = results.length > 0
    ? results.filter((r) => r.status === "failed").length
    : Number(meta.failed ?? 0);
  return { updated, failed, results };
}

export async function tsoftBatchUpdateProductPrices(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  products: ReadonlyArray<{
    readonly id: string | number;
    readonly price?: number;
    readonly discountPrice?: number;
    readonly showWithDiscount?: boolean;
  }>,
): Promise<TsoftBatchPriceResponse> {
  if (products.length === 0) return { updated: 0, failed: 0, results: [] };
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/products/-actions/batch-prices`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      products: products.map((p) => ({
        id: Number(p.id),
        ...(p.price !== undefined ? { price: p.price } : {}),
        ...(p.discountPrice !== undefined ? { discountPrice: p.discountPrice } : {}),
        ...(p.showWithDiscount !== undefined ? { showWithDiscount: p.showWithDiscount } : {}),
      })),
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft toplu ürün fiyat güncelleme hatası (${extractJsonApiError(res.status, text)})`);
  }
  const json = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  return parseBatchPriceMeta(json);
}

export async function tsoftBatchUpdateVariantPrices(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  variants: ReadonlyArray<{
    readonly id: string | number;
    readonly salePrice?: number;
    readonly salePriceDiscount?: number;
  }>,
): Promise<TsoftBatchPriceResponse> {
  if (variants.length === 0) return { updated: 0, failed: 0, results: [] };
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/variants/-actions/batch-prices`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      variants: variants.map((v) => ({
        id: Number(v.id),
        ...(v.salePrice !== undefined ? { salePrice: v.salePrice } : {}),
        ...(v.salePriceDiscount !== undefined ? { salePriceDiscount: v.salePriceDiscount } : {}),
      })),
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft toplu varyant fiyat güncelleme hatası (${extractJsonApiError(res.status, text)})`);
  }
  const json = (text ? JSON.parse(text) : {}) as Record<string, unknown>;
  return parseBatchPriceMeta(json);
}

export async function tsoftBatchProductAction(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
  operation: string,
  parameters: Record<string, unknown>,
): Promise<void> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(
    `${baseUrl}/catalog/products/-actions/batch?filter[id]=${encodeURIComponent(productId)}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ operation, parameters }),
    },
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft toplu işlem hatası [${operation}] (${extractJsonApiError(res.status, text)})`);
  }
}

export interface TsoftVariantRecord {
  readonly id: string;
  readonly productId: string;
  readonly barcode: string;
  readonly sku: string;
  readonly variantCode: string;
  readonly code: string;
  readonly typeId1?: number;
  readonly typeId2?: number;
  readonly typeName1?: string;
  readonly typeName2?: string;
  readonly stock: number;
  readonly salePrice: number | null;
  readonly salePriceDiscount: number | null;
}

export function tsoftVariantMatchesIdentifier(variant: TsoftVariantRecord, identifier: string): boolean {
  const needle = identifier.trim().toUpperCase();
  if (!needle) return false;
  if (variant.barcode.trim().length > 0) {
    return variant.barcode.trim().toUpperCase() === needle;
  }
  return (
    (variant.sku.trim().length > 0 && variant.sku.trim().toUpperCase() === needle) ||
    (variant.variantCode.trim().length > 0 && variant.variantCode.trim().toUpperCase() === needle) ||
    (variant.code.trim().length > 0 && variant.code.trim().toUpperCase() === needle)
  );
}

export interface UniqueVariantMatchResult<T> {
  readonly matchedByVariantId: Map<string, T>;
  readonly conflictedVariantIds: Set<string>;
  readonly claimedErpKeys: Set<string>;
  readonly conflictedKeys: Set<string>;
}

/**
 * Conflict-free 1-to-1 variant matching:
 * 1) Exact barcode matches take strict priority. Duplicate barcodes on T-Soft are marked conflicted.
 * 2) Fallback sku/variantCode/code matching ONLY applies to variants with an empty barcode AND
 *    ONLY to ERP keys not already claimed by a barcode match and not shared by multiple variants.
 */
export function buildUniqueVariantMatches<T>(
  liveVariants: readonly TsoftVariantRecord[],
  erpByKey: ReadonlyMap<string, T>,
): UniqueVariantMatchResult<T> {
  const matchedByVariantId = new Map<string, T>();
  const conflictedVariantIds = new Set<string>();
  const claimedErpKeys = new Set<string>();
  const conflictedKeys = new Set<string>();

  // Pass 1: exact barcode count & matching
  const variantsByBarcode = new Map<string, TsoftVariantRecord[]>();
  for (const lv of liveVariants) {
    const bc = lv.barcode.trim().toUpperCase();
    if (!bc) continue;
    const arr = variantsByBarcode.get(bc) ?? [];
    arr.push(lv);
    variantsByBarcode.set(bc, arr);
  }

  for (const [bc, arr] of variantsByBarcode.entries()) {
    if (arr.length > 1) {
      conflictedKeys.add(bc);
      for (const lv of arr) conflictedVariantIds.add(lv.id);
      continue;
    }
    const lv = arr[0];
    if (!lv) continue;
    const hit = erpByKey.get(bc);
    if (hit !== undefined) {
      matchedByVariantId.set(lv.id, hit);
      claimedErpKeys.add(bc);
    }
  }

  // Pass 2: fallback sku/variantCode/code ONLY for variants with empty barcode & unclaimed ERP keys
  const fallbackCandidatesByErpKey = new Map<string, TsoftVariantRecord[]>();
  for (const lv of liveVariants) {
    if (matchedByVariantId.has(lv.id) || conflictedVariantIds.has(lv.id)) continue;
    // If variant already has its own non-empty barcode that didn't match ERP, never cross-match via sku/variantCode
    if (lv.barcode.trim().length > 0) continue;
    const altKeys = new Set<string>();
    for (const raw of [lv.sku, lv.variantCode, lv.code]) {
      const k = raw.trim().toUpperCase();
      if (k && erpByKey.has(k)) altKeys.add(k);
    }
    if (altKeys.size > 1) {
      conflictedVariantIds.add(lv.id);
      for (const k of altKeys) conflictedKeys.add(k);
      continue;
    }
    for (const k of altKeys) {
      if (claimedErpKeys.has(k) || conflictedKeys.has(k)) {
        conflictedVariantIds.add(lv.id);
        conflictedKeys.add(k);
        continue;
      }
      const arr = fallbackCandidatesByErpKey.get(k) ?? [];
      arr.push(lv);
      fallbackCandidatesByErpKey.set(k, arr);
    }
  }

  for (const [k, arr] of fallbackCandidatesByErpKey.entries()) {
    if (arr.length > 1) {
      conflictedKeys.add(k);
      for (const lv of arr) conflictedVariantIds.add(lv.id);
      continue;
    }
    const lv = arr[0];
    if (!lv) continue;
    const hit = erpByKey.get(k);
    if (hit !== undefined) {
      matchedByVariantId.set(lv.id, hit);
      claimedErpKeys.add(k);
    }
  }

  return { matchedByVariantId, conflictedVariantIds, claimedErpKeys, conflictedKeys };
}

export function findUniqueVariantInList(
  variants: readonly TsoftVariantRecord[],
  identifier: string,
  allModelErpKeys?: ReadonlySet<string>,
): { readonly variant: TsoftVariantRecord | null; readonly conflicted: boolean } {
  const needle = identifier.trim().toUpperCase();
  if (!needle) return { variant: null, conflicted: false };

  const erpByKey = new Map<string, string>();
  erpByKey.set(needle, needle);
  if (allModelErpKeys) {
    for (const rawKey of allModelErpKeys) {
      const k = rawKey.trim().toUpperCase();
      if (k) erpByKey.set(k, k);
    }
  }

  const { matchedByVariantId, conflictedVariantIds, conflictedKeys } = buildUniqueVariantMatches(variants, erpByKey);
  if (conflictedKeys.has(needle)) {
    return { variant: null, conflicted: true };
  }
  for (const lv of variants) {
    if (matchedByVariantId.get(lv.id) === needle) {
      return { variant: lv, conflicted: false };
    }
  }
  for (const lv of variants) {
    if (!conflictedVariantIds.has(lv.id)) continue;
    if (
      lv.barcode.trim().toUpperCase() === needle ||
      lv.sku.trim().toUpperCase() === needle ||
      lv.variantCode.trim().toUpperCase() === needle ||
      lv.code.trim().toUpperCase() === needle
    ) {
      return { variant: null, conflicted: true };
    }
  }
  return { variant: null, conflicted: false };
}

function parseVariantItem(item: Record<string, unknown>): TsoftVariantRecord | null {
  const id = String(item.id ?? "").trim();
  if (!id) return null;
  const attrs = (item.attributes ?? {}) as Record<string, unknown>;
  const rels = (item.relationships ?? {}) as Record<string, unknown>;
  const prodRel = (rels.product as Record<string, unknown> | undefined)?.data as
    | Record<string, unknown>
    | undefined;
  const productId = String(attrs.productId ?? attrs.product_id ?? prodRel?.id ?? "").trim();
  const barcode = String(attrs.productBarcode ?? attrs.barcode ?? "").trim();
  const sku = String(attrs.sku ?? attrs.subProductCode ?? "").trim();
  const variantCode = String(attrs.variantCode ?? attrs.wsSubProductCode ?? "").trim();
  const code = String(attrs.code ?? sku ?? variantCode ?? "").trim();
  const typeId1Raw = Number(attrs.typeId1 ?? 0);
  const typeId2Raw = Number(attrs.typeId2 ?? 0);
  const typeName1 = String(attrs.typeName1 ?? "").trim();
  const typeName2 = String(attrs.typeName2 ?? "").trim();
  const stockRaw = Number(attrs.stock ?? 0);
  const salePriceRaw = attrs.salePrice !== undefined && attrs.salePrice !== null ? Number(attrs.salePrice) : NaN;
  const salePriceDiscountRaw =
    attrs.salePriceDiscount !== undefined && attrs.salePriceDiscount !== null ? Number(attrs.salePriceDiscount) : NaN;
  return {
    id,
    productId,
    barcode,
    sku,
    variantCode,
    code,
    ...(Number.isFinite(typeId1Raw) && typeId1Raw > 0 ? { typeId1: typeId1Raw } : {}),
    ...(Number.isFinite(typeId2Raw) && typeId2Raw > 0 ? { typeId2: typeId2Raw } : {}),
    ...(typeName1 ? { typeName1 } : {}),
    ...(typeName2 ? { typeName2 } : {}),
    stock: Number.isFinite(stockRaw) ? stockRaw : 0,
    salePrice: Number.isFinite(salePriceRaw) ? salePriceRaw : null,
    salePriceDiscount: Number.isFinite(salePriceDiscountRaw) ? salePriceDiscountRaw : null,
  };
}

export async function tsoftFetchVariantsByProductId(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<readonly TsoftVariantRecord[]> {
  const PAGE_SIZE = 100;
  const MAX_PAGES = 50;
  const results: TsoftVariantRecord[] = [];
  const seenIds = new Set<string>();

  for (let pageNumber = 1; pageNumber <= MAX_PAGES; pageNumber += 1) {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/variants?filter[productId]=${encodeURIComponent(productId)}&page[size]=${PAGE_SIZE}&page[number]=${pageNumber}`,
    );
    if (!Array.isArray(json.data)) {
      throw new Error(`T-Soft varyant listesi geçersiz yanıt döndürdü (productId=${productId}, page=${pageNumber}).`);
    }
    const items = json.data as Array<Record<string, unknown>>;
    let addedOnPage = 0;
    for (const item of items) {
      const parsed = parseVariantItem(item);
      if (parsed && !seenIds.has(parsed.id)) {
        seenIds.add(parsed.id);
        results.push(parsed);
        addedOnPage += 1;
      }
    }
    const links = json.links as Record<string, unknown> | undefined;
    const hasNextLink = links ? Boolean(links.next) : undefined;
    if (items.length < PAGE_SIZE || addedOnPage === 0 || hasNextLink === false) {
      return results;
    }
    if (pageNumber === MAX_PAGES) {
      throw new Error(`T-Soft varyant listesi ${MAX_PAGES} sayfa sınırını aştı (productId=${productId}).`);
    }
  }
  return results;
}

export async function tsoftFindVariantByBarcode(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  barcode: string,
): Promise<TsoftVariantRecord | null> {
  const clean = barcode.trim();
  if (!clean) return null;
  const needle = clean.toUpperCase();
  const barcodePaths = [
    `/catalog/variants?filter[exact.productBarcode]=${encodeURIComponent(clean)}&page[size]=10`,
    `/catalog/variants?filter[productBarcode]=${encodeURIComponent(clean)}&page[size]=10`,
  ];
  for (const path of barcodePaths) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      const exactHits: TsoftVariantRecord[] = [];
      for (const item of items) {
        const parsed = parseVariantItem(item);
        if (parsed && parsed.barcode.trim().toUpperCase() === needle) {
          exactHits.push(parsed);
        }
      }
      if (exactHits.length === 1) return exactHits[0] ?? null;
      if (exactHits.length > 1) return null; // Ambiguous duplicate barcode — refuse to guess
    } catch {
      // Try next query variant
    }
  }
  const fallbackPaths = [
    `/catalog/variants?filter[exact.sku]=${encodeURIComponent(clean)}&page[size]=10`,
    `/catalog/variants?filter[exact.variantCode]=${encodeURIComponent(clean)}&page[size]=10`,
  ];
  for (const path of fallbackPaths) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      const hits: TsoftVariantRecord[] = [];
      for (const item of items) {
        const parsed = parseVariantItem(item);
        if (!parsed || parsed.barcode.trim().length > 0) continue;
        if (
          parsed.sku.trim().toUpperCase() === needle ||
          parsed.variantCode.trim().toUpperCase() === needle ||
          parsed.code.trim().toUpperCase() === needle
        ) {
          hits.push(parsed);
        }
      }
      if (hits.length === 1) return hits[0] ?? null;
      if (hits.length > 1) return null;
    } catch {
      // Try next query variant
    }
  }
  return null;
}

export async function tsoftPatchVariant(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  variantId: string,
  attributes: Record<string, unknown>,
): Promise<void> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const res = await fetch(`${baseUrl}/catalog/variants/${encodeURIComponent(variantId)}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.api+json",
      "Content-Type": "application/vnd.api+json",
    },
    body: JSON.stringify({
      data: {
        type: "variants",
        id: variantId,
        attributes,
      },
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`T-Soft varyant güncelleme hatası (${extractJsonApiError(res.status, text)})`);
  }
}

export interface TsoftV3VariantInput {
  readonly barcode: string;
  readonly sizeLabel: string;
  readonly sizeCode?: string;
  readonly stock: number;
  readonly listPrice: number;
  readonly salePrice: number;
}

export interface TsoftV3CreateVariantsResult {
  readonly ok: boolean;
  readonly createdCount: number;
  readonly createdBarcodes: readonly string[];
  readonly failedCount: number;
  readonly postAttempted?: boolean;
  readonly postAttemptedBarcodes?: readonly string[];
  readonly errorMsg?: string;
}

interface TsoftV3VariantOption {
  readonly id: number;
  readonly groupId: number;
  readonly name: string;
}

interface TsoftV3VariantCatalogCacheEntry {
  readonly colorGroupId: number;
  readonly sizeGroupId: number;
  readonly optionsByGroup: Map<number, TsoftV3VariantOption[]>;
  readonly expiresAtMs: number;
}

const tsoftV3VariantCatalogCache = new Map<string, TsoftV3VariantCatalogCacheEntry>();

function normalizeVariantLabelExact(raw: string): string {
  return raw.trim().replace(/\s+/g, " ");
}

function normalizeVariantLabelTrLower(raw: string): string {
  return normalizeVariantLabelExact(raw).toLocaleLowerCase("tr");
}

function normalizeVariantLabelAsciiFold(raw: string): string {
  return normalizeVariantLabelTrLower(raw)
    .replace(/[ıİ]/g, "i")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ş/g, "s")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function normalizeSizeLabelHalf(raw: string): string {
  return normalizeVariantLabelAsciiFold(raw)
    .replace(/\s*1\/2\b/g, ".5")
    .replace(/½/g, ".5")
    .replace(/,/g, ".")
    .replace(/\s+/g, "");
}

function buildUniqueVariantSubCode(
  mainCode: string,
  rawSizeSuffix: string,
  usedSubCodes: Set<string>,
): string {
  const MAX_LEN = 30;
  const cleanMain = mainCode.trim();
  const cleanSuffix = (rawSizeSuffix.trim() || "STD").replace(/\s+/g, "");
  const boundedSuffix = cleanSuffix.length > 10 ? cleanSuffix.slice(-10) : cleanSuffix;

  // Preserve trailing -COLOR suffix inside mainCode when trimming to 30 chars
  const lastDash = cleanMain.lastIndexOf("-");
  const hasTrailingColor =
    lastDash > 0 &&
    lastDash < cleanMain.length - 1 &&
    cleanMain.length - lastDash - 1 <= 12;
  const basePart = hasTrailingColor ? cleanMain.slice(0, lastDash) : cleanMain;
  const colorPart = hasTrailingColor ? cleanMain.slice(lastDash) : "";

  const baseTail = `${colorPart}-${boundedSuffix}`;
  const basePrefixMax = Math.max(1, MAX_LEN - baseTail.length);
  let candidate = `${basePart.slice(0, basePrefixMax)}${baseTail}`.slice(0, MAX_LEN);
  let attempt = 1;
  while (usedSubCodes.has(candidate.toUpperCase())) {
    attempt += 1;
    const disambigTail = `${colorPart}-${boundedSuffix}-${attempt}`;
    const prefixMax = Math.max(1, MAX_LEN - disambigTail.length);
    candidate = `${basePart.slice(0, prefixMax)}${disambigTail}`.slice(0, MAX_LEN);
  }
  usedSubCodes.add(candidate.toUpperCase());
  return candidate;
}

export function buildCanonicalMainProductCode(productCode: string, colorCode: string): string {
  const pc = productCode.trim();
  const colorPart = colorCode.trim();
  if (!pc) return "";
  return (
    colorPart &&
    colorPart.toUpperCase() !== "STD" &&
    !pc.toUpperCase().endsWith(`-${colorPart.toUpperCase()}`)
      ? `${pc.slice(0, Math.max(1, 30 - colorPart.length - 1))}-${colorPart}`
      : pc
  ).slice(0, 30);
}

export interface VariantSkuBackfillCheckResult {
  readonly ok: boolean;
  readonly expectedCode: string;
  readonly reason?: string;
}

/**
 * Validates that a live T-Soft variantCode matches the canonical ERP code-generation rule
 * (main product + color + ERP size code/label, respecting 30-char truncation) before copying
 * it into an empty Alt Ürün Kodu (sku) field. Never accepts wrong-size or wrong-product codes.
 */
export function verifyVariantCodeForSkuBackfill(params: {
  readonly candidateVariantCode: string;
  readonly barcode: string;
  readonly mainProductCode?: string;
  readonly productCode?: string;
  readonly colorCode?: string;
  readonly sizeCode?: string;
  readonly sizeName?: string;
}): VariantSkuBackfillCheckResult {
  const candidate = params.candidateVariantCode.trim();
  const bcUpper = params.barcode.trim().toUpperCase();
  if (!candidate || (bcUpper && candidate.toUpperCase() === bcUpper)) {
    return {
      ok: false,
      expectedCode: "",
      reason: "Webservis Kodu boş veya barkod ile aynı olduğu için Alt Ürün Kodu (sku) doldurulmadı.",
    };
  }
  const sizeSuffix = (params.sizeCode ?? "").trim() || (params.sizeName ?? "").trim();
  if (!sizeSuffix) {
    return {
      ok: false,
      expectedCode: "",
      reason: "ERP beden kodu/adı eksik olduğu için Webservis Kodu doğrulanamadı.",
    };
  }
  const erpMain = buildCanonicalMainProductCode(params.productCode ?? "", params.colorCode ?? "");
  const liveMain = (params.mainProductCode ?? "").trim();
  const canonicalMain = erpMain || liveMain;
  if (!canonicalMain) {
    return {
      ok: false,
      expectedCode: "",
      reason: "Ana ürün kodu eksik olduğu için Webservis Kodu doğrulanamadı.",
    };
  }
  if (erpMain && liveMain && erpMain.toUpperCase() !== liveMain.toUpperCase()) {
    const expectedFromErp = buildUniqueVariantSubCode(erpMain, sizeSuffix, new Set());
    return {
      ok: false,
      expectedCode: expectedFromErp,
      reason: `Ana ürün kodu uyuşmazlığı: T-Soft="${liveMain}", ERP beklenen="${erpMain}".`,
    };
  }
  const expectedCode = buildUniqueVariantSubCode(canonicalMain, sizeSuffix, new Set());
  if (candidate.toUpperCase() !== expectedCode.toUpperCase()) {
    return {
      ok: false,
      expectedCode,
      reason: `Webservis Kodu beklenen ERP koduyla uyuşmuyor (mevcut="${candidate}", beklenen="${expectedCode}").`,
    };
  }
  return { ok: true, expectedCode };
}

async function fetchTsoftV3VariantCatalog(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  forceRefresh = false,
): Promise<TsoftV3VariantCatalogCacheEntry> {
  const cacheKey = `${storeDomain.trim().toLowerCase()}::${apiVersion.trim()}`;
  if (!forceRefresh) {
    const cached = tsoftV3VariantCatalogCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      return cached;
    }
  }

  let colorGroupId = 0;
  let sizeGroupId = 0;
  let grpPage = 1;
  let grpLastPage = 1;
  while (grpPage <= grpLastPage && grpPage <= 5) {
    const grpJson = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/variant-groups?page[size]=100&page[number]=${grpPage}`,
    );
    const items = Array.isArray(grpJson.data) ? (grpJson.data as Array<Record<string, unknown>>) : [];
    const meta = (grpJson.meta ?? {}) as { page?: { lastPage?: number } };
    grpLastPage = Math.max(1, Number(meta.page?.lastPage ?? 1));
    for (const item of items) {
      const gid = Number(item.id ?? 0);
      if (!Number.isFinite(gid) || gid <= 0) continue;
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const gName = normalizeVariantLabelTrLower(String(attrs.groupName ?? attrs.name ?? attrs.title ?? ""));
      if (colorGroupId === 0 && /(?:renk|color|colour)/.test(gName)) {
        colorGroupId = gid;
      } else if (sizeGroupId === 0 && /(?:beden|numara|size|ölçü|olcu)/.test(gName)) {
        sizeGroupId = gid;
      }
    }
    if (items.length === 0) break;
    grpPage += 1;
  }

  const optionsByGroup = new Map<number, TsoftV3VariantOption[]>();
  let optPage = 1;
  let optLastPage = 1;
  while (optPage <= optLastPage && optPage <= 50) {
    const optJson = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/variant-group-options?page[size]=100&page[number]=${optPage}`,
    );
    const items = Array.isArray(optJson.data) ? (optJson.data as Array<Record<string, unknown>>) : [];
    const meta = (optJson.meta ?? {}) as { page?: { lastPage?: number } };
    optLastPage = Math.max(1, Number(meta.page?.lastPage ?? 1));
    for (const item of items) {
      const oid = Number(item.id ?? 0);
      if (!Number.isFinite(oid) || oid <= 0) continue;
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const rels = (item.relationships ?? {}) as Record<string, { data?: { id?: string } | null }>;
      const gid = Number(
        attrs.groupId ??
          attrs.variantGroupId ??
          attrs.typeGroupId ??
          rels.variantGroup?.data?.id ??
          rels.group?.data?.id ??
          0,
      );
      const name = normalizeVariantLabelExact(String(attrs.name ?? attrs.value ?? attrs.title ?? ""));
      if (!name || !Number.isFinite(gid) || gid <= 0) continue;
      const list = optionsByGroup.get(gid) ?? [];
      list.push({ id: oid, groupId: gid, name });
      optionsByGroup.set(gid, list);
    }
    if (items.length === 0) break;
    optPage += 1;
  }

  const entry: TsoftV3VariantCatalogCacheEntry = {
    colorGroupId,
    sizeGroupId,
    optionsByGroup,
    expiresAtMs: Date.now() + 10 * 60_000,
  };
  tsoftV3VariantCatalogCache.set(cacheKey, entry);
  return entry;
}

function findMatchingVariantOptionId(
  options: readonly TsoftV3VariantOption[],
  rawLabel: string,
  isSize: boolean,
): number {
  const exact = normalizeVariantLabelExact(rawLabel);
  if (!exact) return 0;
  const exactHit = options.find((o) => normalizeVariantLabelExact(o.name) === exact);
  if (exactHit) return exactHit.id;

  const trLower = normalizeVariantLabelTrLower(exact);
  const trHit = options.find((o) => normalizeVariantLabelTrLower(o.name) === trLower);
  if (trHit) return trHit.id;

  if (isSize) {
    const halfNorm = normalizeSizeLabelHalf(exact);
    const halfHit = options.find((o) => normalizeSizeLabelHalf(o.name) === halfNorm);
    if (halfHit) return halfHit.id;
  }

  const ascii = normalizeVariantLabelAsciiFold(exact);
  const asciiHit = options.find((o) => normalizeVariantLabelAsciiFold(o.name) === ascii);
  if (asciiHit) return asciiHit.id;

  return 0;
}

async function createTsoftV3VariantOption(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  groupId: number,
  name: string,
): Promise<number> {
  const baseUrl = buildBaseUrl(storeDomain, apiVersion);
  const cleanName = normalizeVariantLabelExact(name);
  if (!cleanName || groupId <= 0) return 0;

  const attemptPayloads: Array<Record<string, unknown>> = [
    { data: { type: "variant-group-options", attributes: { name: cleanName, groupId } } },
    { data: { type: "variant-group-options", attributes: { name: cleanName, variantGroupId: groupId } } },
  ];

  for (const payload of attemptPayloads) {
    const res = await fetch(`${baseUrl}/catalog/variant-group-options`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify(payload),
    });
    const text = await res.text();
    if (res.ok) {
      try {
        const parsed = JSON.parse(text) as { data?: { id?: string | number } };
        const createdId = Number(parsed.data?.id ?? 0);
        if (Number.isFinite(createdId) && createdId > 0) return createdId;
      } catch {
        // continue
      }
    }
    if (res.status !== 422 && res.status !== 400) break;
  }
  return 0;
}

async function resolveOrCreateVariantOptionId(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  catalog: TsoftV3VariantCatalogCacheEntry,
  groupId: number,
  rawLabel: string,
  isSize: boolean,
): Promise<number> {
  if (groupId <= 0) return 0;
  const label = normalizeVariantLabelExact(rawLabel);
  if (!label) return 0;
  const existing = catalog.optionsByGroup.get(groupId) ?? [];
  const hit = findMatchingVariantOptionId(existing, label, isSize);
  if (hit > 0) return hit;

  const createdName = isSize ? label : label.toLocaleUpperCase("tr");
  const createdId = await createTsoftV3VariantOption(storeDomain, apiVersion, accessToken, groupId, createdName);
  if (createdId > 0) {
    existing.push({ id: createdId, groupId, name: createdName });
    catalog.optionsByGroup.set(groupId, existing);
    return createdId;
  }
  return 0;
}

/**
 * Creates T-Soft variants via Admin API v3 `POST /catalog/variants` using explicit
 * `typeId1` (Renk), `typeId2` (Beden), `sku` / `variantCode` (`MainProductCode-SizeCode`), and `productBarcode`.
 * Guarantees size values never spill into Renk and Webservis Kodu never falls back to Barcode.
 */
export async function tsoftV3CreateVariants(params: {
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly accessToken: string;
  readonly productId: string;
  readonly mainProductCode: string;
  readonly colorName?: string;
  readonly defaultListPrice?: number;
  readonly defaultSalePrice: number;
  readonly existingVariants?: readonly TsoftVariantRecord[];
  readonly existingSubCodes?: ReadonlySet<string>;
  readonly forceActive?: boolean;
  readonly variants: readonly TsoftV3VariantInput[];
}): Promise<TsoftV3CreateVariantsResult> {
  const numericProductId = Number(params.productId.trim());
  const mainCode = params.mainProductCode.trim();
  const validVariants = params.variants.filter((v) => v.barcode.trim().length > 0);
  if (!Number.isFinite(numericProductId) || numericProductId <= 0 || !mainCode || validVariants.length === 0) {
    return {
      ok: false,
      createdCount: 0,
      createdBarcodes: [],
      failedCount: validVariants.length,
      errorMsg: "Eksik v3 varyant oluşturma parametreleri.",
    };
  }

  let catalog: Awaited<ReturnType<typeof fetchTsoftV3VariantCatalog>>;
  try {
    catalog = await fetchTsoftV3VariantCatalog(params.storeDomain, params.apiVersion, params.accessToken);
  } catch (catalogErr) {
    return {
      ok: false,
      createdCount: 0,
      createdBarcodes: [],
      failedCount: validVariants.length,
      postAttempted: false,
      postAttemptedBarcodes: [],
      errorMsg: catalogErr instanceof Error ? catalogErr.message : "T-Soft varyant grupları okunamadı.",
    };
  }
  if (catalog.colorGroupId <= 0 || catalog.sizeGroupId <= 0) {
    return {
      ok: false,
      createdCount: 0,
      createdBarcodes: [],
      failedCount: validVariants.length,
      postAttempted: false,
      postAttemptedBarcodes: [],
      errorMsg: `T-Soft varyant grupları (Renk/Beden) çözümlenemedi (renkGrup=${catalog.colorGroupId}, bedenGrup=${catalog.sizeGroupId}).`,
    };
  }

  // Only reuse existing sibling variant's typeId1 if it genuinely belongs to catalog.colorGroupId AND matches ERP colorName
  const rawColor = normalizeVariantLabelExact(params.colorName || "STANDART") || "STANDART";
  const colorGroupOptions = catalog.optionsByGroup.get(catalog.colorGroupId) ?? [];
  const colorOptionById = new Map<number, TsoftV3VariantOption>(colorGroupOptions.map((o) => [o.id, o]));
  let colorTypeId = 0;
  if (params.existingVariants) {
    const rawColorFold = normalizeVariantLabelAsciiFold(rawColor);
    for (const ev of params.existingVariants) {
      if (typeof ev.typeId1 === "number" && ev.typeId1 > 0) {
        const opt = colorOptionById.get(ev.typeId1);
        if (!opt) continue;
        const optFold = normalizeVariantLabelAsciiFold(opt.name);
        if (rawColorFold === "standart" || optFold === rawColorFold) {
          colorTypeId = ev.typeId1;
          break;
        }
      }
    }
  }
  if (colorTypeId <= 0) {
    try {
      colorTypeId = await resolveOrCreateVariantOptionId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        catalog,
        catalog.colorGroupId,
        rawColor,
        false,
      );
    } catch (colorErr) {
      return {
        ok: false,
        createdCount: 0,
        createdBarcodes: [],
        failedCount: validVariants.length,
        postAttempted: false,
        postAttemptedBarcodes: [],
        errorMsg: colorErr instanceof Error ? colorErr.message : "T-Soft Renk seçeneği çözümlenemedi.",
      };
    }
  }
  if (colorTypeId <= 0) {
    return {
      ok: false,
      createdCount: 0,
      createdBarcodes: [],
      failedCount: validVariants.length,
      postAttempted: false,
      postAttemptedBarcodes: [],
      errorMsg: `T-Soft Renk seçeneği oluşturulamadı/bulunamadı: ${params.colorName || "STANDART"}`,
    };
  }

  const usedSubCodes = new Set<string>(
    Array.from(params.existingSubCodes ?? [], (s) => s.trim().toUpperCase()).filter(Boolean),
  );
  if (params.existingVariants) {
    for (const ev of params.existingVariants) {
      for (const codeCandidate of [ev.sku, ev.variantCode, ev.code]) {
        const clean = codeCandidate.trim().toUpperCase();
        if (clean) usedSubCodes.add(clean);
      }
    }
  }

  const baseUrl = buildBaseUrl(params.storeDomain, params.apiVersion);
  const createdBarcodes: string[] = [];
  const postAttemptedBarcodeSet = new Set<string>();
  let failedCount = 0;
  let postAttempted = false;
  let firstError = "";

  for (const v of validVariants) {
    const trimmedBarcode = v.barcode.trim();
    const sizeLabel = normalizeVariantLabelExact(v.sizeLabel) || "STD";
    let sizeTypeId = 0;
    try {
      sizeTypeId = await resolveOrCreateVariantOptionId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        catalog,
        catalog.sizeGroupId,
        sizeLabel,
        true,
      );
    } catch (sizeErr) {
      failedCount += 1;
      if (!firstError) {
        firstError = `Barkod ${trimmedBarcode} (${sizeLabel}): ${sizeErr instanceof Error ? sizeErr.message : "Beden seçeneği çözümlenemedi"}`;
      }
      continue;
    }
    if (sizeTypeId <= 0) {
      failedCount += 1;
      if (!firstError) firstError = `Beden seçeneği bulunamadı/oluşturulamadı: ${sizeLabel}`;
      continue;
    }

    const sizeSuffix = (v.sizeCode ?? "").trim() || sizeLabel;
    const subCode = buildUniqueVariantSubCode(mainCode, sizeSuffix, usedSubCodes);
    const stockInt = Math.max(0, Math.round(v.stock));
    const fallbackList = params.defaultListPrice && params.defaultListPrice > 0 ? params.defaultListPrice : params.defaultSalePrice;
    const rawListPrice = v.listPrice > 0 ? v.listPrice : fallbackList;
    const rawDiscountPrice = v.salePrice > 0 ? v.salePrice : 0;
    const priceEval = evaluatePricePair(rawListPrice, rawDiscountPrice);
    const isActiveBool = params.forceActive ? true : stockInt > 0;

    const baseAttrs: Record<string, unknown> = {
      productId: numericProductId,
      typeId1: colorTypeId,
      typeId2: sizeTypeId,
      sku: subCode,
      variantCode: subCode,
      productBarcode: trimmedBarcode,
      stock: stockInt,
      ...(priceEval.normalTl > 0 ? { salePrice: priceEval.normalTl } : {}),
      ...(priceEval.isDiscounted && priceEval.discountTl > 0
        ? { salePriceDiscount: priceEval.discountTl }
        : priceEval.normalTl > 0
          ? { salePriceDiscount: priceEval.normalTl }
          : {}),
      isActive: isActiveBool,
    };

    const postVariant = async (attrs: Record<string, unknown>): Promise<{ ok: boolean; status: number; text: string }> => {
      postAttempted = true;
      postAttemptedBarcodeSet.add(trimmedBarcode.toUpperCase());
      try {
        const res = await fetch(`${baseUrl}/catalog/variants`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${params.accessToken}`,
            Accept: "application/vnd.api+json",
            "Content-Type": "application/vnd.api+json",
          },
          body: JSON.stringify({ data: { type: "variants", attributes: attrs } }),
          signal: AbortSignal.timeout(25000),
        });
        return { ok: res.ok, status: res.status, text: await res.text() };
      } catch (netErr) {
        // Network drop / timeout after POST initiated: preserve postAttempted=true so callers KEEP pending_verify!
        const msg = netErr instanceof Error ? netErr.message : String(netErr);
        return { ok: false, status: 0, text: `Bağlantı/zaman aşımı hatası (POST sonucu belirsiz): ${msg}` };
      }
    };

    let droppedVariantCode = false;
    let attempt = await postVariant(baseAttrs);
    // If store setting disallows setting variantCode directly (422), retry cleanly with sku only
    if (!attempt.ok && attempt.status === 422 && /variantCode|varyant kodu|wsSubProductCode/i.test(attempt.text)) {
      droppedVariantCode = true;
      const withoutVariantCode = { ...baseAttrs };
      delete withoutVariantCode.variantCode;
      attempt = await postVariant(withoutVariantCode);
    }
    // Fallback if API expects numeric 0/1 for isActive
    if (!attempt.ok && attempt.status === 422 && /isActive/i.test(attempt.text)) {
      const numericActiveAttrs: Record<string, unknown> = { ...baseAttrs, isActive: isActiveBool ? 1 : 0 };
      attempt = await postVariant(numericActiveAttrs);
      if (!attempt.ok && attempt.status === 422 && /variantCode|varyant kodu|wsSubProductCode/i.test(attempt.text)) {
        droppedVariantCode = true;
        const withoutVariantCode: Record<string, unknown> = { ...numericActiveAttrs };
        delete withoutVariantCode.variantCode;
        attempt = await postVariant(withoutVariantCode);
      }
    }

    if (attempt.ok) {
      // Verify actual stored sku/variantCode when 422 fallback dropped variantCode
      if (droppedVariantCode) {
        let verifiedStoredCode = false;
        let storedWs = "";
        let storedSku = "";
        try {
          const parsedJson = JSON.parse(attempt.text) as { data?: { attributes?: Record<string, unknown> } };
          const attrs = parsedJson.data?.attributes ?? {};
          storedSku = String(attrs.sku ?? "").trim();
          storedWs = String(attrs.variantCode ?? "").trim();
          const expectedUpper = subCode.toUpperCase();
          const bcUpper = v.barcode.trim().toUpperCase();
          if (
            storedSku.toUpperCase() === expectedUpper &&
            storedWs.toUpperCase() !== bcUpper
          ) {
            verifiedStoredCode = true;
          }
        } catch {
          verifiedStoredCode = false;
        }
        if (!verifiedStoredCode) {
          failedCount += 1;
          if (!firstError) {
            firstError = `Barkod ${v.barcode.trim()} (${sizeLabel}): 422 fallback sonrası kod doğrulanamadı (sku=${storedSku || "boş"}, variantCode=${storedWs || "boş"}, beklenen=${subCode}).`;
          }
          continue;
        }
      }
      createdBarcodes.push(v.barcode.trim());
    } else {
      failedCount += 1;
      if (!firstError) {
        firstError = `Barkod ${v.barcode.trim()} (${sizeLabel}): ${extractJsonApiError(attempt.status, attempt.text)}`;
      }
    }
  }

  return {
    ok: createdBarcodes.length > 0 && failedCount === 0,
    createdCount: createdBarcodes.length,
    createdBarcodes,
    failedCount,
    postAttempted,
    postAttemptedBarcodes: Array.from(postAttemptedBarcodeSet),
    ...(firstError ? { errorMsg: firstError } : {}),
  };
}

export interface TsoftV3RepairErpSkuInput {
  readonly barcode: string;
  readonly colorName: string;
  readonly colorCode: string;
  readonly sizeName: string;
  readonly sizeCode: string;
}

export interface TsoftV3PlannedVariantRepair {
  readonly storefrontId: string;
  readonly groupKey: string;
  readonly productCode: string;
  readonly productName: string;
  readonly externalProductId: string;
  readonly variantId: string;
  readonly barcode: string;
  readonly oldColor: string;
  readonly newColor: string;
  readonly oldSize: string;
  readonly newSize: string;
  readonly oldWsCode: string;
  readonly newWsCode: string;
  readonly oldTypeId1: number | null;
  readonly oldTypeId2: number | null;
  readonly oldSku: string;
  readonly oldVariantCode: string;
  readonly needsColorSizeFix: boolean;
  readonly needsCodeFix: boolean;
  readonly reasons: readonly string[];
  readonly issueType?: "color_size" | "ws_code" | "missing_sku";
  readonly issueTypes?: readonly ("color_size" | "ws_code" | "missing_sku")[];
  readonly currentValue?: string;
  readonly proposedValue?: string;
}

export interface TsoftV3VariantRepairPlanResult {
  readonly changes: readonly TsoftV3PlannedVariantRepair[];
  readonly skippedConflictedVariants: number;
  readonly matchedUniqueVariants: number;
  readonly codeMismatches?: readonly string[];
}

function variantLabelsMatch(a: string, b: string, isSize: boolean): boolean {
  const cleanA = normalizeVariantLabelExact(a);
  const cleanB = normalizeVariantLabelExact(b);
  if (!cleanA || !cleanB) return false;
  if (isSize) {
    return normalizeSizeLabelHalf(cleanA) === normalizeSizeLabelHalf(cleanB);
  }
  return normalizeVariantLabelAsciiFold(cleanA) === normalizeVariantLabelAsciiFold(cleanB);
}

/**
 * Pure planner that inspects live T-Soft variants against ERP SKUs and identifies ONLY broken variants:
 * - Strict 1-to-1 exact barcode matching (duplicate live/ERP barcodes are skipped as conflicted).
 * - Detects both shifted (size in Renk, Beden empty) AND swapped (Renk & Beden both populated but reversed).
 * - Does NOT blindly flag a variant just because typeId2 is empty when typeName1 already matches ERP color.
 * - Never touches healthy variants.
 * - Guarantees unique planned Webservis Kodu values within the product and batch.
 */
export function planTsoftV3VariantRepairs(params: {
  readonly storefrontId?: string;
  readonly groupKey: string;
  readonly productCode: string;
  readonly productName: string;
  readonly externalProductId: string;
  readonly mainProductCode: string;
  readonly liveVariants: readonly TsoftVariantRecord[];
  readonly erpSkus: readonly TsoftV3RepairErpSkuInput[];
  readonly batchUsedCodes?: Set<string>;
  readonly includeColorSize?: boolean;
  readonly includeWsCode?: boolean;
  readonly includeMissingSku?: boolean;
}): TsoftV3VariantRepairPlanResult {
  const includeColorSize = params.includeColorSize !== false;
  const includeWsCode = params.includeWsCode !== false;
  const includeMissingSku = params.includeMissingSku !== false;
  const mainCode = params.mainProductCode.trim();
  const liveByBarcode = new Map<string, TsoftVariantRecord[]>();
  for (const lv of params.liveVariants) {
    const bc = lv.barcode.trim().toUpperCase();
    if (!bc) continue;
    const arr = liveByBarcode.get(bc) ?? [];
    arr.push(lv);
    liveByBarcode.set(bc, arr);
  }

  const erpByBarcode = new Map<string, TsoftV3RepairErpSkuInput[]>();
  for (const sku of params.erpSkus) {
    const bc = sku.barcode.trim().toUpperCase();
    if (!bc) continue;
    const arr = erpByBarcode.get(bc) ?? [];
    arr.push(sku);
    erpByBarcode.set(bc, arr);
  }

  // First pass: collect all healthy (non-barcode) existing codes so planned new codes never collide
  const usedSubCodes = new Set<string>();
  if (params.batchUsedCodes) {
    for (const c of params.batchUsedCodes) usedSubCodes.add(c.toUpperCase());
  }
  for (const lv of params.liveVariants) {
    const bcUpper = lv.barcode.trim().toUpperCase();
    for (const candidate of [lv.variantCode, lv.sku, lv.code]) {
      const clean = candidate.trim().toUpperCase();
      if (clean && clean !== bcUpper) {
        usedSubCodes.add(clean);
      }
    }
  }

  const changes: TsoftV3PlannedVariantRepair[] = [];
  const codeMismatches: string[] = [];
  let skippedConflictedVariants = 0;
  let matchedUniqueVariants = 0;

  for (const [bcUpper, liveArr] of liveByBarcode.entries()) {
    const erpArr = erpByBarcode.get(bcUpper);
    if (!erpArr || erpArr.length === 0) continue;
    if (liveArr.length > 1 || erpArr.length > 1) {
      skippedConflictedVariants += liveArr.length;
      continue;
    }
    const lv = liveArr[0];
    const sku = erpArr[0];
    if (!lv || !sku) continue;
    matchedUniqueVariants += 1;

    const erpColorRaw = normalizeVariantLabelExact(sku.colorName || sku.colorCode);
    const erpSizeRaw = normalizeVariantLabelExact(sku.sizeName || sku.sizeCode);
    const hasVerifiedErpColorAndSize = erpColorRaw.length > 0 && erpSizeRaw.length > 0;

    const oldColor = normalizeVariantLabelExact(lv.typeName1 ?? "");
    const oldSize = normalizeVariantLabelExact(lv.typeName2 ?? "");
    const hasLiveSize = (typeof lv.typeId2 === "number" && lv.typeId2 > 0) || oldSize.length > 0;

    const colorMatchesErpColor = oldColor.length > 0 && variantLabelsMatch(oldColor, erpColorRaw, false);
    const colorMatchesErpSize = oldColor.length > 0 && variantLabelsMatch(oldColor, erpSizeRaw, true);
    const sizeMatchesErpColor = oldSize.length > 0 && variantLabelsMatch(oldSize, erpColorRaw, false);
    const sizeMatchesErpSize = oldSize.length > 0 && variantLabelsMatch(oldSize, erpSizeRaw, true);

    // Case 1: Beden empty AND Renk does NOT already match ERP color (e.g., Beden spilled into Renk or Renk is empty)
    const isShiftedIntoColor = !hasLiveSize && !colorMatchesErpColor && (colorMatchesErpSize || oldColor.length === 0);
    // Case 2: Both Renk & Beden populated, but swapped (Renk holds ERP size AND Beden holds ERP color)
    const isSwappedColorSize = hasLiveSize && colorMatchesErpSize && sizeMatchesErpColor && !colorMatchesErpColor && !sizeMatchesErpSize;
    const needsColorSizeFix = includeColorSize && hasVerifiedErpColorAndSize && (isShiftedIntoColor || isSwappedColorSize);

    const liveVariantCode = lv.variantCode.trim();
    const liveSku = lv.sku.trim();
    const oldWsCode = (liveVariantCode || liveSku).trim();
    const wsIsBarcode = liveVariantCode.toUpperCase() === bcUpper;
    const skuIsBarcode = liveSku.toUpperCase() === bcUpper;
    const wsCodeIsBarcode =
      includeWsCode &&
      ((oldWsCode.length > 0 && oldWsCode.toUpperCase() === bcUpper) ||
        wsIsBarcode ||
        (skuIsBarcode && !liveVariantCode));
    let needsMissingSkuFromVariantCode =
      includeMissingSku && !wsCodeIsBarcode && liveSku.length === 0 && liveVariantCode.length > 0 && liveVariantCode.toUpperCase() !== bcUpper;
    if (needsMissingSkuFromVariantCode) {
      const codeCheck = verifyVariantCodeForSkuBackfill({
        candidateVariantCode: liveVariantCode,
        barcode: lv.barcode,
        mainProductCode: mainCode,
        productCode: params.productCode,
        colorCode: sku.colorCode,
        sizeCode: sku.sizeCode,
        sizeName: sku.sizeName,
      });
      if (!codeCheck.ok) {
        needsMissingSkuFromVariantCode = false;
        skippedConflictedVariants += 1;
        codeMismatches.push(`Varyant (${lv.barcode.trim()}): ${codeCheck.reason ?? "Webservis Kodu beklenen ERP koduyla uyuşmuyor."}`);
      } else {
        const targetUpper = liveVariantCode.toUpperCase();
        const hasSiblingCodeCollision = params.liveVariants.some(
          (other) =>
            other.id !== lv.id &&
            (other.sku.trim().toUpperCase() === targetUpper || other.variantCode.trim().toUpperCase() === targetUpper),
        );
        if (hasSiblingCodeCollision) {
          needsMissingSkuFromVariantCode = false;
          skippedConflictedVariants += 1;
          codeMismatches.push(
            `Varyant (${lv.barcode.trim()}): Alt Ürün Kodu (sku) çakışması — "${liveVariantCode}" aynı üründe başka bir varyantta kullanılıyor.`,
          );
        }
      }
    }
    const needsCodeFix = (wsCodeIsBarcode && mainCode.length > 0 && erpSizeRaw.length > 0) || needsMissingSkuFromVariantCode;

    if (!needsColorSizeFix && !needsCodeFix) {
      continue;
    }

    const newColor = needsColorSizeFix ? erpColorRaw.toLocaleUpperCase("tr") : oldColor;
    const newSize = needsColorSizeFix ? erpSizeRaw : oldSize;
    let newWsCode = oldWsCode;
    if (wsCodeIsBarcode && mainCode.length > 0 && erpSizeRaw.length > 0) {
      const sizeSuffix = (sku.sizeCode || "").trim() || erpSizeRaw;
      newWsCode = buildUniqueVariantSubCode(mainCode, sizeSuffix, usedSubCodes);
      if (params.batchUsedCodes) {
        params.batchUsedCodes.add(newWsCode.toUpperCase());
      }
    } else if (needsMissingSkuFromVariantCode) {
      newWsCode = liveVariantCode;
      if (params.batchUsedCodes) {
        params.batchUsedCodes.add(newWsCode.toUpperCase());
      }
    }

    const reasons: string[] = [];
    if (needsColorSizeFix) {
      if (isSwappedColorSize) {
        reasons.push(`Renk/Beden ters (${oldColor} / ${oldSize} → ${newColor} / ${newSize})`);
      } else {
        reasons.push(oldColor ? `Renk/Beden kayık (${oldColor} / boş → ${newColor} / ${newSize})` : `Beden boş (${newColor} / ${newSize})`);
      }
    }
    const needsWsCodeFix = wsCodeIsBarcode && mainCode.length > 0 && erpSizeRaw.length > 0;
    const issueTypes: Array<"color_size" | "ws_code" | "missing_sku"> = [];
    const currentParts: string[] = [];
    const proposedParts: string[] = [];
    if (needsColorSizeFix) {
      issueTypes.push("color_size");
      currentParts.push(`${oldColor || "(boş)"} / ${oldSize || "(boş)"}`);
      proposedParts.push(`${newColor || "(boş)"} / ${newSize || "(boş)"}`);
    }
    if (needsWsCodeFix) {
      issueTypes.push("ws_code");
      reasons.push(`Webservis Kodu barkodla aynı (${oldWsCode} → ${newWsCode})`);
      currentParts.push(`WS: ${oldWsCode}`);
      proposedParts.push(`WS: ${newWsCode}`);
    } else if (needsMissingSkuFromVariantCode) {
      issueTypes.push("missing_sku");
      reasons.push(`Alt Ürün Kodu (sku) boş (boş → ${newWsCode})`);
      currentParts.push("SKU: (boş)");
      proposedParts.push(`SKU: ${newWsCode}`);
    }
    const primaryIssueType: "color_size" | "ws_code" | "missing_sku" = issueTypes[0] ?? "color_size";

    changes.push({
      storefrontId: params.storefrontId ?? "",
      groupKey: params.groupKey,
      productCode: params.productCode,
      productName: params.productName,
      externalProductId: params.externalProductId,
      variantId: lv.id,
      barcode: lv.barcode.trim(),
      oldColor,
      newColor,
      oldSize,
      newSize,
      oldWsCode,
      newWsCode,
      oldTypeId1: typeof lv.typeId1 === "number" && lv.typeId1 > 0 ? lv.typeId1 : null,
      oldTypeId2: typeof lv.typeId2 === "number" && lv.typeId2 > 0 ? lv.typeId2 : null,
      oldSku: lv.sku.trim(),
      oldVariantCode: lv.variantCode.trim(),
      needsColorSizeFix,
      needsCodeFix,
      reasons,
      issueType: primaryIssueType,
      issueTypes,
      currentValue: currentParts.join(" · "),
      proposedValue: proposedParts.join(" · "),
    });
  }

  return { changes, skippedConflictedVariants, matchedUniqueVariants, codeMismatches };
}

export interface TsoftV3RepairItemApplyResult {
  readonly variantId: string;
  readonly externalProductId: string;
  readonly barcode: string;
  readonly productCode: string;
  readonly verified: boolean;
  readonly oldTypeId1?: number | null;
  readonly oldTypeId2?: number | null;
  readonly oldSku?: string;
  readonly oldVariantCode?: string;
  readonly newTypeId1?: number | null;
  readonly newTypeId2?: number | null;
  readonly newSku?: string;
  readonly newVariantCode?: string;
  readonly error?: string;
}

export interface TsoftV3ApplyVariantRepairsResult {
  readonly repairedCount: number;
  readonly failedCount: number;
  readonly results: readonly TsoftV3RepairItemApplyResult[];
}

export async function tsoftFindVariantByCode(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  codeValue: string,
  excludeVariantId?: string,
): Promise<TsoftVariantRecord | null> {
  const clean = codeValue.trim();
  const needle = clean.toUpperCase();
  const excludeId = (excludeVariantId ?? "").trim();
  if (!clean) return null;
  const paths = [
    `/catalog/variants?filter[exact.variantCode]=${encodeURIComponent(clean)}&page[size]=10`,
    `/catalog/variants?filter[exact.sku]=${encodeURIComponent(clean)}&page[size]=10`,
  ];
  let lastError: Error | null = null;
  for (const path of paths) {
    try {
      const json = await tsoftGetJson(storeDomain, apiVersion, accessToken, path);
      const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
      for (const item of items) {
        const parsed = parseVariantItem(item);
        if (!parsed) continue;
        if (excludeId && parsed.id === excludeId) continue;
        if (
          parsed.variantCode.trim().toUpperCase() === needle ||
          parsed.sku.trim().toUpperCase() === needle ||
          parsed.code.trim().toUpperCase() === needle
        ) {
          return parsed;
        }
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error("Webservis kodu benzersizlik sorgusu başarısız");
    }
  }
  // Fail-closed: if any uniqueness lookup failed and no match was confirmed, throw instead of assuming unique
  if (lastError) {
    throw lastError;
  }
  return null;
}

/**
 * Applies planned variant repairs in-place via PATCH /catalog/variants/{id} WITHOUT deleting any product or variant,
 * WITHOUT modifying stock/price/category/images/product fields, WITH fail-closed store-wide Webservis Kodu uniqueness checks,
 * and WITH mandatory post-PATCH read-back verification of BOTH sku and variantCode from T-Soft.
 */
export async function tsoftV3ApplyVariantRepairs(params: {
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly accessToken: string;
  readonly externalProductId: string;
  readonly plannedChanges: readonly TsoftV3PlannedVariantRepair[];
  readonly existingVariants?: readonly TsoftVariantRecord[];
}): Promise<TsoftV3ApplyVariantRepairsResult> {
  if (params.plannedChanges.length === 0) {
    return { repairedCount: 0, failedCount: 0, results: [] };
  }

  const needsAnyOptionLookup = params.plannedChanges.some((c) => c.needsColorSizeFix);
  let catalog: TsoftV3VariantCatalogCacheEntry | null = null;
  if (needsAnyOptionLookup) {
    catalog = await fetchTsoftV3VariantCatalog(params.storeDomain, params.apiVersion, params.accessToken);
    if (catalog.colorGroupId <= 0 || catalog.sizeGroupId <= 0) {
      const errMsg = `T-Soft varyant grupları (Renk/Beden) bulunamadı (renkGrup=${catalog.colorGroupId}, bedenGrup=${catalog.sizeGroupId}).`;
      return {
        repairedCount: 0,
        failedCount: params.plannedChanges.length,
        results: params.plannedChanges.map((item) => ({
          variantId: item.variantId,
          externalProductId: item.externalProductId,
          barcode: item.barcode,
          productCode: item.productCode,
          verified: false,
          error: errMsg,
        })),
      };
    }
  }

  interface PatchedExpectation {
    readonly item: TsoftV3PlannedVariantRepair;
    readonly expectedColorTypeId: number;
    readonly expectedSizeTypeId: number;
  }

  const patchedExpectations: PatchedExpectation[] = [];
  const immediateFailures: TsoftV3RepairItemApplyResult[] = [];

  for (const item of params.plannedChanges) {
    const patchAttrs: Record<string, unknown> = {};
    let expectedColorTypeId = 0;
    let expectedSizeTypeId = 0;

    if (item.needsColorSizeFix && catalog) {
      expectedColorTypeId = await resolveOrCreateVariantOptionId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        catalog,
        catalog.colorGroupId,
        item.newColor,
        false,
      );
      expectedSizeTypeId = await resolveOrCreateVariantOptionId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        catalog,
        catalog.sizeGroupId,
        item.newSize,
        true,
      );
      if (expectedColorTypeId <= 0 || expectedSizeTypeId <= 0) {
        immediateFailures.push({
          variantId: item.variantId,
          externalProductId: item.externalProductId,
          barcode: item.barcode,
          productCode: item.productCode,
          verified: false,
          error: `T-Soft seçenek kimliği çözümlenemedi (Renk=${item.newColor}:${expectedColorTypeId}, Beden=${item.newSize}:${expectedSizeTypeId}).`,
        });
        continue;
      }
      patchAttrs.typeId1 = expectedColorTypeId;
      patchAttrs.typeId2 = expectedSizeTypeId;
    }

    if (item.needsCodeFix) {
      // Fail-closed store-wide uniqueness check before modifying sku/variantCode
      let existingOwner: TsoftVariantRecord | null = null;
      try {
        existingOwner = await tsoftFindVariantByCode(
          params.storeDomain,
          params.apiVersion,
          params.accessToken,
          item.newWsCode,
          item.variantId,
        );
      } catch (checkErr) {
        immediateFailures.push({
          variantId: item.variantId,
          externalProductId: item.externalProductId,
          barcode: item.barcode,
          productCode: item.productCode,
          verified: false,
          error: `Webservis kodu benzersizlik kontrolü doğrulanamadı (yazma durduruldu): ${checkErr instanceof Error ? checkErr.message : "Servis hatası"}`,
        });
        continue;
      }
      if (existingOwner && existingOwner.id !== item.variantId) {
        immediateFailures.push({
          variantId: item.variantId,
          externalProductId: item.externalProductId,
          barcode: item.barcode,
          productCode: item.productCode,
          verified: false,
          error: `Webservis kodu çakışması: "${item.newWsCode}" mağazada başka bir varyantta (#${existingOwner.id}) zaten kullanılıyor.`,
        });
        continue;
      }
      patchAttrs.sku = item.newWsCode;
      if (item.oldVariantCode.trim().toUpperCase() !== item.newWsCode.trim().toUpperCase()) {
        patchAttrs.variantCode = item.newWsCode;
      }
    }

    if (Object.keys(patchAttrs).length === 0) continue;

    try {
      await tsoftPatchVariant(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        item.variantId,
        patchAttrs,
      );
      patchedExpectations.push({ item, expectedColorTypeId, expectedSizeTypeId });
    } catch (patchErr) {
      const rawErr = patchErr instanceof Error ? patchErr.message : "Varyant güncelleme hatası";
      const isVariantCodeDisabled =
        item.needsCodeFix && /422/.test(rawErr) && /variantCode|varyant kodu|wsSubProductCode/i.test(rawErr);
      immediateFailures.push({
        variantId: item.variantId,
        externalProductId: item.externalProductId,
        barcode: item.barcode,
        productCode: item.productCode,
        verified: false,
        error: isVariantCodeDisabled
          ? `Mağazada "varyant kodu değiştirilebilir" ayarı kapalı olduğu için Webservis Kodu güncellenemedi (${rawErr}).`
          : rawErr,
      });
    }
  }

  // Mandatory post-PATCH read-back verification from T-Soft
  const finalResults: TsoftV3RepairItemApplyResult[] = [...immediateFailures];
  let repairedCount = 0;
  let failedCount = immediateFailures.length;

  if (patchedExpectations.length > 0) {
    let freshVariants: readonly TsoftVariantRecord[] | null = null;
    try {
      freshVariants = await tsoftFetchVariantsByProductId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        params.externalProductId,
      );
    } catch (readErr) {
      const readMsg = readErr instanceof Error ? readErr.message : "Doğrulama okuma hatası";
      for (const exp of patchedExpectations) {
        failedCount += 1;
        finalResults.push({
          variantId: exp.item.variantId,
          externalProductId: exp.item.externalProductId,
          barcode: exp.item.barcode,
          productCode: exp.item.productCode,
          verified: false,
          error: `Güncelleme sonrası T-Soft doğrulama okuması başarısız: ${readMsg}`,
        });
      }
      return { repairedCount, failedCount, results: finalResults };
    }

    const freshById = new Map<string, TsoftVariantRecord>();
    for (const fv of freshVariants) {
      freshById.set(fv.id, fv);
    }

    for (const exp of patchedExpectations) {
      const fv = freshById.get(exp.item.variantId);
      if (!fv) {
        failedCount += 1;
        finalResults.push({
          variantId: exp.item.variantId,
          externalProductId: exp.item.externalProductId,
          barcode: exp.item.barcode,
          productCode: exp.item.productCode,
          verified: false,
          error: "Güncelleme sonrası varyant T-Soft yanıtında bulunamadı.",
        });
        continue;
      }

      const mismatches: string[] = [];
      if (exp.item.needsColorSizeFix) {
        if (fv.typeId1 !== exp.expectedColorTypeId) {
          mismatches.push(`Renk doğrulanamadı (beklenen #${exp.expectedColorTypeId}, okunan #${fv.typeId1 ?? 0})`);
        }
        if (fv.typeId2 !== exp.expectedSizeTypeId) {
          mismatches.push(`Beden doğrulanamadı (beklenen #${exp.expectedSizeTypeId}, okunan #${fv.typeId2 ?? 0})`);
        }
      }
      if (exp.item.needsCodeFix) {
        const expectedCodeUpper = exp.item.newWsCode.toUpperCase();
        const liveWsUpper = fv.variantCode.trim().toUpperCase();
        const liveSkuUpper = fv.sku.trim().toUpperCase();
        if (liveWsUpper !== expectedCodeUpper) {
          mismatches.push(`variantCode doğrulanamadı (beklenen ${exp.item.newWsCode}, okunan ${fv.variantCode || "boş"})`);
        }
        if (liveSkuUpper !== expectedCodeUpper) {
          mismatches.push(`sku doğrulanamadı (beklenen ${exp.item.newWsCode}, okunan ${fv.sku || "boş"})`);
        }
      }

      if (mismatches.length === 0) {
        repairedCount += 1;
        finalResults.push({
          variantId: exp.item.variantId,
          externalProductId: exp.item.externalProductId,
          barcode: exp.item.barcode,
          productCode: exp.item.productCode,
          verified: true,
          oldTypeId1: exp.item.oldTypeId1,
          oldTypeId2: exp.item.oldTypeId2,
          oldSku: exp.item.oldSku,
          oldVariantCode: exp.item.oldVariantCode,
          newTypeId1: exp.item.needsColorSizeFix ? exp.expectedColorTypeId : exp.item.oldTypeId1,
          newTypeId2: exp.item.needsColorSizeFix ? exp.expectedSizeTypeId : exp.item.oldTypeId2,
          newSku: exp.item.needsCodeFix ? exp.item.newWsCode : exp.item.oldSku,
          newVariantCode: exp.item.needsCodeFix ? exp.item.newWsCode : exp.item.oldVariantCode,
        });
      } else {
        failedCount += 1;
        finalResults.push({
          variantId: exp.item.variantId,
          externalProductId: exp.item.externalProductId,
          barcode: exp.item.barcode,
          productCode: exp.item.productCode,
          verified: false,
          error: mismatches.join(" · "),
        });
      }
    }
  }

  return { repairedCount, failedCount, results: finalResults };
}

export interface TsoftV3RollbackSnapshotInput {
  readonly snapshotId: string;
  readonly externalProductId: string;
  readonly variantId: string;
  readonly barcode: string;
  readonly productCode: string;
  readonly oldTypeId1: number | null;
  readonly oldTypeId2: number | null;
  readonly oldSku: string;
  readonly oldVariantCode: string;
  readonly newTypeId1: number | null;
  readonly newTypeId2: number | null;
  readonly newSku: string;
  readonly newVariantCode: string;
}

export interface TsoftV3RollbackItemResult {
  readonly snapshotId: string;
  readonly variantId: string;
  readonly externalProductId: string;
  readonly barcode: string;
  readonly productCode: string;
  readonly verified: boolean;
  readonly error?: string;
}

/**
 * Rolls back previously applied variant repairs via PATCH /catalog/variants/{id},
 * checking first that the live variant has NOT drifted since the repair was applied,
 * and verifying restoration via post-PATCH read-back from T-Soft.
 */
export async function tsoftV3RollbackVariantRepairs(params: {
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly accessToken: string;
  readonly externalProductId: string;
  readonly snapshots: readonly TsoftV3RollbackSnapshotInput[];
}): Promise<{
  readonly rolledBackCount: number;
  readonly failedCount: number;
  readonly results: readonly TsoftV3RollbackItemResult[];
}> {
  if (params.snapshots.length === 0) {
    return { rolledBackCount: 0, failedCount: 0, results: [] };
  }

  let liveVariants: readonly TsoftVariantRecord[];
  try {
    liveVariants = await tsoftFetchVariantsByProductId(
      params.storeDomain,
      params.apiVersion,
      params.accessToken,
      params.externalProductId,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Geri alma öncesi varyant okunamadı";
    return {
      rolledBackCount: 0,
      failedCount: params.snapshots.length,
      results: params.snapshots.map((s) => ({
        snapshotId: s.snapshotId,
        variantId: s.variantId,
        externalProductId: s.externalProductId,
        barcode: s.barcode,
        productCode: s.productCode,
        verified: false,
        error: `Geri alma öncesi T-Soft okuması başarısız: ${msg}`,
      })),
    };
  }

  const liveById = new Map<string, TsoftVariantRecord>(liveVariants.map((v) => [v.id, v]));
  const patchedSnapshots: TsoftV3RollbackSnapshotInput[] = [];
  const results: TsoftV3RollbackItemResult[] = [];
  let rolledBackCount = 0;
  let failedCount = 0;

  for (const snap of params.snapshots) {
    const lv = liveById.get(snap.variantId);
    if (!lv) {
      failedCount += 1;
      results.push({
        snapshotId: snap.snapshotId,
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: snap.productCode,
        verified: false,
        error: "Varyant T-Soft üzerinde bulunamadığı için geri alınamadı.",
      });
      continue;
    }

    // Drift check: ensure current live values match what our repair wrote
    const driftedFields: string[] = [];
    const liveT1 = typeof lv.typeId1 === "number" && lv.typeId1 > 0 ? lv.typeId1 : null;
    const liveT2 = typeof lv.typeId2 === "number" && lv.typeId2 > 0 ? lv.typeId2 : null;
    if (snap.oldTypeId1 !== snap.newTypeId1 && liveT1 !== snap.newTypeId1) {
      driftedFields.push(`Renk değişmiş (beklenen #${snap.newTypeId1 ?? 0}, mevcut #${liveT1 ?? 0})`);
    }
    if (snap.oldTypeId2 !== snap.newTypeId2 && liveT2 !== snap.newTypeId2) {
      driftedFields.push(`Beden değişmiş (beklenen #${snap.newTypeId2 ?? 0}, mevcut #${liveT2 ?? 0})`);
    }
    if (snap.oldSku.toUpperCase() !== snap.newSku.toUpperCase() && lv.sku.trim().toUpperCase() !== snap.newSku.toUpperCase()) {
      driftedFields.push(`sku değişmiş (beklenen ${snap.newSku}, mevcut ${lv.sku || "boş"})`);
    }
    if (
      snap.oldVariantCode.toUpperCase() !== snap.newVariantCode.toUpperCase() &&
      lv.variantCode.trim().toUpperCase() !== snap.newVariantCode.toUpperCase()
    ) {
      driftedFields.push(`variantCode değişmiş (beklenen ${snap.newVariantCode}, mevcut ${lv.variantCode || "boş"})`);
    }
    if (driftedFields.length > 0) {
      failedCount += 1;
      results.push({
        snapshotId: snap.snapshotId,
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: snap.productCode,
        verified: false,
        error: `Geri alma durduruldu (onarım sonrası canlı veri değişmiş): ${driftedFields.join(" · ")}`,
      });
      continue;
    }

    const patchAttrs: Record<string, unknown> = {};
    if (snap.oldTypeId1 !== snap.newTypeId1) {
      patchAttrs.typeId1 = snap.oldTypeId1 ?? 0;
    }
    if (snap.oldTypeId2 !== snap.newTypeId2) {
      patchAttrs.typeId2 = snap.oldTypeId2 ?? 0;
    }
    if (snap.oldSku.toUpperCase() !== snap.newSku.toUpperCase()) {
      patchAttrs.sku = snap.oldSku;
    }
    if (snap.oldVariantCode.toUpperCase() !== snap.newVariantCode.toUpperCase()) {
      patchAttrs.variantCode = snap.oldVariantCode;
    }
    if (Object.keys(patchAttrs).length === 0) {
      rolledBackCount += 1;
      results.push({
        snapshotId: snap.snapshotId,
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: snap.productCode,
        verified: true,
      });
      continue;
    }

    try {
      await tsoftPatchVariant(params.storeDomain, params.apiVersion, params.accessToken, snap.variantId, patchAttrs);
      patchedSnapshots.push(snap);
    } catch (patchErr) {
      failedCount += 1;
      results.push({
        snapshotId: snap.snapshotId,
        variantId: snap.variantId,
        externalProductId: snap.externalProductId,
        barcode: snap.barcode,
        productCode: snap.productCode,
        verified: false,
        error: patchErr instanceof Error ? patchErr.message : "Geri alma PATCH hatası",
      });
    }
  }

  if (patchedSnapshots.length > 0) {
    let freshVariants: readonly TsoftVariantRecord[];
    try {
      freshVariants = await tsoftFetchVariantsByProductId(
        params.storeDomain,
        params.apiVersion,
        params.accessToken,
        params.externalProductId,
      );
    } catch (readErr) {
      const readMsg = readErr instanceof Error ? readErr.message : "Doğrulama okuma hatası";
      for (const snap of patchedSnapshots) {
        failedCount += 1;
        results.push({
          snapshotId: snap.snapshotId,
          variantId: snap.variantId,
          externalProductId: snap.externalProductId,
          barcode: snap.barcode,
          productCode: snap.productCode,
          verified: false,
          error: `Geri alma sonrası T-Soft doğrulama okuması başarısız: ${readMsg}`,
        });
      }
      return { rolledBackCount, failedCount, results };
    }

    const freshById = new Map<string, TsoftVariantRecord>(freshVariants.map((v) => [v.id, v]));
    for (const snap of patchedSnapshots) {
      const fv = freshById.get(snap.variantId);
      if (!fv) {
        failedCount += 1;
        results.push({
          snapshotId: snap.snapshotId,
          variantId: snap.variantId,
          externalProductId: snap.externalProductId,
          barcode: snap.barcode,
          productCode: snap.productCode,
          verified: false,
          error: "Geri alma sonrası varyant T-Soft yanıtında bulunamadı.",
        });
        continue;
      }
      const mismatches: string[] = [];
      const liveT1 = typeof fv.typeId1 === "number" && fv.typeId1 > 0 ? fv.typeId1 : null;
      const liveT2 = typeof fv.typeId2 === "number" && fv.typeId2 > 0 ? fv.typeId2 : null;
      if (snap.oldTypeId1 !== snap.newTypeId1 && liveT1 !== snap.oldTypeId1) {
        mismatches.push(`Renk eski haline dönmedi (beklenen #${snap.oldTypeId1 ?? 0}, okunan #${liveT1 ?? 0})`);
      }
      if (snap.oldTypeId2 !== snap.newTypeId2 && liveT2 !== snap.oldTypeId2) {
        mismatches.push(`Beden eski haline dönmedi (beklenen #${snap.oldTypeId2 ?? 0}, okunan #${liveT2 ?? 0})`);
      }
      if (snap.oldSku.toUpperCase() !== snap.newSku.toUpperCase() && fv.sku.trim().toUpperCase() !== snap.oldSku.toUpperCase()) {
        mismatches.push(`sku eski haline dönmedi (beklenen ${snap.oldSku}, okunan ${fv.sku || "boş"})`);
      }
      if (
        snap.oldVariantCode.toUpperCase() !== snap.newVariantCode.toUpperCase() &&
        fv.variantCode.trim().toUpperCase() !== snap.oldVariantCode.toUpperCase()
      ) {
        mismatches.push(`variantCode eski haline dönmedi (beklenen ${snap.oldVariantCode}, okunan ${fv.variantCode || "boş"})`);
      }
      if (mismatches.length === 0) {
        rolledBackCount += 1;
        results.push({
          snapshotId: snap.snapshotId,
          variantId: snap.variantId,
          externalProductId: snap.externalProductId,
          barcode: snap.barcode,
          productCode: snap.productCode,
          verified: true,
        });
      } else {
        failedCount += 1;
        results.push({
          snapshotId: snap.snapshotId,
          variantId: snap.variantId,
          externalProductId: snap.externalProductId,
          barcode: snap.barcode,
          productCode: snap.productCode,
          verified: false,
          error: mismatches.join(" · "),
        });
      }
    }
  }

  return { rolledBackCount, failedCount, results };
}
