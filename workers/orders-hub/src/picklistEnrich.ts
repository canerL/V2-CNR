import {
  createTsoftRestTokenContext,
  getTsoftRestToken,
  type TsoftRestTokenContext,
  type TsoftRestTokenEntry,
} from "@omni-commerce/core-security";
import {
  tsoftRestPostWithAuth,
  type AdapterOrderRecord,
  type ResolvedChannelConfig,
} from "./adapters.js";
import { unsealSecret } from "./crypto.js";

interface ProductMetaEntry {
  productCode: string;
  externalProductId: string;
  canonicalName: string;
  kalipCode: string;
  sizeLabel: string;
  fresh: boolean;
}

interface KalipFilterDirectory {
  readonly groupIds: ReadonlySet<string>;
  readonly optionIdToCode: ReadonlyMap<string, string>;
  readonly expiresAt: number;
}

interface TsoftV3Session {
  readonly storeDomain: string;
  readonly apiVersion: string;
  readonly accessToken: string;
}

const KALIP_DIR_CACHE = new Map<string, KalipFilterDirectory>();
const TSOFT_V3_TOKEN_CACHE = new Map<string, { token: string; expiresAt: number }>();
const KALIP_DIR_TTL_MS = 15 * 60 * 1000;
const CACHE_FULL_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_PARTIAL_TTL_MS = 60 * 60 * 1000;
const CACHE_KEY_PREFIX = "v2:";

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function str(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function normalizeStoreDomain(raw: string): string {
  return raw.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
}

function normalizeStoreBaseUrl(rawDomain: string): string {
  const cleaned = normalizeStoreDomain(rawDomain);
  return cleaned ? `https://${cleaned}` : "";
}

function isKalipGroupLabel(label: string): boolean {
  const low = label.trim().toLocaleLowerCase("tr-TR");
  return low.includes("kalıp") || low.includes("kalip");
}

export function extractKalipShortCode(rawLabel: string): string {
  const s = rawLabel.trim();
  if (!s) return "";
  // e.g. "G - Standart Kalıp", "K - Extra Geniş Kalıp", "H - Geniş Kalıp"
  const leading = s.match(/^([A-Z0-9ĞÜŞİÖÇ]{1,4})\s*[-–—:/]/i);
  if (leading?.[1]) return leading[1].toLocaleUpperCase("tr-TR");
  if (/^[A-Z0-9ĞÜŞİÖÇ]{1,4}$/i.test(s)) return s.toLocaleUpperCase("tr-TR");
  const codeWord = s.match(/^([A-Z0-9ĞÜŞİÖÇ]{1,3})\s+kal[ıi]p/i);
  if (codeWord?.[1]) return codeWord[1].toLocaleUpperCase("tr-TR");
  const paren = s.match(/\(([A-Z0-9ĞÜŞİÖÇ]{1,4})\)/i);
  if (paren?.[1]) return paren[1].toLocaleUpperCase("tr-TR");
  return s.length <= 16 ? s : "";
}

function isSizeToken(token: string): boolean {
  const t = token.trim();
  if (!t) return false;
  // Numeric shoe/clothing sizes: 35..50, 37.5, 37,5, 36-37, 20..52
  if (/^\d{2}(?:[.,]5)?(?:-\d{2})?$/.test(t)) return true;
  // Standard apparel/universal sizes
  if (/^(XXS|XS|S|M|L|XL|XXL|2XL|3XL|4XL|STD|STANDART|TEK\s*EBAT)$/i.test(t)) return true;
  return false;
}

export function extractSizeOnly(
  rawVariant: string,
  erpSize: string,
  originalProductName: string,
): string {
  const cleanErp = erpSize.trim();
  if (cleanErp) {
    // If ERP size itself contains "RENK / 39", extract the size part
    const erpParts = cleanErp.split(/[\/|,]+/).map((p) => p.trim()).filter(Boolean);
    const erpSizeMatch = erpParts.find((p) => isSizeToken(p));
    if (erpSizeMatch) return erpSizeMatch;
    if (erpParts.length === 1) return cleanErp;
  }

  const cleanVar = rawVariant.trim();
  if (cleanVar) {
    // Strip labels like "Beden: 39", "Numara: 41"
    const labeled = cleanVar.match(/(?:beden|numara|size|ebat)\s*[:=]\s*([^\s\/|,]+)/i);
    if (labeled?.[1]) return labeled[1].trim();

    const parts = cleanVar.split(/[\/|,]+/).map((p) => p.trim()).filter(Boolean);
    const matched = parts.find((p) => isSizeToken(p));
    if (matched) return matched;

    // Look for a 2-digit shoe size token inside the variant string (e.g. "Siyah 39")
    const embedded = cleanVar.match(/\b(1[89]|2\d|3\d|4\d|50)(?:[.,]5)?\b/);
    if (embedded?.[0]) return embedded[0];

    // If it was a single short non-color token (e.g. "M", "STD"), keep it
    if (parts.length === 1 && cleanVar.length <= 6) return cleanVar;
  }

  // Last resort: trailing size in marketplace product title (e.g. "... FOR-30007-0, 39")
  const titleTrim = originalProductName.trim();
  if (titleTrim) {
    const trailingComma = titleTrim.match(/,\s*(\d{2}(?:[.,]5)?)\s*$/);
    if (trailingComma?.[1]) return trailingComma[1];
    const trailingSpace = titleTrim.match(/\s(3[5-9]|4[0-7])(?:[.,]5)?\s*$/);
    if (trailingSpace?.[1]) return trailingSpace[1];
  }

  return "";
}

function formatPicklistProductName(baseName: string, kalipCode: string): string {
  const cleanBase = baseName.trim().replace(/\s+/g, " ");
  const cleanKalip = kalipCode.trim();
  if (!cleanBase || !cleanKalip) return cleanBase;
  const escaped = cleanKalip.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyHasSuffix = new RegExp(`(?:^|\\s)[-–—]\\s*${escaped}$`, "i").test(cleanBase);
  if (alreadyHasSuffix) return cleanBase;
  return `${cleanBase} - ${cleanKalip}`;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index];
      index += 1;
      if (current !== undefined) {
        await worker(current);
      }
    }
  });
  await Promise.all(runners);
}

async function tsoftPostWithRefresh(
  tokenCtx: TsoftRestTokenContext,
  baseUrl: string,
  username: string,
  password: string,
  tokenState: { entry: TsoftRestTokenEntry },
  path: string,
  params: Record<string, string>,
): Promise<{ ok: boolean; data: unknown[]; message: string; status: number }> {
  return tsoftRestPostWithAuth(tokenCtx, baseUrl, username, password, path, params, tokenState);
}

async function tsoftV3GetJson(session: TsoftV3Session, pathAndQuery: string): Promise<Record<string, unknown>> {
  const url = `https://${session.storeDomain}/api/v3/admin/${session.apiVersion}${pathAndQuery}`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      Accept: "application/vnd.api+json",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`T-Soft v3 HTTP ${res.status}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

async function loadTsoftV3Session(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
): Promise<TsoftV3Session | null> {
  if (!encryptionKey) return null;
  try {
    const row = await db
      .prepare(
        `SELECT store_domain, api_version, encrypted_credentials_json, cached_token_encrypted, token_expires_at
         FROM storefront_connections
         WHERE tenant_id = ? AND is_enabled = 1
         ORDER BY created_at ASC
         LIMIT 1`,
      )
      .bind(tenantId)
      .first<{
        store_domain: string;
        api_version: string;
        encrypted_credentials_json: string;
        cached_token_encrypted: string | null;
        token_expires_at: string | null;
      }>();

    if (!row || !row.store_domain) return null;
    const storeDomain = normalizeStoreDomain(row.store_domain);
    const apiVersion = (row.api_version || "2026-01").trim();
    if (!storeDomain) return null;

    const memCached = TSOFT_V3_TOKEN_CACHE.get(storeDomain);
    if (memCached && memCached.expiresAt > Date.now() + 60_000) {
      return { storeDomain, apiVersion, accessToken: memCached.token };
    }

    // 1) Try D1 cached token first (zero network calls)
    if (row.cached_token_encrypted && row.token_expires_at) {
      const expMs = Date.parse(row.token_expires_at);
      if (Number.isFinite(expMs) && expMs > Date.now() + 60_000) {
        try {
          const token = await unsealSecret(row.cached_token_encrypted, encryptionKey);
          if (token.trim()) {
            TSOFT_V3_TOKEN_CACHE.set(storeDomain, { token: token.trim(), expiresAt: expMs });
            return { storeDomain, apiVersion, accessToken: token.trim() };
          }
        } catch {
          // fall through to fresh login
        }
      }
    }

    // 2) Authenticate via T-Soft v3 client-tokens endpoint
    const creds = JSON.parse(await unsealSecret(row.encrypted_credentials_json, encryptionKey)) as {
      clientId?: string;
      clientSecret?: string;
    };
    const clientId = (creds.clientId || "").trim();
    const clientSecret = (creds.clientSecret || "").trim();
    if (!clientId || !clientSecret) return null;

    const res = await fetch(`https://${storeDomain}/api/v3/admin/${apiVersion}/auth/client-tokens`, {
      method: "POST",
      headers: {
        Accept: "application/vnd.api+json",
        "Content-Type": "application/vnd.api+json",
      },
      body: JSON.stringify({
        data: {
          type: "client-tokens",
          attributes: { clientId, clientSecret },
        },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const parsed = (await res.json()) as {
      data?: { attributes?: { accessToken?: string; expiresIn?: number } };
    };
    const accessToken = (parsed.data?.attributes?.accessToken || "").trim();
    if (!accessToken) return null;
    const expiresIn = Number(parsed.data?.attributes?.expiresIn ?? 3600);
    TSOFT_V3_TOKEN_CACHE.set(storeDomain, {
      token: accessToken,
      expiresAt: Date.now() + Math.max(300, expiresIn - 300) * 1000,
    });
    return { storeDomain, apiVersion, accessToken };
  } catch {
    return null;
  }
}

async function loadTsoftV3KalipDirectory(session: TsoftV3Session): Promise<KalipFilterDirectory> {
  const cacheKey = `v3:${session.storeDomain}`;
  const cached = KALIP_DIR_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  const groupIds = new Set<string>();
  const optionIdToCode = new Map<string, string>();

  try {
    let grpPage = 1;
    let grpLastPage = 1;
    while (grpPage <= grpLastPage && grpPage <= 5) {
      const json = await tsoftV3GetJson(session, `/catalog/filter-groups?page[size]=100&page[number]=${grpPage}`);
      const items = asArray(json.data);
      for (const raw of items) {
        const rec = asRecord(raw);
        const id = str(rec.id);
        const attrs = asRecord(rec.attributes);
        const name = str(attrs.name ?? attrs.title ?? attrs.adminName);
        if (id && isKalipGroupLabel(name)) {
          groupIds.add(id);
        }
      }
      const meta = asRecord(json.meta);
      const pageMeta = asRecord(meta.page);
      grpLastPage = Math.max(1, Number(pageMeta.lastPage ?? 1));
      if (items.length === 0) break;
      grpPage += 1;
    }

    if (groupIds.size > 0) {
      let optPage = 1;
      let optLastPage = 1;
      while (optPage <= optLastPage && optPage <= 10) {
        const optJson = await tsoftV3GetJson(session, `/catalog/filter-options?page[size]=200&page[number]=${optPage}`);
        const optItems = asArray(optJson.data);
        for (const raw of optItems) {
          const rec = asRecord(raw);
          const oid = str(rec.id);
          const attrs = asRecord(rec.attributes);
          const rels = asRecord(rec.relationships);
          const fgRel = asRecord(asRecord(rels.filterGroup).data);
          const gRel = asRecord(asRecord(rels.group).data);
          const gid = str(attrs.groupId ?? attrs.filterGroupId ?? fgRel.id ?? gRel.id);
          if (!oid || !gid || !groupIds.has(gid)) continue;
          const label = str(attrs.name ?? attrs.value ?? attrs.title);
          const code = extractKalipShortCode(label);
          if (code) {
            optionIdToCode.set(oid, code);
          }
        }
        const meta = asRecord(optJson.meta);
        const pageMeta = asRecord(meta.page);
        optLastPage = Math.max(1, Number(pageMeta.lastPage ?? 1));
        if (optItems.length === 0) break;
        optPage += 1;
      }
    }
  } catch {
    // Non-fatal
  }

  const dir: KalipFilterDirectory = {
    groupIds,
    optionIdToCode,
    expiresAt: Date.now() + KALIP_DIR_TTL_MS,
  };
  KALIP_DIR_CACHE.set(cacheKey, dir);
  return dir;
}

async function fetchTsoftV3KalipForProduct(
  session: TsoftV3Session,
  productId: string,
  dir: KalipFilterDirectory,
): Promise<string> {
  if (!productId || dir.groupIds.size === 0) return "";
  try {
    const json = await tsoftV3GetJson(
      session,
      `/catalog/product-filters?filter[productId]=${encodeURIComponent(productId)}&page[size]=100`,
    );
    const items = asArray(json.data);
    for (const raw of items) {
      const rec = asRecord(raw);
      const attrs = asRecord(rec.attributes);
      const rels = asRecord(rec.relationships);
      const fgRel = asRecord(asRecord(rels.filterGroup).data);
      const gRel = asRecord(asRecord(rels.group).data);
      const gid = str(
        attrs.groupId ?? attrs.filterGroupId ?? attrs.group_id ?? attrs.filter_group_id ?? fgRel.id ?? gRel.id,
      );

      const candidateOptionIds: string[] = [];
      for (const key of [
        "optionId",
        "filterOptionId",
        "option_id",
        "filter_option_id",
        "valueId",
        "filterValueId",
        "single",
      ]) {
        const v = str(attrs[key]);
        if (v && v !== "0") candidateOptionIds.push(v);
      }
      for (const key of ["optionIds", "filterOptionIds", "multi", "values", "options"]) {
        for (const el of asArray(attrs[key])) {
          if (typeof el === "string" || typeof el === "number") {
            const v = String(el).trim();
            if (v && v !== "0") candidateOptionIds.push(v);
          } else {
            const o = asRecord(el);
            const v = str(o.id ?? o.optionId ?? o.filterOptionId);
            if (v && v !== "0") candidateOptionIds.push(v);
          }
        }
      }
      for (const relKey of ["filterOption", "option", "filterOptions", "options", "filterValue"]) {
        const relData = asRecord(rels[relKey]).data;
        if (Array.isArray(relData)) {
          for (const el of relData) {
            const v = str(asRecord(el).id);
            if (v && v !== "0") candidateOptionIds.push(v);
          }
        } else if (relData && typeof relData === "object") {
          const v = str(asRecord(relData).id);
          if (v && v !== "0") candidateOptionIds.push(v);
        }
      }

      if (gid && !dir.groupIds.has(gid)) continue;
      for (const oid of candidateOptionIds) {
        const code = dir.optionIdToCode.get(oid);
        if (code) return code;
      }
    }
  } catch {
    // Non-fatal
  }
  return "";
}

function parseKalipFromCatalogFiltersJson(filtersJson: string, dir: KalipFilterDirectory): string {
  if (!filtersJson || dir.groupIds.size === 0) return "";
  try {
    const parsed = JSON.parse(filtersJson) as unknown;
    if (!Array.isArray(parsed)) return "";
    for (const entry of parsed) {
      const rec = asRecord(entry);
      const gid = str(rec.groupId);
      if (!gid || !dir.groupIds.has(gid)) continue;
      for (const oidRaw of asArray(rec.optionIds)) {
        const oid = str(oidRaw);
        const code = dir.optionIdToCode.get(oid);
        if (code) return code;
      }
    }
  } catch {
    // ignore
  }
  return "";
}

export async function enrichPicklistOrders(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
  channels: readonly ResolvedChannelConfig[],
  orders: readonly AdapterOrderRecord[],
): Promise<AdapterOrderRecord[]> {
  if (orders.length === 0) return [];

  const barcodeSet = new Set<string>();
  const tsoftSkuSet = new Set<string>();
  const tsoftKnownNameByCode = new Map<string, string>();
  const tsoftCodeByBarcode = new Map<string, string>();

  for (const order of orders) {
    for (const item of order.items) {
      const bc = item.barcode.trim();
      const sku = item.sku.trim();
      if (bc) barcodeSet.add(bc);
      if (order.channelProvider === "tsoft_rest" && sku) {
        tsoftSkuSet.add(sku);
        if (item.productName.trim()) {
          tsoftKnownNameByCode.set(sku, item.productName.trim());
        }
        if (bc) {
          tsoftCodeByBarcode.set(bc, sku);
        }
      }
    }
  }

  if (barcodeSet.size === 0 && tsoftSkuSet.size === 0) {
    return [...orders];
  }

  // 1) Load v2 cached product metadata from D1 (strictly tenant-scoped)
  const metaByKey = new Map<string, ProductMetaEntry>();
  const allCacheKeys: string[] = [
    ...Array.from(barcodeSet).map((bc) => `${CACHE_KEY_PREFIX}${bc}`),
    ...Array.from(tsoftSkuSet).map((s) => `${CACHE_KEY_PREFIX}code:${s}`),
  ];

  const nowMs = Date.now();
  try {
    for (const chunk of chunkArray(allCacheKeys, 80)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = await db
        .prepare(
          `SELECT lookup_key, product_code, external_product_id, canonical_name, kalip_code, size_label, updated_at
           FROM orders_product_meta_cache
           WHERE tenant_id = ? AND lookup_key IN (${placeholders})`,
        )
        .bind(tenantId, ...chunk)
        .all<{
          lookup_key: string;
          product_code: string;
          external_product_id: string;
          canonical_name: string;
          kalip_code: string;
          size_label: string;
          updated_at: string;
        }>();

      for (const r of rows.results) {
        const updatedMs = Date.parse(r.updated_at);
        const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : Number.MAX_SAFE_INTEGER;
        const hasFull = Boolean(r.canonical_name && r.kalip_code);
        const isFresh = hasFull ? ageMs < CACHE_FULL_TTL_MS : Boolean(r.canonical_name) && ageMs < CACHE_PARTIAL_TTL_MS;
        const logicalKey = r.lookup_key.startsWith(CACHE_KEY_PREFIX)
          ? r.lookup_key.slice(CACHE_KEY_PREFIX.length)
          : r.lookup_key;
        metaByKey.set(logicalKey, {
          productCode: r.product_code || "",
          externalProductId: r.external_product_id || "",
          canonicalName: r.canonical_name || "",
          kalipCode: r.kalip_code || "",
          sizeLabel: r.size_label || "",
          fresh: isFresh,
        });
      }
    }
  } catch {
    // Cache read failure is non-fatal
  }

  // Seed known T-Soft order names/codes
  for (const [bc, code] of tsoftCodeByBarcode.entries()) {
    const existing = metaByKey.get(bc);
    const knownName = tsoftKnownNameByCode.get(code) || "";
    if (!existing) {
      metaByKey.set(bc, {
        productCode: code,
        externalProductId: "",
        canonicalName: knownName,
        kalipCode: "",
        sizeLabel: "",
        fresh: false,
      });
    } else {
      if (!existing.productCode) existing.productCode = code;
      if (!existing.canonicalName && knownName) existing.canonicalName = knownName;
    }
  }
  for (const [code, knownName] of tsoftKnownNameByCode.entries()) {
    const k = `code:${code}`;
    const existing = metaByKey.get(k);
    if (!existing) {
      metaByKey.set(k, {
        productCode: code,
        externalProductId: "",
        canonicalName: knownName,
        kalipCode: "",
        sizeLabel: "",
        fresh: false,
      });
    } else if (!existing.canonicalName && knownName) {
      existing.canonicalName = knownName;
    }
  }

  // 2) Check local D1 erp_sku_state (barcode -> exact product_code + color_code + size!)
  const erpByBarcode = new Map<string, { productCode: string; colorCode: string; sizeLabel: string }>();
  const erpProductCodes = new Set<string>();
  const barcodesToLookupErp = Array.from(barcodeSet).filter((bc) => {
    const cur = metaByKey.get(bc);
    return !cur?.fresh || !cur.sizeLabel;
  });

  if (barcodesToLookupErp.length > 0) {
    try {
      for (const chunk of chunkArray(barcodesToLookupErp, 80)) {
        const placeholders = chunk.map(() => "?").join(",");
        const skuRows = await db
          .prepare(
            `SELECT barcode, product_code, color_code, size_code, size_name
             FROM erp_sku_state
             WHERE tenant_id = ? AND barcode IN (${placeholders})`,
          )
          .bind(tenantId, ...chunk)
          .all<{
            barcode: string;
            product_code: string;
            color_code: string;
            size_code: string;
            size_name: string;
          }>();

        for (const sr of skuRows.results) {
          const bc = sr.barcode.trim();
          const pc = sr.product_code.trim();
          const cc = sr.color_code.trim();
          const sz = (sr.size_name || sr.size_code || "").trim();
          if (!bc) continue;
          erpByBarcode.set(bc, { productCode: pc, colorCode: cc, sizeLabel: sz });
          if (pc) erpProductCodes.add(pc);
          if (sz) {
            const cur = metaByKey.get(bc) ?? {
              productCode: "",
              externalProductId: "",
              canonicalName: "",
              kalipCode: "",
              sizeLabel: "",
              fresh: false,
            };
            if (!cur.sizeLabel) cur.sizeLabel = sz;
            metaByKey.set(bc, cur);
          }
        }
      }
    } catch {
      // erp_sku_state may not exist on standalone tenant
    }
  }

  // 3) Match catalog_models STRICTLY by (product_code + color_code) OR external_product_code
  //    (NEVER by bare product_code alone, which would mix colors of the same model!)
  const catalogFiltersByExtId = new Map<string, string>();
  const externalCodesToQuery = new Set<string>(tsoftSkuSet);
  for (const entry of metaByKey.values()) {
    if (entry.productCode) externalCodesToQuery.add(entry.productCode);
  }

  if (erpProductCodes.size > 0 || externalCodesToQuery.size > 0) {
    try {
      const byComposite = new Map<
        string,
        { title: string; extCode: string; extId: string; filtersJson: string }
      >();
      const byExtCode = new Map<
        string,
        { title: string; extCode: string; extId: string; filtersJson: string }
      >();

      const allQueryCodes = Array.from(new Set([...erpProductCodes, ...externalCodesToQuery]));
      for (const chunk of chunkArray(allQueryCodes, 40)) {
        const placeholders = chunk.map(() => "?").join(",");
        const catRows = await db
          .prepare(
            `SELECT product_code, color_code, custom_title, external_product_code, external_product_id, filters_json
             FROM catalog_models
             WHERE tenant_id = ?
               AND (product_code IN (${placeholders}) OR external_product_code IN (${placeholders}))`,
          )
          .bind(tenantId, ...chunk, ...chunk)
          .all<{
            product_code: string;
            color_code: string;
            custom_title: string;
            external_product_code: string;
            external_product_id: string;
            filters_json: string;
          }>();

        for (const cr of catRows.results) {
          const info = {
            title: (cr.custom_title || "").trim(),
            extCode: (cr.external_product_code || "").trim(),
            extId: (cr.external_product_id || "").trim(),
            filtersJson: cr.filters_json || "",
          };
          const pcKey = cr.product_code.trim().toUpperCase();
          const ccKey = cr.color_code.trim().toUpperCase();
          if (pcKey && ccKey) {
            byComposite.set(`${pcKey}::${ccKey}`, info);
          }
          if (info.extCode) {
            byExtCode.set(info.extCode.toUpperCase(), info);
          }
          if (info.extId && info.filtersJson && info.filtersJson !== "[]") {
            catalogFiltersByExtId.set(info.extId, info.filtersJson);
          }
        }
      }

      // Apply exact composite (product_code + color_code) matches to barcodes
      for (const [bc, erp] of erpByBarcode.entries()) {
        if (!erp.productCode || !erp.colorCode) continue;
        const info = byComposite.get(`${erp.productCode.toUpperCase()}::${erp.colorCode.toUpperCase()}`);
        if (!info) continue;
        const cur = metaByKey.get(bc) ?? {
          productCode: "",
          externalProductId: "",
          canonicalName: "",
          kalipCode: "",
          sizeLabel: erp.sizeLabel,
          fresh: false,
        };
        if (!cur.canonicalName && info.title) cur.canonicalName = info.title;
        if (!cur.productCode && info.extCode) cur.productCode = info.extCode;
        if (!cur.externalProductId && info.extId) cur.externalProductId = info.extId;
        if (!cur.sizeLabel && erp.sizeLabel) cur.sizeLabel = erp.sizeLabel;
        metaByKey.set(bc, cur);
      }

      // Apply exact external_product_code matches (T-Soft orders where sku === external_product_code)
      for (const [key, entry] of metaByKey.entries()) {
        if (!entry.productCode) continue;
        const info = byExtCode.get(entry.productCode.toUpperCase());
        if (!info) continue;
        if (!entry.canonicalName && info.title) entry.canonicalName = info.title;
        if (!entry.externalProductId && info.extId) entry.externalProductId = info.extId;
        metaByKey.set(key, entry);
      }
    } catch {
      // catalog_models may not exist on standalone tenant
    }
  }

  const dirtyKeys = new Set<string>();

  // 4) Live T-Soft REST v1 lookup for missing canonical ProductName / ProductId / Size
  const tsoftChannel = channels.find(
    (ch) =>
      ch.provider === "tsoft_rest" &&
      ch.isEnabled &&
      Boolean(ch.credentials.storeDomain) &&
      Boolean(ch.credentials.username) &&
      Boolean(ch.credentials.password),
  );

  if (tsoftChannel) {
    const baseUrl = normalizeStoreBaseUrl(tsoftChannel.credentials.storeDomain || "");
    const username = (tsoftChannel.credentials.username || "").trim();
    const password = (tsoftChannel.credentials.password || "").trim();

    if (baseUrl && username && password) {
      try {
        const tokenCtx = createTsoftRestTokenContext({ db, tenantId, encryptionKey });
        const tokenState = {
          entry: await getTsoftRestToken(tokenCtx, { storeDomain: baseUrl, username, password }),
        };

        const barcodesNeedingProduct = Array.from(barcodeSet).filter((bc) => {
          const cur = metaByKey.get(bc);
          return !cur || (!cur.fresh && (!cur.canonicalName || !cur.externalProductId));
        });

        const applyProductRow = (raw: unknown): void => {
          const rec = asRecord(raw);
          const pCode = str(rec.ProductCode ?? rec.MainProductCode ?? rec.WsProductCode);
          const pId = str(rec.ProductId ?? rec.Id);
          const pName = str(rec.ProductName ?? rec.Title ?? rec.Name);

          const rowBarcodes = new Map<string, string>();
          const mainBc = str(rec.Barcode);
          if (mainBc) rowBarcodes.set(mainBc, "");
          for (const sub of asArray(rec.SubProducts ?? rec.Variants)) {
            const sRec = asRecord(sub);
            const subBc = str(sRec.Barcode);
            if (!subBc) continue;
            const subSize = extractSizeOnly(
              [str(sRec.Property1), str(sRec.Property2)].filter(Boolean).join(" / "),
              "",
              "",
            );
            rowBarcodes.set(subBc, subSize);
          }

          for (const [bc, subSize] of rowBarcodes.entries()) {
            if (!barcodeSet.has(bc)) continue;
            const cur = metaByKey.get(bc) ?? {
              productCode: "",
              externalProductId: "",
              canonicalName: "",
              kalipCode: "",
              sizeLabel: "",
              fresh: false,
            };
            if (pCode) cur.productCode = pCode;
            if (pId) cur.externalProductId = pId;
            if (pName) cur.canonicalName = pName;
            if (!cur.sizeLabel && subSize) cur.sizeLabel = subSize;
            metaByKey.set(bc, cur);
            dirtyKeys.add(bc);
          }
          if (pCode) {
            const ck = `code:${pCode}`;
            const cur = metaByKey.get(ck) ?? {
              productCode: pCode,
              externalProductId: "",
              canonicalName: "",
              kalipCode: "",
              sizeLabel: "",
              fresh: false,
            };
            if (pId) cur.externalProductId = pId;
            if (pName) cur.canonicalName = pName;
            metaByKey.set(ck, cur);
            dirtyKeys.add(ck);
          }
        };

        for (const chunk of chunkArray(barcodesNeedingProduct, 40)) {
          const res = await tsoftPostWithRefresh(
            tokenCtx,
            baseUrl,
            username,
            password,
            tokenState,
            "product/getProductByBarcode",
            { Barcodes: chunk.join("|") },
          ).catch(() => null);
          if (res?.ok && res.data.length > 0) {
            for (const row of res.data) applyProductRow(row);
          }
        }

        // SubProduct fallback for variant barcodes not matched directly on main product
        const stillMissingBarcodes = barcodesNeedingProduct.filter((bc) => {
          const cur = metaByKey.get(bc);
          return !cur?.canonicalName || !cur?.externalProductId || !cur?.sizeLabel;
        });

        const codesToFetchByCode = new Set<string>();
        if (stillMissingBarcodes.length > 0) {
          for (const chunk of chunkArray(stillMissingBarcodes, 40)) {
            const res = await tsoftPostWithRefresh(
              tokenCtx,
              baseUrl,
              username,
              password,
              tokenState,
              "subProduct/getSubProducts",
              { Barcodes: chunk.join("|"), limit: "200" },
            ).catch(() => null);
            if (res?.ok && res.data.length > 0) {
              for (const raw of res.data) {
                const rec = asRecord(raw);
                const bc = str(rec.Barcode);
                const mainCode = str(rec.MainProductCode ?? rec.ProductCode);
                const mainId = str(rec.MainProductId ?? rec.ProductId);
                const subSize = extractSizeOnly(
                  [str(rec.Property1), str(rec.Property2)].filter(Boolean).join(" / "),
                  "",
                  "",
                );
                if (bc && barcodeSet.has(bc)) {
                  const cur = metaByKey.get(bc) ?? {
                    productCode: "",
                    externalProductId: "",
                    canonicalName: "",
                    kalipCode: "",
                    sizeLabel: "",
                    fresh: false,
                  };
                  if (mainCode && !cur.productCode) cur.productCode = mainCode;
                  if (mainId && !cur.externalProductId) cur.externalProductId = mainId;
                  if (subSize && !cur.sizeLabel) cur.sizeLabel = subSize;
                  metaByKey.set(bc, cur);
                  if (mainCode && (!cur.canonicalName || !cur.externalProductId)) {
                    codesToFetchByCode.add(mainCode);
                  }
                }
              }
            }
          }
        }

        // Also fetch ProductId / ProductName for any T-Soft ProductCode missing externalProductId
        for (const entry of metaByKey.values()) {
          if (entry.productCode && !entry.fresh && (!entry.canonicalName || !entry.externalProductId)) {
            codesToFetchByCode.add(entry.productCode);
          }
        }

        for (const chunk of chunkArray(Array.from(codesToFetchByCode), 40)) {
          const res = await tsoftPostWithRefresh(
            tokenCtx,
            baseUrl,
            username,
            password,
            tokenState,
            "product/getProductByCode",
            { ProductCodes: chunk.join("|") },
          ).catch(() => null);
          if (res?.ok && res.data.length > 0) {
            for (const row of res.data) {
              applyProductRow(row);
              const rec = asRecord(row);
              const pCode = str(rec.ProductCode);
              const pId = str(rec.ProductId ?? rec.Id);
              const pName = str(rec.ProductName ?? rec.Title ?? rec.Name);
              if (pCode) {
                for (const [k, entry] of metaByKey.entries()) {
                  if (entry.productCode === pCode) {
                    if (pId && !entry.externalProductId) entry.externalProductId = pId;
                    if (pName && !entry.canonicalName) entry.canonicalName = pName;
                    dirtyKeys.add(k);
                  }
                }
              }
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }
  }

  // 5) Resolve Kalıp filter code via T-Soft v3 API (storefront_connections)
  const extIdsNeedingKalip = new Set<string>();
  for (const entry of metaByKey.values()) {
    if (entry.externalProductId && !entry.kalipCode && !entry.fresh) {
      extIdsNeedingKalip.add(entry.externalProductId);
    }
  }

  if (extIdsNeedingKalip.size > 0) {
    const v3Session = await loadTsoftV3Session(db, tenantId, encryptionKey);
    if (v3Session) {
      const kalipDir = await loadTsoftV3KalipDirectory(v3Session);
      if (kalipDir.groupIds.size > 0 && kalipDir.optionIdToCode.size > 0) {
        const kalipByExtId = new Map<string, string>();
        const liveFetchIds: string[] = [];

        // Try local catalog_models.filters_json first (0 network calls)
        for (const extId of extIdsNeedingKalip) {
          const fJson = catalogFiltersByExtId.get(extId);
          if (fJson) {
            const found = parseKalipFromCatalogFiltersJson(fJson, kalipDir);
            if (found) {
              kalipByExtId.set(extId, found);
              continue;
            }
          }
          liveFetchIds.push(extId);
        }

        // Live T-Soft v3 /catalog/product-filters?filter[productId]=...
        await runWithConcurrency(liveFetchIds.slice(0, 60), 8, async (extId) => {
          const code = await fetchTsoftV3KalipForProduct(v3Session, extId, kalipDir);
          if (code) {
            kalipByExtId.set(extId, code);
          }
        });

        for (const [k, entry] of metaByKey.entries()) {
          if (!entry.externalProductId) continue;
          const resolved = kalipByExtId.get(entry.externalProductId);
          if (resolved && entry.kalipCode !== resolved) {
            entry.kalipCode = resolved;
            dirtyKeys.add(k);
          } else if (entry.canonicalName && !entry.fresh) {
            dirtyKeys.add(k);
          }
        }
      }
    }
  }

  // 6) Persist newly resolved metadata into D1 cache (best-effort)
  if (dirtyKeys.size > 0) {
    try {
      const stmts: D1PreparedStatement[] = [];
      for (const k of dirtyKeys) {
        const entry = metaByKey.get(k);
        if (!entry || (!entry.canonicalName && !entry.kalipCode && !entry.sizeLabel)) continue;
        stmts.push(
          db
            .prepare(
              `INSERT INTO orders_product_meta_cache (
                 tenant_id, lookup_key, product_code, external_product_id, canonical_name, kalip_code, size_label, updated_at
               )
               VALUES (?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
               ON CONFLICT(tenant_id, lookup_key) DO UPDATE SET
                 product_code = CASE WHEN excluded.product_code != '' THEN excluded.product_code ELSE orders_product_meta_cache.product_code END,
                 external_product_id = CASE WHEN excluded.external_product_id != '' THEN excluded.external_product_id ELSE orders_product_meta_cache.external_product_id END,
                 canonical_name = CASE WHEN excluded.canonical_name != '' THEN excluded.canonical_name ELSE orders_product_meta_cache.canonical_name END,
                 kalip_code = CASE WHEN excluded.kalip_code != '' THEN excluded.kalip_code ELSE orders_product_meta_cache.kalip_code END,
                 size_label = CASE WHEN excluded.size_label != '' THEN excluded.size_label ELSE orders_product_meta_cache.size_label END,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
            )
            .bind(
              tenantId,
              `${CACHE_KEY_PREFIX}${k}`,
              entry.productCode,
              entry.externalProductId,
              entry.canonicalName,
              entry.kalipCode,
              entry.sizeLabel,
            ),
        );
      }
      for (const batch of chunkArray(stmts, 50)) {
        await db.batch(batch);
      }
    } catch {
      // Cache write failure is non-fatal
    }
  }

  // 7) Apply enriched canonical name + Kalıp suffix + size-only variant to all order items
  return orders.map((order) => {
    if (order.items.length === 0) return order;
    const enrichedItems = order.items.map((item) => {
      const bc = item.barcode.trim();
      const sku = order.channelProvider === "tsoft_rest" ? item.sku.trim() : "";
      const byBarcode = bc ? metaByKey.get(bc) : undefined;
      const bySku = sku ? metaByKey.get(`code:${sku}`) : undefined;
      const byResolvedCode =
        byBarcode?.productCode ? metaByKey.get(`code:${byBarcode.productCode}`) : undefined;

      const canonicalName =
        byBarcode?.canonicalName ||
        byResolvedCode?.canonicalName ||
        bySku?.canonicalName ||
        item.productName;

      const kalipCode =
        byBarcode?.kalipCode ||
        byResolvedCode?.kalipCode ||
        bySku?.kalipCode ||
        "";

      const erpSize = byBarcode?.sizeLabel || erpByBarcode.get(bc)?.sizeLabel || "";
      const sizeOnly = extractSizeOnly(item.variant, erpSize, item.productName);
      const finalName = formatPicklistProductName(canonicalName, kalipCode);

      if (finalName === item.productName && sizeOnly === item.variant) return item;
      return {
        ...item,
        productName: finalName,
        variant: sizeOnly,
      };
    });

    return {
      ...order,
      items: enrichedItems,
    };
  });
}

function parsePositiveDesi(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const cleaned = raw.trim().replace(",", ".");
    const n = Number(cleaned);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

/**
 * Enriches T-Soft orders' total `desi` by summing `item.qty * product.desi`
 * from D1 cache (`orders_product_meta_cache`), local `catalog_models.desi`,
 * and live T-Soft REST v1 `product/getProductByCode` (`CBM` / `Desi`).
 */
export async function enrichTsoftOrdersDesi(
  db: D1Database,
  tenantId: string,
  encryptionKey: string,
  channels: readonly ResolvedChannelConfig[],
  orders: readonly AdapterOrderRecord[],
  tokenCtx?: TsoftRestTokenContext,
): Promise<AdapterOrderRecord[]> {
  const tsoftOrders = orders.filter((o) => o.channelProvider === "tsoft_rest" && o.items.length > 0);
  if (tsoftOrders.length === 0) return [...orders];

  const codeSet = new Set<string>();
  const barcodeOnlySet = new Set<string>();
  for (const o of tsoftOrders) {
    for (const item of o.items) {
      const code = item.sku.trim();
      const bc = item.barcode.trim();
      if (code) codeSet.add(code);
      else if (bc) barcodeOnlySet.add(bc);
    }
  }
  if (codeSet.size === 0 && barcodeOnlySet.size === 0) return [...orders];

  const desiByCode = new Map<string, number>();
  const desiByBarcode = new Map<string, number>();
  const cacheKeys: string[] = [
    ...Array.from(codeSet).map((c) => `${CACHE_KEY_PREFIX}code:${c}`),
    ...Array.from(barcodeOnlySet).map((b) => `${CACHE_KEY_PREFIX}${b}`),
  ];

  // 1) Read cached desi from D1 (24h TTL)
  const nowMs = Date.now();
  try {
    for (const chunk of chunkArray(cacheKeys, 80)) {
      const placeholders = chunk.map(() => "?").join(",");
      const rows = await db
        .prepare(
          `SELECT lookup_key, desi, updated_at
           FROM orders_product_meta_cache
           WHERE tenant_id = ? AND lookup_key IN (${placeholders}) AND desi > 0`,
        )
        .bind(tenantId, ...chunk)
        .all<{ lookup_key: string; desi: number; updated_at: string }>();

      for (const r of rows.results) {
        const updatedMs = Date.parse(r.updated_at);
        const ageMs = Number.isFinite(updatedMs) ? Math.max(0, nowMs - updatedMs) : Number.MAX_SAFE_INTEGER;
        if (ageMs >= CACHE_FULL_TTL_MS) continue;
        const d = parsePositiveDesi(r.desi);
        if (d <= 0) continue;
        const logical = r.lookup_key.startsWith(CACHE_KEY_PREFIX)
          ? r.lookup_key.slice(CACHE_KEY_PREFIX.length)
          : r.lookup_key;
        if (logical.startsWith("code:")) {
          desiByCode.set(logical.slice(5), d);
        } else {
          desiByBarcode.set(logical, d);
        }
      }
    }
  } catch {
    // Non-fatal
  }

  // 2) Check local D1 catalog_models.desi for uncached codes
  const missingCodesAfterCache = Array.from(codeSet).filter((c) => !desiByCode.has(c));
  const newlyResolvedToCache = new Map<string, { code: string; desi: number }>();

  if (missingCodesAfterCache.length > 0) {
    try {
      for (const chunk of chunkArray(missingCodesAfterCache, 60)) {
        const placeholders = chunk.map(() => "?").join(",");
        const catRows = await db
          .prepare(
            `SELECT external_product_code, desi
             FROM catalog_models
             WHERE tenant_id = ? AND external_product_code IN (${placeholders}) AND desi > 0`,
          )
          .bind(tenantId, ...chunk)
          .all<{ external_product_code: string; desi: number }>();

        for (const cr of catRows.results) {
          const code = (cr.external_product_code || "").trim();
          const d = parsePositiveDesi(cr.desi);
          if (code && d > 0) {
            desiByCode.set(code, d);
            newlyResolvedToCache.set(`${CACHE_KEY_PREFIX}code:${code}`, { code, desi: d });
          }
        }
      }
    } catch {
      // catalog_models may not exist on standalone tenant
    }
  }

  // 3) Live T-Soft REST v1 lookup for remaining missing product codes / barcodes
  const missingCodes = Array.from(codeSet).filter((c) => !desiByCode.has(c));
  const missingBarcodes = Array.from(barcodeOnlySet).filter((b) => !desiByBarcode.has(b));

  if (missingCodes.length > 0 || missingBarcodes.length > 0) {
    const tsoftChannel = channels.find(
      (ch) =>
        ch.provider === "tsoft_rest" &&
        ch.isEnabled &&
        Boolean(ch.credentials.storeDomain) &&
        Boolean(ch.credentials.username) &&
        Boolean(ch.credentials.password),
    );

    if (tsoftChannel) {
      const baseUrl = normalizeStoreBaseUrl(tsoftChannel.credentials.storeDomain || "");
      const username = (tsoftChannel.credentials.username || "").trim();
      const password = (tsoftChannel.credentials.password || "").trim();

      if (baseUrl && username && password) {
        try {
          const activeTokenCtx = tokenCtx ?? createTsoftRestTokenContext({ db, tenantId, encryptionKey });
          const tokenState = {
            entry: await getTsoftRestToken(activeTokenCtx, { storeDomain: baseUrl, username, password }),
          };

          for (const chunk of chunkArray(missingCodes, 40)) {
            const res = await tsoftPostWithRefresh(
              activeTokenCtx,
              baseUrl,
              username,
              password,
              tokenState,
              "product/getProductByCode",
              { ProductCodes: chunk.join("|") },
            ).catch(() => null);
            if (res?.ok && res.data.length > 0) {
              for (const raw of res.data) {
                const rec = asRecord(raw);
                const pCode = str(rec.ProductCode ?? rec.WsProductCode);
                const d = parsePositiveDesi(rec.CBM ?? rec.Desi ?? rec.Volume ?? rec.Weight);
                if (pCode && d > 0) {
                  desiByCode.set(pCode, d);
                  newlyResolvedToCache.set(`${CACHE_KEY_PREFIX}code:${pCode}`, { code: pCode, desi: d });
                }
              }
            }
          }

          for (const chunk of chunkArray(missingBarcodes, 40)) {
            const res = await tsoftPostWithRefresh(
              activeTokenCtx,
              baseUrl,
              username,
              password,
              tokenState,
              "product/getProductByBarcode",
              { Barcodes: chunk.join("|") },
            ).catch(() => null);
            if (res?.ok && res.data.length > 0) {
              for (const raw of res.data) {
                const rec = asRecord(raw);
                const pCode = str(rec.ProductCode ?? rec.WsProductCode);
                const bc = str(rec.Barcode);
                const d = parsePositiveDesi(rec.CBM ?? rec.Desi ?? rec.Volume ?? rec.Weight);
                if (d > 0) {
                  if (bc) {
                    desiByBarcode.set(bc, d);
                    newlyResolvedToCache.set(`${CACHE_KEY_PREFIX}${bc}`, { code: pCode, desi: d });
                  }
                  for (const sub of asArray(rec.SubProducts ?? rec.Variants)) {
                    const subBc = str(asRecord(sub).Barcode);
                    if (subBc && barcodeOnlySet.has(subBc)) {
                      desiByBarcode.set(subBc, d);
                      newlyResolvedToCache.set(`${CACHE_KEY_PREFIX}${subBc}`, { code: pCode, desi: d });
                    }
                  }
                }
              }
            }
          }
        } catch {
          // Non-fatal: fall back to order's existing desi
        }
      }
    }
  }

  // 4) Persist newly resolved product desi into D1 cache (best-effort)
  if (newlyResolvedToCache.size > 0) {
    try {
      const stmts: D1PreparedStatement[] = [];
      for (const [lookupKey, val] of newlyResolvedToCache.entries()) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO orders_product_meta_cache (
                 tenant_id, lookup_key, product_code, desi, updated_at
               )
               VALUES (?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
               ON CONFLICT(tenant_id, lookup_key) DO UPDATE SET
                 product_code = CASE WHEN excluded.product_code != '' THEN excluded.product_code ELSE orders_product_meta_cache.product_code END,
                 desi = excluded.desi,
                 updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
            )
            .bind(tenantId, lookupKey, val.code, val.desi),
        );
      }
      for (const batch of chunkArray(stmts, 50)) {
        await db.batch(batch);
      }
    } catch {
      // Cache write failure is non-fatal
    }
  }

  // 5) Sum product desi * qty for each T-Soft order
  return orders.map((order) => {
    if (order.channelProvider !== "tsoft_rest" || order.items.length === 0) return order;
    let totalDesi = 0;
    let matchedAny = false;
    for (const item of order.items) {
      const unitDesi = desiByCode.get(item.sku.trim()) || desiByBarcode.get(item.barcode.trim()) || 0;
      if (unitDesi > 0) {
        totalDesi += unitDesi * item.qty;
        matchedAny = true;
      } else {
        totalDesi += 1 * item.qty;
      }
    }
    if (!matchedAny || totalDesi <= 0) return order;
    const rounded = Math.max(1, Math.round(totalDesi * 100) / 100);
    if (rounded === order.desi) return order;
    return {
      ...order,
      desi: rounded,
    };
  });
}
