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
  readonly vatRatePercent: number | null;
  readonly fields: Readonly<Record<string, string>>;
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

export function parseTurkishNumber(raw: string | undefined): number {
  if (!raw) return 0;
  const cleaned = raw.trim().replace(/\s+/g, "");
  if (!cleaned) return 0;

  // Handle "1.250,50" vs "1250.50" vs "1250,50"
  let normalized = cleaned;
  if (cleaned.includes(",") && cleaned.includes(".")) {
    const lastComma = cleaned.lastIndexOf(",");
    const lastDot = cleaned.lastIndexOf(".");
    normalized = lastComma > lastDot ? cleaned.replace(/\./g, "").replace(",", ".") : cleaned.replace(/,/g, "");
  } else if (cleaned.includes(",")) {
    normalized = cleaned.replace(",", ".");
  }

  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function toMinorUnits(raw: string | undefined): number {
  const num = parseTurkishNumber(raw);
  if (num <= 0) return 0;
  return Math.round(num * 100);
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
): string {
  if (paramNames.length === 0) return "";
  const parts: string[] = [];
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
    }
    parts.push(`<${name}>${escapeXml(value)}</${name}>`);
  }
  return parts.join("");
}

/**
 * Extracts repeating table/record nodes from a SOAP DiffGram or XML DataSet response.
 */
function parseXmlRows(xmlText: string): ReadonlyArray<Record<string, string>> {
  // Prefer DiffGram content if present; otherwise scan full SOAP body
  const diffgramMatch = /<diffgr:diffgram[^>]*>([\s\S]*?)<\/diffgr:diffgram>/i.exec(xmlText);
  const scope = diffgramMatch?.[1] ?? xmlText;

  // Match repeating row elements: <Table ...>, <Table1 ...>, <NewDataSet><ROW>..., etc.
  const rowRegex = /<(Table\d*|Row|Record|Stok|Urun)(?:\s+[^>]*)?>([\s\S]*?)<\/\1>/gi;
  const rows: Array<Record<string, string>> = [];
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRegex.exec(scope)) !== null) {
    const rowBody = rowMatch[2] ?? "";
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

  const stockFloat = parseTurkishNumber(rawStock);
  const stockQuantity = Math.max(0, Math.floor(stockFloat));
  const vatRatePercent = rawVat ? parseTurkishNumber(rawVat) : null;

  return {
    barcode,
    productCode,
    productName,
    colorCode,
    colorName,
    sizeCode,
    sizeName,
    stockQuantity,
    vatRatePercent,
    fields: record,
  };
}

export async function invokeKorgunOperation(
  secrets: KorgunConnectionSecrets,
  namespace: string,
  operation: string,
  paramNames: readonly string[],
  locationCode: string,
  timeoutMs = 25000,
): Promise<readonly RawErpProductRow[]> {
  const endpoint = secrets.endpointUrl.trim().replace(/\?wsdl$/i, "");
  const cleanNs = namespace.replace(/\/+$/, "");
  const paramsXml = buildOperationParamsXml(paramNames, locationCode);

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

  const rawRows = parseXmlRows(xmlText);
  const normalized: RawErpProductRow[] = [];
  for (const row of rawRows) {
    const item = normalizeRecord(row);
    if (item) normalized.push(item);
  }
  return normalized;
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
  const locations = config.locations.length > 0 ? config.locations : [""];

  // Aggregate by barcode across locations (sum stock, keep latest non-zero prices)
  const aggregated = new Map<string, RawErpProductRow>();

  for (const loc of locations) {
    const locRows = await invokeKorgunOperation(
      secrets,
      config.soapNamespace,
      config.stockOperation,
      opParams,
      loc,
    );

    for (const row of locRows) {
      const existing = aggregated.get(row.barcode);
      if (!existing) {
        aggregated.set(row.barcode, row);
      } else {
        aggregated.set(row.barcode, {
          ...existing,
          productCode: existing.productCode || row.productCode,
          productName: existing.productName || row.productName,
          colorCode: existing.colorCode || row.colorCode,
          colorName: existing.colorName || row.colorName,
          sizeCode: existing.sizeCode || row.sizeCode,
          sizeName: existing.sizeName || row.sizeName,
          stockQuantity: existing.stockQuantity + row.stockQuantity,
          vatRatePercent: existing.vatRatePercent ?? row.vatRatePercent,
          fields: { ...existing.fields, ...row.fields },
        });
      }
    }
  }

  return {
    rows: Array.from(aggregated.values()),
    discoveredParamMap,
  };
}
