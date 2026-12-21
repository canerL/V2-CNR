import type {
  CatalogCategoryNode,
  CatalogImageItem,
  StorefrontCustomerGroup,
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
    throw new Error("Geçerli bir mağaza alan adı girin (ör. magaza.com).");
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
  if (/^https?:\/\//i.test(u) || u.startsWith("data:")) return u;
  const domain = normalizeStoreDomain(storeDomain);
  if (u.startsWith("//")) return `https:${u}`;
  return `https://${domain}${u.startsWith("/") ? "" : "/"}${u}`;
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
    const rawUrl = String(
      attrs.url ??
        attrs.imageUrl ??
        attrs.bigImageUrl ??
        attrs.originalUrl ??
        attrs.mediumImageUrl ??
        attrs.path ??
        attrs.src ??
        "",
    ).trim();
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
          : String(
              (entry as Record<string, unknown>)?.url ??
                (entry as Record<string, unknown>)?.imageUrl ??
                (entry as Record<string, unknown>)?.path ??
                "",
            );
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
    descriptionHtml: String(attrs.details ?? attrs.description ?? attrs.shortDescription ?? "").trim(),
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
