import type {
  CatalogCategoryNode,
  CatalogImageItem,
  StorefrontAssignedFilter,
  StorefrontCustomerGroup,
  StorefrontFilterGroup,
  StorefrontFilterOption,
  StorefrontRelatedProduct,
} from "@omni-commerce/shared-contracts";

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
