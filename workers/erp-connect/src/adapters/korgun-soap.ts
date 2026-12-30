/**
 * Korgun SOAP 1.1 ERP Adapter (Edge/V8 native, zero Node dependencies).
 * Supports dynamic ?WSDL parameter discovery, optional Cloudflare Access tunnel headers,
 * and DiffGram/XML row parsing for multi-tenant, multi-account ERP connections.
 */

export interface KorgunConnectionSecrets {
  readonly endpointUrl: string;
  readonly cfAccessClientId?: string | undefined;
  readonly cfAccessClientSecret?: string | undefined;
}

export interface KorgunAdapterConfig {
  readonly soapNamespace: string;
  readonly locations: readonly string[];
  readonly stockOperation: string;
  readonly catalogOperation: string;
}

export interface RawErpProductRow {
  readonly barcode: string;
  readonly productCode: string;
  readonly productName: string;
  readonly colorCode: string;
  readonly colorName: string;
  readonly sizeCode: string;
  readonly sizeName: string;
  readonly stockQuantity: number;
  readonly hasStockField: boolean;
  readonly vatRatePercent: number | null;
  readonly lastMovementAt: string | null;
  readonly fields: Readonly<Record<string, string>>;
  readonly validationErrors?: readonly string[] | undefined;
}

export interface WsdlDiscoveryResult {
  readonly operations: readonly string[];
  readonly parameterMap: Readonly<Record<string, readonly string[]>>;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function buildAuthHeaders(secrets: KorgunConnectionSecrets): Record<string, string> {
  const headers: Record<string, string> = {};
  if (secrets.cfAccessClientId?.trim() && secrets.cfAccessClientSecret?.trim()) {
    headers["CF-Access-Client-Id"] = secrets.cfAccessClientId.trim();
    headers["CF-Access-Client-Secret"] = secrets.cfAccessClientSecret.trim();
  }
  return headers;
}

function buildSoapAction(namespace: string, operation: string): string {
  const cleanNs = namespace.replace(/\/+$/, "");
  return `${cleanNs}/${operation}`;
}

export type ParsedNumberResult =
  | { readonly kind: "empty" }
  | { readonly kind: "valid"; readonly value: number }
  | { readonly kind: "invalid"; readonly raw: string };

export function parseStrictTurkishNumber(raw: string | undefined): ParsedNumberResult {
  if (raw === undefined || raw === null) return { kind: "empty" };
  const cleaned = raw.trim();
  if (!cleaned) return { kind: "empty" };

  if (!/^[+-]?[\d.,]+$/.test(cleaned) || !/\d/.test(cleaned)) {
    return { kind: "invalid", raw: cleaned };
  }

  let normalized = cleaned;
  if (cleaned.includes(",") && cleaned.includes(".")) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");
    if (lastComma > lastDot) {
      if (!/^[+-]?\d{1,3}(?:\.\d{3})+,\d+$/.test(cleaned)) return { kind: "invalid", raw: cleaned };
      normalized = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      if (!/^[+-]?\d{1,3}(?:,\d{3})+\.\d+$/.test(cleaned)) return { kind: "invalid", raw: cleaned };
      normalized = cleaned.replace(/,/g, "");
    }
  } else if (cleaned.includes(",")) {
    const parts = cleaned.split(",");
    if (parts.length > 2) {
      if (!/^[+-]?\d{1,3}(?:,\d{3})+$/.test(cleaned)) return { kind: "invalid", raw: cleaned };
      normalized = cleaned.replace(/,/g, "");
    } else {
      if (!/^[+-]?\d+,\d+$/.test(cleaned)) return { kind: "invalid", raw: cleaned };
      normalized = cleaned.replace(",", ".");
    }
  } else if (cleaned.includes(".")) {
    const parts = cleaned.split(".");
    if (parts.length > 2) {
      if (!/^[+-]?\d{1,3}(?:\.\d{3})+$/.test(cleaned)) return { kind: "invalid", raw: cleaned };
      normalized = cleaned.replace(/\./g, "");
    } else if (!/^[+-]?\d+\.\d+$/.test(cleaned)) {
      return { kind: "invalid", raw: cleaned };
    }
  }

  if (!/^[+-]?\d+(?:\.\d+)?$/.test(normalized)) {
    return { kind: "invalid", raw: cleaned };
  }
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    return { kind: "invalid", raw: cleaned };
  }
  return { kind: "valid", value: parsed };
}

export function parseTurkishNumber(raw: string | undefined): number {
  const res = parseStrictTurkishNumber(raw);
  return res.kind === "valid" ? res.value : 0;
}

export type StrictMinorResult =
  | { readonly kind: "empty" }
  | { readonly kind: "valid"; readonly minor: number }
  | { readonly kind: "invalid"; readonly raw: string };

export function toStrictMinorUnits(raw: string | undefined): StrictMinorResult {
  const res = parseStrictTurkishNumber(raw);
  if (res.kind === "empty") return { kind: "empty" };
  if (res.kind === "invalid" || res.value < 0) {
    return { kind: "invalid", raw: res.kind === "invalid" ? res.raw : String(raw ?? "").trim() };
  }
  return { kind: "valid", minor: Math.round(res.value * 100) };
}

export function toMinorUnits(raw: string | undefined): number {
  const res = toStrictMinorUnits(raw);
  return res.kind === "valid" ? res.minor : 0;
}

export function normalizeLocationCodes(locations: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const loc of locations) {
    const trimmed = String(loc ?? "").trim();
    if (!trimmed) continue;
    const key = trimmed.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

/**
 * Fetches ?WSDL from the configured SOAP endpoint and extracts operation names & input parameters.
 */
export async function discoverWsdlSchema(
  secrets: KorgunConnectionSecrets,
  timeoutMs = 15000,
): Promise<WsdlDiscoveryResult> {
  const baseUrl = secrets.endpointUrl.trim().replace(/\?wsdl$/i, "");
  const wsdlUrl = `${baseUrl}?WSDL`;

  const response = await fetch(wsdlUrl, {
    method: "GET",
    headers: {
      Accept: "text/xml, application/xml;q=0.9, */*;q=0.8",
      ...buildAuthHeaders(secrets),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`WSDL yanıtı başarısız (HTTP ${response.status}).`);
  }

  const xml = await response.text();
  if (!xml.includes("definitions") && !xml.includes("wsdl:")) {
    throw new Error("Sunucu geçerli bir WSDL belgesi döndürmedi (erişim veya Cloudflare Access kontrol edin).");
  }

  const parameterMap: Record<string, string[]> = {};
  const elementBlockRegex = /<s:element\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/s:element>/gi;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = elementBlockRegex.exec(xml)) !== null) {
    const opName = blockMatch[1] ?? "";
    const inner = blockMatch[2] ?? "";
    if (!opName || opName.endsWith("Response")) continue;

    const params: string[] = [];
    const paramRegex = /<s:element[^>]*\bname="([^"]+)"/gi;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = paramRegex.exec(inner)) !== null) {
      const pName = paramMatch[1];
      if (pName) params.push(pName);
    }
    parameterMap[opName] = params;
  }

  const operations = Object.keys(parameterMap);
  return { operations, parameterMap };
}

function buildOperationParamsXml(
  paramNames: readonly string[],
  locationCode: string,
): { readonly xml: string; readonly boundLocationParam: boolean } {
  if (paramNames.length === 0) return { xml: "", boundLocationParam: false };
  const parts: string[] = [];
  let boundLocationParam = false;
  for (const name of paramNames) {
    const lower = name.toLowerCase();
    let value = "";
    if (
      lower.includes("lokasyon") ||
      lower.includes("location") ||
      lower.includes("depo") ||
      lower.includes("sube") ||
      lower === "yer" ||
      lower === "kod"
    ) {
      value = locationCode;
      boundLocationParam = true;
    }
    parts.push(`<${name}>${escapeXml(value)}</${name}>`);
  }
  return { xml: parts.join(""), boundLocationParam };
}

/**
 * Extracts repeating table/record nodes from a SOAP DiffGram or XML DataSet response.
 */
function parseXmlRows(xmlText: string): ReadonlyArray<Record<string, string>> {
  // Prefer DiffGram content if present; otherwise scan full SOAP body
  const diffgramMatch = /<diffgr:diffgram[^>]*>([\s\S]*?)<\/diffgr:diffgram>/i.exec(xmlText);
  const scope = diffgramMatch?.[1] ?? xmlText;

  const extractFields = (rowBody: string): Record<string, string> => {
    const record: Record<string, string> = {};
    const fieldRegex = /<([A-Za-z0-9_]+)(?:\s+[^>]*)?>([^<]*)<\/\1>/g;
    let fieldMatch: RegExpExecArray | null;
    while ((fieldMatch = fieldRegex.exec(rowBody)) !== null) {
      const key = fieldMatch[1];
      const rawVal = fieldMatch[2] ?? "";
      if (key) {
        record[key] = unescapeXml(rawVal).trim();
      }
    }
    return record;
  };

  const rows: Array<Record<string, string>> = [];

  // 1) In .NET DataSet DiffGram responses, every row element carries diffgr:id="..."
  if (diffgramMatch) {
    const diffRowRegex = /<([A-Za-z0-9_]+)\s+[^>]*\bdiffgr:id="[^"]+"[^>]*>([\s\S]*?)<\/\1>/gi;
    let diffMatch: RegExpExecArray | null;
    while ((diffMatch = diffRowRegex.exec(scope)) !== null) {
      const record = extractFields(diffMatch[2] ?? "");
      if (Object.keys(record).length > 0) {
        rows.push(record);
      }
    }
    if (rows.length > 0) return rows;
  }

  // 2) Fallback: match common repeating row elements
  const rowRegex = /<(Table\d*|Row|Record|Stok|Urun)(?:\s+[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(scope)) !== null) {
    const record = extractFields(rowMatch[2] ?? "");
    if (Object.keys(record).length > 0) {
      rows.push(record);
    }
  }

  return rows;
}

function pickField(record: Readonly<Record<string, string>>, candidates: readonly string[]): string {
  for (const key of candidates) {
    if (record[key] !== undefined && record[key] !== "") {
      return record[key];
    }
  }
  // Case-insensitive fallback
  const lowerEntries = Object.entries(record).map(([k, v]) => [k.toLowerCase(), v] as const);
  for (const key of candidates) {
    const target = key.toLowerCase();
    const hit = lowerEntries.find(([k, v]) => k === target && v !== "");
    if (hit) return hit[1];
  }
  return "";
}

export function normalizeMovementDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "0" || trimmed === "-") return null;

  // /Date(1700000000000)/
  const msDateMatch = /\/Date\((-?\d+)/i.exec(trimmed);
  if (msDateMatch?.[1]) {
    const ms = Number(msDateMatch[1]);
    if (Number.isFinite(ms)) {
      const d = new Date(ms);
      const yr = d.getUTCFullYear();
      if (yr >= 2000 && yr <= 2100) {
        return d.toISOString().slice(0, 10);
      }
    }
    return null;
  }

  // Pure unix timestamp (seconds or ms)
  if (/^\d{9,13}$/.test(trimmed)) {
    const n = Number(trimmed);
    const ms = trimmed.length > 10 ? n : n * 1000;
    const d = new Date(ms);
    const yr = d.getUTCFullYear();
    if (yr >= 2000 && yr <= 2100) {
      return d.toISOString().slice(0, 10);
    }
    return null;
  }

  // DD.MM.YYYY or DD/MM/YYYY (optional time)
  const trMatch = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:\s|T|$)/.exec(trimmed);
  if (trMatch) {
    const day = Number(trMatch[1]);
    const month = Number(trMatch[2]);
    const year = Number(trMatch[3]);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
    return null;
  }

  // YYYY-MM-DD (optional time)
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmed);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    }
    return null;
  }

  // YYYYMMDD
  const compactMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (compactMatch) {
    const year = Number(compactMatch[1]);
    const month = Number(compactMatch[2]);
    const day = Number(compactMatch[3]);
    if (year >= 2000 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`;
    }
    return null;
  }

  const parsed = Date.parse(trimmed.replace(" ", "T"));
  if (Number.isFinite(parsed)) {
    const d = new Date(parsed);
    const yr = d.getUTCFullYear();
    if (yr >= 2000 && yr <= 2100) {
      return d.toISOString().slice(0, 10);
    }
  }
  return null;
}

function extractMovementDateFromRecord(record: Readonly<Record<string, string>>): string | null {
  const direct = pickField(record, [
    "SonHareketTarihi",
    "SonHarTarihi",
    "SonHarTar",
    "SonHareket",
    "HareketTarihi",
    "StokHareketTarihi",
    "SonStokHareketTarihi",
    "SonIslemTarihi",
    "SonSatisTarihi",
    "LastMovementDate",
    "LastMovementAt",
    "GuncellemeTarihi",
    "DegisiklikTarihi",
    "IslemTarihi",
    "FisTarihi",
    "Tarih",
    "UpdateDate",
  ]);
  const directParsed = normalizeMovementDate(direct);
  if (directParsed) return directParsed;

  for (const [k, v] of Object.entries(record)) {
    if (!v) continue;
    if (/(son.*har|hareket.*tar|har.*tar|movement.*date|last.*mov|son.*islem)/i.test(k)) {
      const parsed = normalizeMovementDate(v);
      if (parsed) return parsed;
    }
  }
  return null;
}

function pickLaterDate(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return b > a ? b : a;
}

function normalizeRecord(record: Readonly<Record<string, string>>): RawErpProductRow | null {
  const barcode = pickField(record, ["Barkod", "BARKOD", "Barcode", "EAN", "StokBarkod"]);
  if (!barcode) return null;

  const productCode = pickField(record, ["UrunKodu", "URUNKODU", "StokKodu", "ModelKodu", "Kod"]);
  const productName = pickField(record, ["UrunAdi", "UrunTanim", "StokAdi", "Aciklama", "Ad"]);
  const colorCode = pickField(record, ["XKod", "RenkKodu", "RenkKod"]);
  const colorName = pickField(record, ["XTanim", "RenkAdi", "Renk", "RenkTanim"]);
  const sizeCode = pickField(record, ["YKod", "BedenKodu", "BedenKod"]);
  const sizeName = pickField(record, ["YTanim", "BedenAdi", "Beden", "BedenTanim"]);
  const rawStock = pickField(record, ["Miktar", "Mevcut", "Stok", "StokMiktari", "Bakiye"]);
  const rawVat = pickField(record, ["KdvOran", "KdvOrani", "KDV", "Kdv"]);

  const validationErrors: string[] = [];
  const stockParsed = parseStrictTurkishNumber(rawStock);
  let hasStockField = false;
  let stockQuantity = 0;
  if (stockParsed.kind === "valid") {
    if (stockParsed.value < 0) {
      validationErrors.push(`Geçersiz negatif stok miktarı: ${rawStock.trim()}`);
    } else {
      hasStockField = true;
      stockQuantity = Math.floor(stockParsed.value);
    }
  } else if (stockParsed.kind === "invalid") {
    validationErrors.push(`Geçersiz stok miktarı: ${stockParsed.raw}`);
  }

  const vatParsed = parseStrictTurkishNumber(rawVat);
  let vatRatePercent: number | null = null;
  if (vatParsed.kind === "valid") {
    if (vatParsed.value < 0 || vatParsed.value > 100) {
      validationErrors.push(`Geçersiz KDV oranı: ${rawVat.trim()}`);
    } else {
      vatRatePercent = vatParsed.value;
    }
  } else if (vatParsed.kind === "invalid") {
    validationErrors.push(`Geçersiz KDV oranı: ${vatParsed.raw}`);
  }

  const lastMovementAt = extractMovementDateFromRecord(record);

  return {
    barcode,
    productCode,
    productName,
    colorCode,
    colorName,
    sizeCode,
    sizeName,
    stockQuantity,
    hasStockField,
    vatRatePercent,
    lastMovementAt,
    fields: record,
    ...(validationErrors.length > 0 ? { validationErrors } : {}),
  };
}

export async function invokeKorgunOperation(
  secrets: KorgunConnectionSecrets,
  namespace: string,
  operation: string,
  paramNames: readonly string[],
  locationCode: string,
  timeoutMs = 45000,
): Promise<readonly RawErpProductRow[]> {
  const endpoint = secrets.endpointUrl.trim().replace(/\?wsdl$/i, "");
  const cleanNs = namespace.replace(/\/+$/, "");
  const { xml: paramsXml } = buildOperationParamsXml(paramNames, locationCode);

  const envelope =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
    `xmlns:xsd="http://www.w3.org/2001/XMLSchema" ` +
    `xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body>` +
    `<${operation} xmlns="${escapeXml(cleanNs)}">${paramsXml}</${operation}>` +
    `</soap:Body>` +
    `</soap:Envelope>`;

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      SOAPAction: `"${buildSoapAction(cleanNs, operation)}"`,
      ...buildAuthHeaders(secrets),
    },
    body: envelope,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    throw new Error(`SOAP ${operation} hatası (HTTP ${response.status}).`);
  }

  const xmlText = await response.text();
  if (/<soap:Fault|<Fault/i.test(xmlText)) {
    const faultMatch = /<faultstring[^>]*>([\s\S]*?)<\/faultstring>/i.exec(xmlText);
    const faultMsg = faultMatch?.[1] ? unescapeXml(faultMatch[1]).trim() : "SOAP Fault yanıtı alındı.";
    throw new Error(`ERP SOAP Hatası: ${faultMsg}`);
  }
  const locSuffix = locationCode.trim() ? ` ('${locationCode.trim()}')` : "";
  if (!/<(?:[a-z0-9_-]+:)?Envelope\b/i.test(xmlText)) {
    throw new Error(`Geçersiz ERP SOAP yanıtı alındı (Envelope eksik)${locSuffix}.`);
  }
  if (!/<\/(?:[a-z0-9_-]+:)?Envelope\s*>/i.test(xmlText)) {
    throw new Error(`Geçersiz ERP SOAP yanıtı alındı (yarım yanıt: kapanış Envelope eksik)${locSuffix}.`);
  }

  const rawRows = parseXmlRows(xmlText);
  const normalized: RawErpProductRow[] = [];
  for (const row of rawRows) {
    const item = normalizeRecord(row);
    if (item) normalized.push(item);
  }
  if (rawRows.length > 0 && normalized.length === 0) {
    throw new Error(`Geçersiz ERP SOAP yanıtı alındı (barkodlu ürün bulunamadı)${locSuffix}.`);
  }
  return normalized;
}

interface WsdlTypedParam {
  readonly name: string;
  readonly type: string;
}

export interface ProductMovementVariantInput {
  readonly barcode: string;
  readonly sizeCode: string;
  readonly sizeName: string;
}

export interface ProductMovementQuery {
  readonly productCode: string;
  readonly colorCode: string;
  readonly variants: readonly ProductMovementVariantInput[];
  readonly scanYears?: number | undefined;
}

async function fetchWsdlRaw(secrets: KorgunConnectionSecrets, timeoutMs = 12000): Promise<string> {
  const baseUrl = secrets.endpointUrl.trim().replace(/\?wsdl$/i, "");
  const wsdlUrl = `${baseUrl}?WSDL`;
  const response = await fetch(wsdlUrl, {
    method: "GET",
    headers: {
      Accept: "text/xml, application/xml;q=0.9, */*;q=0.8",
      ...buildAuthHeaders(secrets),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`WSDL yanıtı başarısız (HTTP ${response.status}).`);
  }
  return response.text();
}

function parseOpTypedSchemaFromWsdl(wsdl: string, opName: string): readonly WsdlTypedParam[] | null {
  const escOp = opName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const blockRe = new RegExp(
    `<(?:[a-z0-9]+:)?element\\b[^>]*\\bname="${escOp}"[^>]*>([\\s\\S]*?)<\\/(?:[a-z0-9]+:)?sequence>`,
    "i",
  );
  const blockMatch = blockRe.exec(wsdl);
  if (!blockMatch?.[1]) return null;

  const params: WsdlTypedParam[] = [];
  const elRe = /<(?:[a-z0-9]+:)?element\b([^>]*)\/?>/gi;
  let elMatch: RegExpExecArray | null;
  while ((elMatch = elRe.exec(blockMatch[1])) !== null) {
    const attrs = elMatch[1] ?? "";
    const nameMatch = /\bname="([^"]+)"/i.exec(attrs);
    const typeMatch = /\btype="([^"]+)"/i.exec(attrs);
    if (nameMatch?.[1]) {
      params.push({
        name: nameMatch[1],
        type: (typeMatch?.[1] ?? "s:string").toLowerCase(),
      });
    }
  }
  return params.length > 0 ? params : null;
}

function buildTypedSoapOpParams(
  wsdl: string,
  opName: string,
  values: Readonly<Record<string, string>>,
): string {
  const schema = parseOpTypedSchemaFromWsdl(wsdl, opName);
  const lowerValues = new Map<string, string>();
  for (const [k, v] of Object.entries(values)) {
    lowerValues.set(k.toLowerCase(), v);
  }

  if (schema && schema.length > 0) {
    return schema
      .map((p) => {
        const override = lowerValues.get(p.name.toLowerCase());
        let val: string;
        if (override !== undefined) {
          val = override;
        } else if (p.type.endsWith("boolean")) {
          val = "false";
        } else if (/(?:int|long|short|decimal|double|float)$/.test(p.type)) {
          val = "0";
        } else {
          val = "";
        }
        return `<${p.name}>${escapeXml(val)}</${p.name}>`;
      })
      .join("");
  }

  // Fallback if operation schema wasn't found in WSDL
  return Object.entries(values)
    .map(([k, v]) => `<${k}>${escapeXml(v)}</${k}>`)
    .join("");
}

async function invokeRawSoapOperation(
  secrets: KorgunConnectionSecrets,
  namespace: string,
  operation: string,
  paramsXml: string,
  timeoutMs = 15000,
): Promise<ReadonlyArray<Record<string, string>>> {
  const endpoint = secrets.endpointUrl.trim().replace(/\?wsdl$/i, "");
  const cleanNs = namespace.replace(/\/+$/, "");

  const envelope =
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ` +
    `xmlns:xsd="http://www.w3.org/2001/XMLSchema" ` +
    `xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">` +
    `<soap:Body>` +
    `<${operation} xmlns="${escapeXml(cleanNs)}">${paramsXml}</${operation}>` +
    `</soap:Body>` +
    `</soap:Envelope>`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "text/xml; charset=utf-8",
      SOAPAction: `"${buildSoapAction(cleanNs, operation)}"`,
      ...buildAuthHeaders(secrets),
    },
    body: envelope,
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!res.ok) return [];
  const xmlText = await res.text();
  if (/<soap:Fault|<Fault/i.test(xmlText)) return [];
  return parseXmlRows(xmlText);
}

function normSizeKey(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/½/g, ".5")
    .replace(/,/g, ".")
    .replace(/\s+/g, "")
    .toUpperCase();
  if (!cleaned) return "";
  if (/^\d+(\.\d+)?$/.test(cleaned)) {
    return String(Number(cleaned));
  }
  return cleaned;
}

function toErpDateDot(isoDay: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDay);
  if (!m) return isoDay;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

function todayIstanbulIso(): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Istanbul",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function normTrUpper(raw: string): string {
  return raw
    .trim()
    .replace(/İ/g, "I")
    .replace(/ı/g, "I")
    .replace(/Ş/g, "S")
    .replace(/ş/g, "S")
    .replace(/Ğ/g, "G")
    .replace(/ğ/g, "G")
    .replace(/Ü/g, "U")
    .replace(/ü/g, "U")
    .replace(/Ö/g, "O")
    .replace(/ö/g, "O")
    .replace(/Ç/g, "C")
    .replace(/ç/g, "C")
    .toUpperCase();
}

function isOutboundMovementRow(
  row: Readonly<Record<string, string>>,
  primaryLocNorm: string,
  fromLocationToQuery: boolean,
): boolean {
  const movementType = normTrUpper(
    pickField(row, ["Konum", "konum", "HareketTipi", "IslemTuru", "FisTipi", "Tip", "Tur", "BelgeTipi"]),
  );
  if (
    movementType &&
    (movementType.includes("SATIS") || movementType.includes("CIKIS") || movementType.includes("PERAKENDE")) &&
    !movementType.includes("ALIS") &&
    !movementType.includes("GIRIS")
  ) {
    return true;
  }
  if (!fromLocationToQuery && primaryLocNorm) {
    const locTo = normTrUpper(
      pickField(row, ["LocationTo", "LokasyonTo", "HedefLokasyon", "GirisLokasyon", "Lokasyon2", "AlanLokasyon"]),
    );
    const locFrom = normTrUpper(
      pickField(row, ["LocationFrom", "LokasyonFrom", "KaynakLokasyon", "CikisLokasyon", "Lokasyon1", "VerenLokasyon"]),
    );
    if (locTo && locTo !== primaryLocNorm) return true;
    if (!locTo && locFrom && locFrom === primaryLocNorm) return true;
  }
  return false;
}

export interface KorgunLastMovementsResult {
  readonly movements: ReadonlyMap<string, string>;
  readonly debug: string;
}

/**
 * Queries ERP SOAP inbound internal transfer (`GetDahili` — "Alış İrsaliye Dahili", representing
 * stock entries) and color/size lookup (`GetStokRnkBdn`) in parallel using WSDL-typed parameters
 * to compute the latest stock-entry date (YYYY-MM-DD) for each variant barcode.
 */
export async function fetchKorgunLastMovementsByProduct(
  secrets: KorgunConnectionSecrets,
  config: KorgunAdapterConfig,
  input: ProductMovementQuery,
): Promise<KorgunLastMovementsResult> {
  const result = new Map<string, string>();
  const rawProductCode = input.productCode.trim();
  if (!rawProductCode || input.variants.length === 0) {
    return { movements: result, debug: "empty_input" };
  }

  const dashIdx = rawProductCode.indexOf("-");
  const baseSkod = dashIdx > 0 ? rawProductCode.slice(0, dashIdx).trim() : rawProductCode;
  const suffixColor = dashIdx > 0 ? rawProductCode.slice(dashIdx + 1).trim() : "";
  const targetColor = normTrUpper(input.colorCode.trim() || suffixColor);
  const primaryLoc = config.locations[0]?.trim() ?? "";
  const primaryLocNorm = normTrUpper(primaryLoc);

  const scanYears = Math.max(1, Math.min(5, input.scanYears ?? 2));
  const toIso = todayIstanbulIso();
  const fromIso = new Date(Date.now() - scanYears * 365 * 86_400_000).toISOString().slice(0, 10);
  const fromErpDate = toErpDateDot(fromIso);
  const toErpDate = toErpDateDot(toIso);

  let wsdl = "";
  try {
    wsdl = await fetchWsdlRaw(secrets, 10000);
  } catch (err) {
    return { movements: result, debug: `wsdl_err:${err instanceof Error ? err.message : String(err)}` };
  }

  // Discover relevant WSDL operations for diagnostics
  const wsdlOps: string[] = [];
  const opRe = /<(?:[a-z0-9]+:)?element\b[^>]*\bname="([^"]+)"/gi;
  let opMatch: RegExpExecArray | null;
  while ((opMatch = opRe.exec(wsdl)) !== null) {
    const opName = opMatch[1] ?? "";
    if (
      opName &&
      !opName.endsWith("Response") &&
      /(?:dahili|alis|irs|hareket|ekstre|giris|fatura|sevk)/i.test(opName) &&
      !wsdlOps.includes(opName)
    ) {
      wsdlOps.push(opName);
    }
  }

  // Inspect GetDahili WSDL schema so we pass the exact dispatch/invoice date & location parameter names
  const dahiliSchema = parseOpTypedSchemaFromWsdl(wsdl, "GetDahili") ?? [];
  const schemaParamNames = dahiliSchema.map((p) => p.name);
  const findParam = (re: RegExp): string | undefined => schemaParamNames.find((n) => re.test(n));

  const locToParam = findParam(/^(locationto|lokasyonto|hedeflokasyon|girislokasyon|lokasyon2)$/i) ?? "LocationTo";
  const irsDate1Param = findParam(/irs.*tar.*1/i);
  const irsDate2Param = findParam(/irs.*tar.*2/i);
  const fatDate1Param = findParam(/fat.*tar.*1/i) ?? "FatTarih1";
  const fatDate2Param = findParam(/fat.*tar.*2/i) ?? "FatTarih2";
  const genericDate1Param = !irsDate1Param ? findParam(/^tarih1$/i) : undefined;
  const genericDate2Param = !irsDate2Param ? findParam(/^tarih2$/i) : undefined;

  const baseDahiliValues: Record<string, string> = {
    [locToParam]: primaryLoc,
    skod1: baseSkod,
    skod2: baseSkod,
  };

  // Query 1: Dispatch-date window (IrsTarih1/2 or Tarih1/2 if present, otherwise no date filter)
  const dahiliIrsValues: Record<string, string> = { ...baseDahiliValues };
  if (irsDate1Param && irsDate2Param) {
    dahiliIrsValues[irsDate1Param] = fromErpDate;
    dahiliIrsValues[irsDate2Param] = toErpDate;
  } else if (genericDate1Param && genericDate2Param) {
    dahiliIrsValues[genericDate1Param] = fromErpDate;
    dahiliIrsValues[genericDate2Param] = toErpDate;
  }

  const dahiliFatValues: Record<string, string> = {
    ...baseDahiliValues,
    [fatDate1Param]: fromErpDate,
    [fatDate2Param]: toErpDate,
  };

  const dahiliFatParams = buildTypedSoapOpParams(wsdl, "GetDahili", dahiliFatValues);
  const rnkBdnParams = buildTypedSoapOpParams(wsdl, "GetStokRnkBdn", {
    stokkodu: baseSkod,
  });

  const [dahiliFatRes, rnkBdnRes] = await Promise.allSettled([
    invokeRawSoapOperation(secrets, config.soapNamespace, "GetDahili", dahiliFatParams, 15000),
    invokeRawSoapOperation(secrets, config.soapNamespace, "GetStokRnkBdn", rnkBdnParams, 10000),
  ]);

  const fatRows = dahiliFatRes.status === "fulfilled" ? dahiliFatRes.value : [];
  const fromLocationToQuery = true;
  const dahiliRows: ReadonlyArray<Record<string, string>> = fatRows;

  const sizeNameByCode = new Map<string, string>();
  if (rnkBdnRes.status === "fulfilled") {
    for (const row of rnkBdnRes.value) {
      const bk = pickField(row, ["BedKod", "bedkod", "YKod", "ykod"]);
      const bName = pickField(row, ["Beden", "beden", "YTanim", "ytanim"]);
      if (bk && bName) {
        sizeNameByCode.set(bk.toUpperCase(), bName);
      }
    }
  }

  const bySizeKey = new Map<string, string>();
  const byBarcode = new Map<string, string>();

  const recordSizeDate = (sizeCode: string, isoDate: string, rowBarcode?: string): void => {
    const codeUpper = sizeCode.toUpperCase();
    const mappedName = sizeNameByCode.get(codeUpper) ?? sizeCode;
    const keys = [normSizeKey(mappedName), normSizeKey(sizeCode)].filter(Boolean);
    for (const k of keys) {
      const prev = bySizeKey.get(k) ?? null;
      const later = pickLaterDate(prev, isoDate);
      if (later) bySizeKey.set(k, later);
    }
    if (rowBarcode) {
      const prevBc = byBarcode.get(rowBarcode) ?? null;
      const laterBc = pickLaterDate(prevBc, isoDate);
      if (laterBc) byBarcode.set(rowBarcode, laterBc);
    }
  };

  const normColorCode = (raw: string): string => {
    const c = normTrUpper(raw);
    return /^0+\d+$/.test(c) ? String(Number(c)) : c;
  };
  const targetColorNorm = normColorCode(targetColor);
  let modelLatestDate: string | null = null;

  for (const row of dahiliRows) {
    if (isOutboundMovementRow(row, primaryLocNorm, fromLocationToQuery)) continue;
    const rawDate = pickField(row, [
      "irsaliyetar",
      "IrsaliyeTar",
      "IrsTarih",
      "IrsaliyeTarihi",
      "HareketTarihi",
      "FisTarihi",
      "Tarih",
      "fattar",
      "FatTar",
      "FaturaTarihi",
      "BelgeTarihi",
      "insDT",
      "KayitTarihi",
    ]);
    const isoDate = normalizeMovementDate(rawDate);
    if (!isoDate || isoDate < fromIso) continue;

    const rowColor = normColorCode(
      pickField(row, ["RKOD", "rkod", "XKod", "xkod", "RnkKod", "rnkkod", "RenkKod", "Renk", "har_Rkod"]),
    );
    if (targetColorNorm && rowColor && rowColor !== targetColorNorm) continue;

    const bk = pickField(row, [
      "BedKod",
      "bedkod",
      "YKod",
      "ykod",
      "BdnKod",
      "bdnkod",
      "BedenKod",
      "Beden",
      "har_BedKod",
    ]);
    const rowBarcode = pickField(row, ["Barkod", "BARKOD", "Barcode", "har_Barkod"]);
    if (bk || rowBarcode) {
      recordSizeDate(bk, isoDate, rowBarcode || undefined);
    } else {
      // GetDahili returns model-level header rows (no BedKod/Barkod/RKOD) — keep latest inbound date
      modelLatestDate = pickLaterDate(modelLatestDate, isoDate);
    }
  }

  for (const variant of input.variants) {
    const bc = variant.barcode.trim();
    if (!bc) continue;
    let best: string | null = byBarcode.get(bc) ?? null;
    const kName = normSizeKey(variant.sizeName);
    const kCode = normSizeKey(variant.sizeCode);
    if (kName) best = pickLaterDate(best, bySizeKey.get(kName) ?? null);
    if (kCode) best = pickLaterDate(best, bySizeKey.get(kCode) ?? null);
    if (!best && modelLatestDate) {
      best = modelLatestDate;
    }
    if (best) {
      result.set(bc, best);
    }
  }

  const debug = `fat=${fatRows.length} modelDate=${modelLatestDate ?? "none"}`;

  return { movements: result, debug };
}

/**
 * Fetches and aggregates stock/price rows across all configured locations for a Korgun connection.
 */
export async function fetchKorgunInventory(
  secrets: KorgunConnectionSecrets,
  config: KorgunAdapterConfig,
  cachedParamMap?: Readonly<Record<string, readonly string[]>>,
): Promise<{
  readonly rows: readonly RawErpProductRow[];
  readonly locationRowCounts: Readonly<Record<string, number>>;
  readonly discoveredParamMap?: Readonly<Record<string, readonly string[]>> | undefined;
}> {
  let paramMap = cachedParamMap;
  let discoveredParamMap: Readonly<Record<string, readonly string[]>> | undefined;

  if (!paramMap || !paramMap[config.stockOperation]) {
    const wsdl = await discoverWsdlSchema(secrets);
    paramMap = wsdl.parameterMap;
    discoveredParamMap = wsdl.parameterMap;
  }

  const opParams = paramMap[config.stockOperation] ?? [];
function isMeaningfulFieldValue(val: string | undefined): boolean {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (trimmed === "") return false;
  const normalizedNum = Number(trimmed.replace(",", "."));
  if (Number.isFinite(normalizedNum) && normalizedNum === 0) return false;
  return true;
}

function mergeNonEmptyFields(
  existing: Record<string, string>,
  incoming: Record<string, string>,
): Record<string, string> {
  const merged: Record<string, string> = { ...existing };
  for (const [key, val] of Object.entries(incoming)) {
    if (!(key in merged)) {
      merged[key] = val;
    } else if (!isMeaningfulFieldValue(merged[key]) && isMeaningfulFieldValue(val)) {
      merged[key] = val;
    }
  }
  return merged;
}

  const dedupedLocations = normalizeLocationCodes(config.locations);
  const locations = dedupedLocations.length > 0 ? dedupedLocations : [""];

  if (locations.length > 1) {
    const probe = buildOperationParamsXml(opParams, locations[0] ?? "");
    if (!probe.boundLocationParam) {
      throw new Error(
        `Çoklu depo senkronizasyonu durduruldu: '${config.stockOperation}' SOAP işleminde tanınan bir depo/lokasyon parametresi bulunamadı.`,
      );
    }
  }

  // Aggregate by barcode across locations (sum stock, keep latest non-zero prices & latest movement date)
  const aggregated = new Map<string, RawErpProductRow>();
  const seenRequestXml = new Set<string>();
  const locationRowCounts: Record<string, number> = {};

  for (const loc of locations) {
    const built = buildOperationParamsXml(opParams, loc);
    if (locations.length > 1 && seenRequestXml.has(built.xml)) {
      throw new Error(
        `Çoklu depo senkronizasyonu durduruldu: '${loc}' deposu önceki depo ile aynı SOAP gövdesini üretti.`,
      );
    }
    seenRequestXml.add(built.xml);

    const locRows = await invokeKorgunOperation(
      secrets,
      config.soapNamespace,
      config.stockOperation,
      opParams,
      loc,
    );
    if (loc) {
      locationRowCounts[loc.toUpperCase()] = locRows.length;
    }

    for (const row of locRows) {
      const existing = aggregated.get(row.barcode);
      if (!existing) {
        aggregated.set(row.barcode, row);
      } else {
        const combinedErrors = [
          ...(existing.validationErrors ?? []),
          ...(row.validationErrors ?? []),
        ];
        aggregated.set(row.barcode, {
          ...existing,
          productCode: existing.productCode || row.productCode,
          productName: existing.productName || row.productName,
          colorCode: existing.colorCode || row.colorCode,
          colorName: existing.colorName || row.colorName,
          sizeCode: existing.sizeCode || row.sizeCode,
          sizeName: existing.sizeName || row.sizeName,
          stockQuantity:
            (existing.hasStockField ? existing.stockQuantity : 0) + (row.hasStockField ? row.stockQuantity : 0),
          hasStockField: existing.hasStockField || row.hasStockField,
          vatRatePercent: existing.vatRatePercent ?? row.vatRatePercent,
          lastMovementAt: pickLaterDate(existing.lastMovementAt, row.lastMovementAt),
          fields: mergeNonEmptyFields(existing.fields, row.fields),
          ...(combinedErrors.length > 0 ? { validationErrors: combinedErrors } : {}),
        });
      }
    }
  }

  return {
    rows: Array.from(aggregated.values()),
    locationRowCounts,
    discoveredParamMap,
  };
}
