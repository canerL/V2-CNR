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
  readonly categoryId: string;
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
  return `https://${domain}${u.startsWith("/") ? "" : "/"}${u}`;
}

function extractImageUrlFromObject(attrs: Record<string, unknown>): string {
  const keys = [
    "url",
    "originalUrl",
    "largeUrl",
    "bigImageUrl",
    "bigUrl",
    "mediumUrl",
    "mediumImageUrl",
    "imageUrl",
    "smallUrl",
    "thumbUrl",
    "imagePath",
    "path",
    "src",
    "file",
  ];
  for (const key of keys) {
    const val = attrs[key];
    if (typeof val === "string" && val.trim().length > 3) {
      return val.trim();
    }
  }
  // Check nested urls object if present (e.g. attrs.urls.large / attrs.urls.original)
  if (attrs.urls && typeof attrs.urls === "object") {
    const nested = attrs.urls as Record<string, unknown>;
    for (const k of ["original", "large", "big", "medium", "small", "default", "url"]) {
      const val = nested[k];
      if (typeof val === "string" && val.trim().length > 3) {
        return val.trim();
      }
    }
  }
  return "";
}

function isUsableDescription(val: unknown): val is string {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  // T-Soft list endpoint may return numeric detail template IDs like "3"
  if (/^\d{1,6}$/.test(trimmed)) return false;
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

  // Check translations first (T-Soft Admin API v3 stores rich descriptions in translations or attributes)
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

export async function tsoftFetchAllCategories(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  maxPages = 20,
): Promise<{ categories: readonly CatalogCategoryNode[]; pagesProcessed: number }> {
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
      const parentVal = attrs.parentId ?? attrs.parentCategoryId ?? attrs.parent ?? "";
      const parentId =
        parentVal === null || parentVal === undefined || String(parentVal) === "0" ? "" : String(parentVal).trim();
      const name = String(attrs.name ?? attrs.title ?? `Kategori ${id}`).trim();
      const sortOrder = Number(attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? 0) || 0;
      const isActive =
        attrs.isActive !== undefined
          ? Boolean(attrs.isActive)
          : attrs.visibility !== undefined
            ? Number(attrs.visibility) !== 0
            : true;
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
    if (!rawUrl) continue;
    const sortOrder = Number(attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? attrs.listNo ?? 0) || 0;
    map.set(id, {
      id,
      url: resolveImageUrl(storeDomain, rawUrl),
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
    categoryId: attrs.categoryId ? String(attrs.categoryId) : "",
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

export async function tsoftFetchProductImages(
  storeDomain: string,
  apiVersion: string,
  accessToken: string,
  productId: string,
): Promise<readonly CatalogImageItem[]> {
  try {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/product-images?filter[productId]=${encodeURIComponent(productId)}&page[size]=50`,
    );
    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    const collected: Array<{ id: string; url: string; sortOrder: number }> = [];
    for (const item of items) {
      const id = String(item.id ?? "").trim();
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const rawUrl = extractImageUrlFromObject(attrs);
      if (!rawUrl) continue;
      const sortOrder = Number(attrs.sortOrder ?? attrs.order ?? attrs.sequence ?? attrs.listNo ?? 0) || 0;
      collected.push({
        id: id || `img_${collected.length}`,
        url: resolveImageUrl(storeDomain, rawUrl),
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
  } catch {
    return [];
  }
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

    // Enrich productCode & visibility in a single batch GET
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
      productCode: String(attrs.productCode ?? attrs.wsProductCode ?? "").trim(),
      stock: Number(attrs.stock ?? 0) || 0,
      visibility: attrs.visibility === undefined ? true : Number(attrs.visibility) !== 0,
    });
  }
  return results;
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
    const groupsJson = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      "/catalog/filter-groups?page[size]=100",
    );
    const groupItems = Array.isArray(groupsJson.data) ? (groupsJson.data as Array<Record<string, unknown>>) : [];
    if (groupItems.length === 0) return [];

    const optionsByGroup = new Map<string, StorefrontFilterOption[]>();
    let optPage = 1;
    let optLastPage = 1;
    while (optPage <= optLastPage && optPage <= 6) {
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
          const groupId = String(attrs.groupId ?? attrs.filterGroupId ?? "").trim();
          const name = String(attrs.name ?? attrs.value ?? attrs.title ?? `Seçenek #${id}`).trim();
          if (!id || !groupId) continue;
          const list = optionsByGroup.get(groupId) ?? [];
          list.push({ id, groupId, name });
          optionsByGroup.set(groupId, list);
        }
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
      const rawType = String(attrs.type ?? attrs.inputType ?? "multi").toLowerCase();
      const inputType: "multi" | "single" | "decimal" = rawType.includes("decimal")
        ? "decimal"
        : rawType.includes("single") || rawType === "radio" || rawType === "select"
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
): Promise<readonly StorefrontAssignedFilter[]> {
  try {
    const json = await tsoftGetJson(
      storeDomain,
      apiVersion,
      accessToken,
      `/catalog/product-filters?filter[productId]=${encodeURIComponent(productId)}&page[size]=100`,
    );
    const items = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    const byGroup = new Map<string, { optionIds: Set<string>; decimalValue?: string }>();
    for (const item of items) {
      const attrs = (item.attributes ?? {}) as Record<string, unknown>;
      const groupId = String(attrs.groupId ?? attrs.filterGroupId ?? "").trim();
      if (!groupId) continue;
      const entry = byGroup.get(groupId) ?? { optionIds: new Set<string>() };
      const optId = attrs.optionId ?? attrs.filterOptionId ?? attrs.valueId;
      if (optId !== undefined && optId !== null && String(optId).trim() !== "" && String(optId) !== "0") {
        entry.optionIds.add(String(optId).trim());
      }
      if (Array.isArray(attrs.optionIds)) {
        for (const o of attrs.optionIds) {
          if (o !== null && o !== undefined) entry.optionIds.add(String(o).trim());
        }
      }
      if (attrs.decimalValue !== undefined && attrs.decimalValue !== null && String(attrs.decimalValue).trim() !== "") {
        entry.decimalValue = String(attrs.decimalValue).trim();
      }
      byGroup.set(groupId, entry);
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
