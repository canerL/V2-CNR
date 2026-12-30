import type { CargoQueryStep } from "@omni-commerce/shared-contracts";
import type { AdapterOrderRecord, ResolvedChannelConfig } from "./adapters.js";
import { summarizeCarrierResponse } from "./cargoQueryTrace.js";

export type OfficialCarrierFailureKind =
  | "transient"
  | "identity_mismatch"
  | "already_barcoded"
  | "not_found"
  | "validation";

export interface OfficialCarrierLabelResult {
  readonly ok: boolean;
  readonly carrier: "dhl" | "hepsijet";
  readonly reference: string;
  readonly barcode: string;
  readonly shipmentId?: string;
  readonly zpl?: string;
  readonly zplSize: string;
  readonly zplRotation: number;
  readonly pendingBranch?: boolean;
  readonly failureKind?: OfficialCarrierFailureKind;
  readonly error?: string;
}

const DHL_API_BASE = "https://api.mngkargo.com.tr/mngapi/api";
const DEFAULT_HEPSIJET_BASE = "https://integration.hepsijet.com";

const DHL_CITY_ALIASES: Record<string, string> = {
  AFYON: "AFYONKARAHISAR",
  ICEL: "MERSIN",
  KMARAS: "KAHRAMANMARAS",
  "K MARAS": "KAHRAMANMARAS",
  SURFA: "SANLIURFA",
  "S URFA": "SANLIURFA",
  GANTEP: "GAZIANTEP",
  "G ANTEP": "GAZIANTEP",
};

const DHL_DISTRICT_ALIASES: Record<string, string> = {
  EYUP: "EYUPSULTAN",
  DOGUBEYAZIT: "DOGUBAYAZIT",
  KAZAN: "KAHRAMANKAZAN",
  KDZEREGLI: "EREGLI",
  KARADENIZEREGLI: "EREGLI",
  BCEKMECE: "BUYUKCEKMECE",
  KCEKMECE: "KUCUKCEKMECE",
  GOP: "GAZIOSMANPASA",
  GOSMANPASA: "GAZIOSMANPASA",
  "19MAYIS": "ONDOKUZMAYIS",
  "12SUBAT": "ONIKISUBAT",
  MKEMALPASA: "MUSTAFAKEMALPASA",
  MKPASA: "MUSTAFAKEMALPASA",
  SKOCHISAR: "SEREFLIKOCHISAR",
  KKARABEKIR: "KAZIMKARABEKIR",
};

function cleanText(value: unknown, max = 200): string {
  return String(value ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function normalizeTrPhone(value: unknown, fallback = ""): string {
  const digits = String(value ?? "").replace(/\D+/g, "");
  if (/^90(5\d{9})$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^(5\d{9})$/.test(digits)) return `0${digits}`;
  if (/^(05\d{9})$/.test(digits)) return digits;
  if (/^90([234]\d{9})$/.test(digits)) return `0${digits.slice(2)}`;
  if (/^(0[234]\d{9})$/.test(digits)) return digits;
  return fallback;
}

function encodeBasic(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function dhlCbsNameKey(value: string): string {
  return value
    .trim()
    .replace(/[ıI]/g, "I")
    .replace(/[iİ]/g, "I")
    .toLocaleUpperCase("tr-TR")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[.,'’`]/g, "")
    .replace(/[-_/]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function dhlCbsCityKey(value: string, stripParens = false): string {
  const source = stripParens ? value.replace(/\([^)]*\)/g, " ") : value;
  const key = dhlCbsNameKey(source)
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:\d+\s+)+|(?:\s+\d+)+$/g, "")
    .replace(/\s+(?:ILI|IL)$/g, "")
    .trim();
  return DHL_CITY_ALIASES[key] || key;
}

function dhlCbsDistrictKey(value: string, cityKey = "", mode: "exact" | "canonical" = "exact"): string {
  const source = mode === "exact" ? value : value.replace(/\([^)]*\)/g, " ");
  let key = dhlCbsNameKey(source)
    .replace(/[()]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/(?:\s+\d+)+$/g, "")
    .replace(/\s+(?:ILCESI|ILCE)$/g, "")
    .trim();
  if (!key) return "";
  if (cityKey && (key === `${cityKey} MERKEZ` || key === `MERKEZ ${cityKey}`)) {
    key = "MERKEZ";
  }
  if (mode === "exact") return key;
  const compact = key.replace(/\s+/g, "");
  return DHL_DISTRICT_ALIASES[compact] || compact;
}

function parseDhlCreds(channel: ResolvedChannelConfig): {
  clientId: string;
  clientSecret: string;
  customerNumber: string;
  password: string;
  fallbackPhone: string;
  marketplaceDesi: number;
} {
  const creds = channel.credentials;
  const clientId = (creds.clientId || creds.ibmClientId || "").trim();
  const clientSecret = (creds.clientSecret || creds.ibmClientSecret || "").trim();
  const customerNumber = (creds.customerNumber || creds.username || "").trim();
  const password = (creds.password || "").trim();
  const fallbackPhone = normalizeTrPhone(creds.fallbackPhone, "02120000000");
  const parsedMpDesi = Number(String(creds.marketplaceDesi ?? "").trim().replace(",", "."));
  const marketplaceDesi =
    String(creds.marketplaceDesi ?? "").trim() !== "" && Number.isFinite(parsedMpDesi)
      ? Math.max(0, Math.min(500, Math.ceil(parsedMpDesi)))
      : 3;
  return { clientId, clientSecret, customerNumber, password, fallbackPhone, marketplaceDesi };
}

function extractDhlError(data: unknown, status: number | null, rawText?: string): string {
  const item = (Array.isArray(data) ? data[0] : data) as Record<string, unknown> | null;
  const errObj = (item?.error && typeof item.error === "object" ? item.error : null) as Record<string, unknown> | null;
  const msg = String(
    errObj?.Description ||
      errObj?.description ||
      errObj?.Message ||
      errObj?.message ||
      item?.message ||
      item?.title ||
      "",
  );
  const code = String(errObj?.Code || errObj?.code || item?.code || "");
  const combined = [code, msg].filter(Boolean).join(" — ").slice(0, 220);
  if (combined) return combined;
  if (status === 0 && rawText?.trim()) return rawText.trim().slice(0, 220);
  return `HTTP ${status ?? "baglanti_hatasi"}`;
}

function isRetryableDhlError(txt: string): boolean {
  return /20011|S[Iİ]PAR[Iİ][SŞ]\s+B[Iİ]LG[Iİ]S[Iİ]\s+BULUNAMADI|VARI[SŞ]\s+[SŞ]UBES[Iİ]\s+BULUNAMADI|DAHA\s+SONRA\s+TEKRAR\s+DENEY|DOGRULANMASI\s+GEREKIYOR/i.test(
    txt,
  );
}

const DHL_JWT_CACHE_TTL_MS = 25 * 60 * 1000;
const dhlJwtCache = new Map<string, { jwt: string; expiresAtMs: number }>();

function dhlJwtCacheKey(creds: { clientId: string; customerNumber: string }): string {
  return `${creds.clientId}|${creds.customerNumber}`;
}

async function dhlRequest(
  creds: { clientId: string; clientSecret: string },
  path: string,
  method: "GET" | "POST" | "PUT",
  jwt: string | null,
  body?: unknown,
  timeoutMs = 15000,
): Promise<{ status: number; data: unknown; rawText: string; durationMs: number }> {
  const url = `${DHL_API_BASE}${path}`;
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body !== undefined && body !== null ? { "Content-Type": "application/json" } : {}),
        "X-IBM-Client-Id": creds.clientId,
        "X-IBM-Client-Secret": creds.clientSecret,
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
      },
      ...(body !== undefined && body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawText = await res.text().catch(() => "");
    let data: unknown = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data, rawText, durationMs: Date.now() - t0 };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError" || /timed?\s*out/i.test(err.message));
    const friendlyErr = isTimeout
      ? `DHL / MNG sunucusu ${Math.round(timeoutMs / 1000)} sn içinde yanıt vermedi (zaman aşımı)`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      status: 0,
      data: null,
      rawText: friendlyErr,
      durationMs: Date.now() - t0,
    };
  }
}

async function dhlGetJwt(
  creds: { clientId: string; clientSecret: string; customerNumber: string; password: string },
  steps?: CargoQueryStep[],
  bypassCache = false,
): Promise<{ jwt?: string; error?: string }> {
  if (!creds.clientId || !creds.clientSecret || !creds.customerNumber || !creds.password) {
    return { error: "DHL / MNG API bilgileri eksik (Client ID, Client Secret, Müşteri No ve Şifre gerekli)." };
  }
  const cacheKey = dhlJwtCacheKey(creds);
  if (!bypassCache) {
    const cached = dhlJwtCache.get(cacheKey);
    if (cached && cached.expiresAtMs > Date.now()) {
      steps?.push({
        title: "DHL / MNG Token Al (Önbellek)",
        method: "POST",
        url: `${DHL_API_BASE}/token`,
        status: 200,
        ok: true,
        durationMs: 0,
        requestPreview: "identityType=1",
        responsePreview: "Önbellekten geçerli JWT token kullanıldı",
      });
      return { jwt: cached.jwt };
    }
  }

  let res = await dhlRequest(
    creds,
    "/token",
    "POST",
    null,
    {
      customerNumber: creds.customerNumber,
      password: creds.password,
      identityType: 1,
    },
    12000,
  );
  let jwt =
    res.data && typeof res.data === "object" && typeof (res.data as Record<string, unknown>).jwt === "string"
      ? String((res.data as Record<string, unknown>).jwt)
      : "";

  // Transient timeout or 5xx on DHL token endpoint: retry once after a short backoff
  if ((!jwt || res.status !== 200) && (res.status === 0 || res.status >= 500)) {
    await new Promise((r) => setTimeout(r, 500));
    res = await dhlRequest(
      creds,
      "/token",
      "POST",
      null,
      {
        customerNumber: creds.customerNumber,
        password: creds.password,
        identityType: 1,
      },
      15000,
    );
    jwt =
      res.data && typeof res.data === "object" && typeof (res.data as Record<string, unknown>).jwt === "string"
        ? String((res.data as Record<string, unknown>).jwt)
        : "";
  }

  const errText = extractDhlError(res.data, res.status, res.rawText);
  steps?.push({
    title: "DHL / MNG Token Al (POST /token)",
    method: "POST",
    url: `${DHL_API_BASE}/token`,
    status: res.status,
    ok: res.status === 200 && Boolean(jwt),
    durationMs: res.durationMs,
    requestPreview: "identityType=1",
    responsePreview: jwt ? "JWT token alındı" : summarizeCarrierResponse(res.rawText, res.status),
  });
  if (res.status !== 200 || !jwt) {
    return { error: `DHL / MNG oturum açılamadı: ${errText}` };
  }
  dhlJwtCache.set(cacheKey, { jwt, expiresAtMs: Date.now() + DHL_JWT_CACHE_TTL_MS });
  return { jwt };
}

async function dhlMatchCbsCodes(
  creds: { clientId: string; clientSecret: string },
  city: string,
  town: string,
): Promise<{ cityCode: number; districtCode: number } | null> {
  if (!city || !town) return null;
  const citiesRes = await dhlRequest(creds, "/cbsinfoapi/getcities", "GET", null);
  if (citiesRes.status !== 200 || !Array.isArray(citiesRes.data)) return null;
  const cities = citiesRes.data as Array<{ code?: string | number; name?: string }>;
  const targetExact = dhlCbsCityKey(city, false);
  let cityMatches = cities.filter((x) => typeof x.name === "string" && dhlCbsCityKey(x.name, false) === targetExact);
  if (cityMatches.length === 0) {
    const targetClean = dhlCbsCityKey(city, true);
    cityMatches = cities.filter((x) => typeof x.name === "string" && dhlCbsCityKey(x.name, true) === targetClean);
  }
  if (cityMatches.length !== 1) return null;
  const cityCodeNum = Number(cityMatches[0]?.code);
  if (!Number.isSafeInteger(cityCodeNum) || cityCodeNum <= 0) return null;

  const canonicalCity = dhlCbsCityKey(String(cityMatches[0]?.name || ""), true);
  const distRes = await dhlRequest(creds, `/cbsinfoapi/getdistricts/${encodeURIComponent(String(cityCodeNum))}`, "GET", null);
  if (distRes.status !== 200 || !Array.isArray(distRes.data)) return null;
  const districts = distRes.data as Array<{ code?: string | number; name?: string }>;

  const targetDistExact = dhlCbsDistrictKey(town, canonicalCity, "exact");
  let distMatches = districts.filter(
    (x) => typeof x.name === "string" && dhlCbsDistrictKey(x.name, canonicalCity, "exact") === targetDistExact,
  );
  if (distMatches.length === 0) {
    const targetDistCanon = dhlCbsDistrictKey(town, canonicalCity, "canonical");
    distMatches = districts.filter(
      (x) => typeof x.name === "string" && dhlCbsDistrictKey(x.name, canonicalCity, "canonical") === targetDistCanon,
    );
    if (distMatches.length === 0 && targetDistCanon === "MERKEZ") {
      const cityCompact = canonicalCity.replace(/\s+/g, "");
      distMatches = districts.filter(
        (x) => typeof x.name === "string" && dhlCbsDistrictKey(x.name, canonicalCity, "canonical") === cityCompact,
      );
    }
  }
  if (distMatches.length !== 1) return null;
  const distCodeNum = Number(distMatches[0]?.code);
  if (!Number.isSafeInteger(distCodeNum) || distCodeNum < 0) return null;
  return { cityCode: cityCodeNum, districtCode: distCodeNum };
}

function resolveAddressParts(order: AdapterOrderRecord): {
  city: string;
  town: string;
  district: string;
  address: string;
} {
  let city = cleanText(order.city, 80);
  let town = cleanText(order.town, 80);
  const district = cleanText(order.district, 120);
  let address = cleanText(order.streetAddress, 240);

  if ((!city || !town) && order.cityDistrict) {
    const parts = order.cityDistrict.split("/").map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      if (!town) town = parts[0] || "";
      if (!city) city = parts[parts.length - 1] || "";
    } else if (parts.length === 1 && !city) {
      city = parts[0] || "";
    }
  }
  if (!address && order.addressSummary) {
    address = cleanText(order.addressSummary, 240);
  }
  return { city, town, district, address };
}

export async function testDhlMngConnection(
  channel: ResolvedChannelConfig,
): Promise<{ ok: boolean; message: string }> {
  const creds = parseDhlCreds(channel);
  const auth = await dhlGetJwt(creds);
  if (!auth.jwt) {
    return { ok: false, message: auth.error || "DHL / MNG bağlantısı doğrulanamadı." };
  }
  return { ok: true, message: `DHL / MNG Kargo bağlantısı doğrulandı (Müşteri No: ${creds.customerNumber}).` };
}

// Use the same reference for label creation and verification of cached labels.
// A shipped N11 package may carry either its DHL shipmentId or its original N11 campaign referenceId.
export async function lookupN11DhlShipment(
  channel: ResolvedChannelConfig,
  primaryId: string,
  steps?: CargoQueryStep[],
  existingJwt?: string,
  secondaryShipmentId?: string,
): Promise<{ readonly reference: string; readonly piece: string; readonly shipmentId: string } | null> {
  const primary = primaryId.trim();
  const secondary = (secondaryShipmentId ?? "").trim();
  const hasValidPrimary = /^[A-Za-z0-9_-]{4,24}$/.test(primary);
  const hasValidSecondary = /^[A-Za-z0-9_-]{4,24}$/.test(secondary) && secondary.toUpperCase() !== primary.toUpperCase();
  if (!hasValidPrimary && !hasValidSecondary) return null;
  const creds = parseDhlCreds(channel);
  const jwt = existingJwt || (await dhlGetJwt(creds, steps)).jwt;
  if (!jwt) return null;

  const queryOnce = async (
    kind: "shipmentId" | "referenceId" | "orderReferenceId",
    candidate: string,
  ): Promise<{ readonly reference: string; readonly piece: string; readonly shipmentId: string } | null> => {
    const path = kind === "shipmentId"
      ? "/standardqueryapi/getshipmentByShipmentId/" + encodeURIComponent(candidate)
      : kind === "orderReferenceId"
        ? "/standardqueryapi/getorder/" + encodeURIComponent(candidate)
        : "/standardqueryapi/getshipment/" + encodeURIComponent(candidate);
    const res = await dhlRequest(creds, path, "GET", jwt);
    const rows: unknown[] = Array.isArray(res.data) ? res.data : res.data ? [res.data] : [];
    const row = rows.length === 1 ? (rows[0] as Record<string, unknown> | null) : null;
    const detail = (row?.shipment ?? row?.order ?? row) as Record<string, unknown> | null;
    const returnedShipmentId = String(detail?.shipmentId ?? "").trim();
    const reference = String(detail?.referenceId ?? "").trim().toUpperCase();
    const verified =
      res.status === 200 &&
      (kind === "shipmentId"
        ? returnedShipmentId === candidate
        : reference === candidate.toUpperCase());
    const pieces =
      row?.shipmentPieceList ??
      detail?.shipmentPieceList ??
      row?.orderPieceList ??
      detail?.orderPieceList;
    const piece =
      Array.isArray(pieces) && pieces.length === 1
        ? String((pieces[0] as Record<string, unknown> | null)?.barcode ?? "").trim()
        : "";
    steps?.push({
      title: kind === "shipmentId"
        ? "N11 DHL gönderi numarasıyla salt-okunur sorgu"
        : kind === "orderReferenceId"
          ? "N11 DHL kampanya koduyla salt-okunur sipariş sorgusu"
          : "N11 DHL referans numarasıyla salt-okunur sorgu",
      method: "GET",
      url: DHL_API_BASE + path,
      status: res.status,
      ok: verified,
      durationMs: res.durationMs,
      requestPreview: (kind === "shipmentId" ? "shipmentId=" : "referenceId=") + candidate,
      responsePreview: verified ? "Gönderi doğrulandı." : "Gönderi doğrulanamadı.",
    });
    if (!verified || (Array.isArray(pieces) && pieces.length > 1)) return null;
    return {
      reference: /^[A-Z0-9_-]{4,20}$/.test(reference) ? reference : "",
      piece: /^[a-zA-Z0-9_-]{4,64}$/.test(piece) ? piece : "",
      shipmentId: /^[0-9]{4,20}$/.test(returnedShipmentId) ? returnedShipmentId : "",
    };
  };

  if (hasValidPrimary && /^[0-9]{4,20}$/.test(primary)) {
    const byShipmentId = await queryOnce("shipmentId", primary);
    if (byShipmentId) return byShipmentId;
  }
  if (hasValidPrimary) {
    const byReference = await queryOnce("referenceId", primary);
    if (byReference) return byReference;
  }
  if (hasValidSecondary) {
    // Official N11 API: cargoTrackingNumber is the campaign/barcode code used as DHL referenceId
    const bySecondaryRef = await queryOnce("referenceId", secondary);
    if (bySecondaryRef) return bySecondaryRef;
    const bySecondaryOrder = await queryOnce("orderReferenceId", secondary);
    if (bySecondaryOrder) {
      if (
        bySecondaryOrder.shipmentId &&
        bySecondaryOrder.shipmentId !== primary &&
        bySecondaryOrder.shipmentId !== secondary
      ) {
        const byOrderShip = await queryOnce("shipmentId", bySecondaryOrder.shipmentId);
        if (byOrderShip) {
          return {
            reference: byOrderShip.reference || bySecondaryOrder.reference,
            piece: byOrderShip.piece || bySecondaryOrder.piece,
            shipmentId: byOrderShip.shipmentId || bySecondaryOrder.shipmentId,
          };
        }
      }
      return bySecondaryOrder;
    }
    if (/^[0-9]{4,20}$/.test(secondary)) {
      const bySecondaryShip = await queryOnce("shipmentId", secondary);
      if (bySecondaryShip) return bySecondaryShip;
    }
  }
  return null;
}

function isTransientDhlStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function parseDhlTransformedFlag(value: unknown): 0 | 1 | null {
  if (value === 0 || value === false) return 0;
  if (value === 1 || value === true) return 1;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "0") return 0;
    if (trimmed === "1") return 1;
  }
  return null;
}

type DhlOrderValidation =
  | { readonly kind: "open" }
  | { readonly kind: "already_transformed"; readonly shipmentId: string }
  | { readonly kind: "invalid"; readonly error: string };

function validateDhlOrderQueryResponse(data: unknown, expectedRef: string): DhlOrderValidation {
  const rawRows = (Array.isArray(data) ? data : [data]).filter(
    (r): r is Record<string, unknown> => Boolean(r && typeof r === "object"),
  );
  if (rawRows.length === 0) {
    return {
      kind: "invalid",
      error: `DHL mevcut sipariş sorgusu boş yanıt döndürdü; beklenen referans (${expectedRef}) doğrulanamadı.`,
    };
  }
  const uniqueShipmentIds = new Set<string>();
  const uniqueFlags = new Set<0 | 1 | null>();
  for (const row of rawRows) {
    const ord = (row.order && typeof row.order === "object" ? row.order : row) as Record<string, unknown>;
    const retRef = String(ord.referenceId ?? "").trim().toUpperCase();
    if (!retRef) {
      return {
        kind: "invalid",
        error: `DHL mevcut sipariş sorgusu beklenen referansı (${expectedRef}) doğrulayamadı; mükerrer veya yanlış gönderi riskine karşı işlem durduruldu.`,
      };
    }
    if (retRef !== expectedRef) {
      return {
        kind: "invalid",
        error: `DHL mevcut sipariş sorgusu beklenen referans (${expectedRef}) yerine farklı referans (${retRef}) döndürdü; mükerrer veya yanlış gönderi riskine karşı işlem durduruldu.`,
      };
    }
    const shId = String(ord.shipmentId ?? "").trim();
    if (shId) uniqueShipmentIds.add(shId);
    uniqueFlags.add(parseDhlTransformedFlag(ord.isTransformedToShipment));
  }
  if (rawRows.length > 1 && (uniqueShipmentIds.size > 1 || uniqueFlags.size > 1)) {
    return {
      kind: "invalid",
      error: `DHL mevcut sipariş sorgusu (${expectedRef}) için birden fazla çelişkili kayıt döndürdü; yanlış gönderi riskine karşı işlem durduruldu.`,
    };
  }
  const shipmentId = [...uniqueShipmentIds][0] || "";
  const flag = [...uniqueFlags][0] ?? null;
  if (flag === 1 || Boolean(shipmentId)) {
    return { kind: "already_transformed", shipmentId };
  }
  if (flag === null) {
    return {
      kind: "invalid",
      error: `DHL sipariş yanıtında gönderi dönüşüm durumu (isTransformedToShipment) eksik veya belirsiz (${expectedRef}); mükerrer gönderi riskine karşı barkod oluşturulmadı.`,
    };
  }
  return { kind: "open" };
}

type DhlShipmentValidation =
  | { readonly kind: "matched"; readonly shipmentId: string }
  | { readonly kind: "invalid"; readonly error: string };

function validateDhlShipmentQueryResponse(data: unknown, expectedRef: string): DhlShipmentValidation {
  const rawRows = (Array.isArray(data) ? data : [data]).filter(
    (r): r is Record<string, unknown> => Boolean(r && typeof r === "object"),
  );
  if (rawRows.length === 0) {
    return {
      kind: "invalid",
      error: `DHL mevcut gönderi sorgusu boş yanıt döndürdü; beklenen referans (${expectedRef}) doğrulanamadı.`,
    };
  }
  const uniqueShipmentIds = new Set<string>();
  for (const row of rawRows) {
    const sh = (row.shipment && typeof row.shipment === "object" ? row.shipment : row) as Record<string, unknown>;
    const retRef = String(sh.referenceId ?? "").trim().toUpperCase();
    if (!retRef) {
      return {
        kind: "invalid",
        error: `DHL mevcut gönderi sorgusu beklenen referansı (${expectedRef}) doğrulayamadı; mükerrer veya yanlış gönderi riskine karşı işlem durduruldu.`,
      };
    }
    if (retRef !== expectedRef) {
      return {
        kind: "invalid",
        error: `DHL mevcut gönderi sorgusu beklenen referans (${expectedRef}) yerine farklı referans (${retRef}) döndürdü; mükerrer veya yanlış gönderi riskine karşı işlem durduruldu.`,
      };
    }
    const shId = String(sh.shipmentId ?? "").trim();
    if (shId) uniqueShipmentIds.add(shId);
  }
  if (uniqueShipmentIds.size > 1) {
    return {
      kind: "invalid",
      error: `DHL mevcut gönderi sorgusu (${expectedRef}) için birden fazla çelişkili gönderi numarası döndürdü; işlem durduruldu.`,
    };
  }
  return { kind: "matched", shipmentId: [...uniqueShipmentIds][0] || "" };
}

type DhlCreateBarcodeValidation =
  | { readonly ok: true; readonly zpl: string; readonly barcode: string; readonly shipmentId: string }
  | { readonly ok: false; readonly error: string; readonly failureKind: "identity_mismatch" | "validation"; readonly shipmentId: string; readonly barcode: string };

function parseAndValidateDhlCreateBarcodeResponse(data: unknown, expectedRef: string): DhlCreateBarcodeValidation {
  const entries = (Array.isArray(data) ? data : [data]).filter(
    (entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object"),
  );
  if (entries.length === 0) {
    return {
      ok: false,
      error: `DHL barkod yanıtı boş veya geçersiz (${expectedRef}).`,
      failureKind: "validation",
      shipmentId: "",
      barcode: expectedRef,
    };
  }
  if (entries.length > 1) {
    return {
      ok: false,
      error: `DHL barkod yanıtı (${expectedRef}) için birden fazla çelişkili kayıt döndürdü; etiket reddedildi.`,
      failureKind: "identity_mismatch",
      shipmentId: "",
      barcode: expectedRef,
    };
  }
  const it = entries[0]!;
  const returnedRef = String(it.referenceId ?? "").trim().toUpperCase();
  if (!returnedRef) {
    return {
      ok: false,
      error: `DHL barkod yanıtında referenceId eksik; paket ve gönderi ilişkisi (${expectedRef}) doğrulanamadı.`,
      failureKind: "identity_mismatch",
      shipmentId: String(it.shipmentId || it.invoiceId || "").trim(),
      barcode: expectedRef,
    };
  }
  if (returnedRef !== expectedRef) {
    return {
      ok: false,
      error: `DHL barkod yanıtı beklenen referans (${expectedRef}) yerine farklı referans (${returnedRef}) döndürdü; etiket reddedildi.`,
      failureKind: "identity_mismatch",
      shipmentId: String(it.shipmentId || it.invoiceId || "").trim(),
      barcode: expectedRef,
    };
  }
  const shipmentId = String(it.shipmentId || it.invoiceId || "").trim();
  const bcs = Array.isArray(it.barcodes) ? (it.barcodes as Array<Record<string, unknown>>) : [];
  const zplParts = bcs
    .map((b) => (typeof b?.value === "string" ? b.value.trim() : ""))
    .filter(Boolean);
  const zpl = zplParts.join("\n");
  const pieceBarcodes = bcs
    .map((b) => String(b?.barcode ?? "").trim())
    .filter(Boolean);
  // Never promote an arbitrary first piece to the identity of a multi-piece response.
  const barcode = bcs.length === 1 ? (pieceBarcodes[0] || expectedRef) : expectedRef;
  if (!zpl || !/\^XA/i.test(zpl) || !/\^XZ/i.test(zpl)) {
    return {
      ok: false,
      error: `DHL barkod yanıtında geçerli ZPL verisi bulunamadı (${expectedRef}).`,
      failureKind: "validation",
      shipmentId,
      barcode,
    };
  }
  if (!shipmentId && pieceBarcodes.length === 0) {
    return {
      ok: false,
      error: `DHL barkod yanıtında gönderi numarası (shipmentId) veya parça barkodu doğrulanamadı (${expectedRef}); etiket kabul edilmedi.`,
      failureKind: "identity_mismatch",
      shipmentId: "",
      barcode: expectedRef,
    };
  }
  const zplUpper = zpl.toUpperCase();
  const expectedTokens = [expectedRef, shipmentId, ...pieceBarcodes]
    .map((t) => t.trim().toUpperCase())
    .filter((t) => t.length >= 4);
  if (!expectedTokens.some((tok) => zplUpper.includes(tok))) {
    return {
      ok: false,
      error: `DHL barkod yanıtındaki ZPL içeriği beklenen paket/gönderi kimliğiyle (${expectedRef}) eşleşmedi; etiket reddedildi.`,
      failureKind: "identity_mismatch",
      shipmentId,
      barcode,
    };
  }
  return { ok: true, zpl, barcode, shipmentId };
}

export function dhlOrderIdentity(order: AdapterOrderRecord) {
  if (order.channelProvider === "hepsiburada") {
    const rawOrderUpper = (order.rawOrderCode || "").trim().toUpperCase();
    const pkgUpper = (order.shipmentPackageId || "").trim().toUpperCase();
    const trimmed = (order.trackingNumber || "").trim();
    const upper = trimmed.toUpperCase();
    const isVerifiedCargoBarcode =
      Boolean(trimmed) &&
      /^[A-Za-z0-9_-]{4,20}$/.test(trimmed) &&
      (!rawOrderUpper || upper !== rawOrderUpper) &&
      (!pkgUpper || upper !== pkgUpper);
    // DHL/MNG official API does not publish a verified marketPlaceShortCode for Hepsiburada.
    // Never fall back to shipmentPackageId or rawOrderCode when real cargo barcode is missing.
    return { mpShort: "", mpSale: "", reference: isVerifiedCargoBarcode ? upper : "" };
  }
  const mpShort =
    order.channelProvider === "trendyol"
      ? "TRND"
      : order.channelProvider === "n11"
        ? "N11"
        : "";
  const mpSale =
    Boolean(mpShort) &&
    order.trackingNumber &&
    order.trackingNumber.toUpperCase() !== order.rawOrderCode.toUpperCase() &&
    /^[A-Za-z0-9_-]{4,24}$/.test(order.trackingNumber)
      ? order.trackingNumber
      : "";
  const rawRef = mpShort ? mpSale : (order.rawOrderCode || order.orderCode);
  const reference = rawRef.toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 20);
  return { mpShort, mpSale, reference };
}

export async function fetchDhlMngOfficialLabel(
  channel: ResolvedChannelConfig,
  order: AdapterOrderRecord,
  steps?: CargoQueryStep[],
  options?: { readonly readOnly?: boolean; readonly preRegisterOnly?: boolean },
): Promise<OfficialCarrierLabelResult> {
  const creds = parseDhlCreds(channel);
  const { mpShort, mpSale, reference } = dhlOrderIdentity(order);
  if (mpShort && !mpSale) {
    return {
      ok: false,
      carrier: "dhl",
      reference: "",
      barcode: "",
      zplSize: "4x4",
      zplRotation: 270,
      error: `${mpShort} kampanya / kargo takip kodu henüz oluşmadığı için DHL etiketi alınamadı.`,
    };
  }
  if (!reference) {
    return {
      ok: false,
      carrier: "dhl",
      reference: "",
      barcode: "",
      zplSize: "4x4",
      zplRotation: 270,
      error:
        order.channelProvider === "hepsiburada"
          ? "Hepsiburada paketi için doğrulanmış DHL referans/barkod kodu bulunamadı; resmi DHL etiketi oluşturulmadı."
          : "Geçerli sipariş referans kodu oluşturulamadı.",
    };
  }

  const addr = resolveAddressParts(order);
  if (!(options?.readOnly && mpShort === "N11") && (!addr.city || !addr.address)) {
    return {
      ok: false,
      carrier: "dhl",
      reference,
      barcode: reference,
      zplSize: "4x4",
      zplRotation: 270,
      error: "DHL etiketi için alıcı il ve adres bilgisi eksik.",
    };
  }

  const auth = await dhlGetJwt(creds, steps);
  if (!auth.jwt) {
    return {
      ok: false,
      carrier: "dhl",
      reference,
      barcode: reference,
      zplSize: "4x4",
      zplRotation: 270,
      failureKind: "transient",
      error: auth.error || "DHL oturum açılamadı.",
    };
  }
  const jwt = auth.jwt;

  let cityCode = 0;
  let districtCode = 0;
  let cityName = addr.city;
  let districtName = addr.town || addr.district;
  try {
    const cbs = await dhlMatchCbsCodes(creds, addr.city, addr.town || addr.district);
    if (cbs) {
      cityCode = cbs.cityCode;
      districtCode = cbs.districtCode;
      cityName = "";
      districtName = "";
    }
  } catch {
    // CBS lookup optional; fall back to plain cityName / districtName
  }

  if (options?.readOnly) {
    const queryPath = `/standardqueryapi/getorder/${encodeURIComponent(reference)}`;
    const getOrderRes = await dhlRequest(creds, queryPath, "GET", jwt);
    steps?.push({
      title: "DHL Salt-Okunur Sipariş Sorgusu (GET /standardqueryapi/getorder)",
      method: "GET",
      url: `${DHL_API_BASE}${queryPath}`,
      status: getOrderRes.status,
      ok: getOrderRes.status === 200,
      durationMs: getOrderRes.durationMs,
      requestPreview: `referenceId=${reference}${mpShort ? `, mp=${mpShort}` : ""}`,
      responsePreview: summarizeCarrierResponse(getOrderRes.rawText, getOrderRes.status),
    });
    const shipment = getOrderRes.status === 404 && mpShort === "N11"
      ? await lookupN11DhlShipment(channel, reference, steps, jwt, order.secondaryTrackingNumber) : null;
    let hbOrderVerified = getOrderRes.status === 200;
    let hbMismatchError = "";
    if (order.channelProvider === "hepsiburada" && getOrderRes.status === 200) {
      const ordCheck = validateDhlOrderQueryResponse(getOrderRes.data, reference);
      hbOrderVerified = ordCheck.kind !== "invalid";
      if (ordCheck.kind === "invalid") hbMismatchError = ordCheck.error;
    }
    let hbShipFound = false;
    if (getOrderRes.status === 404 && order.channelProvider === "hepsiburada") {
      const hbShipPath = `/standardqueryapi/getshipment/${encodeURIComponent(reference)}`;
      const hbShipRes = await dhlRequest(creds, hbShipPath, "GET", jwt);
      if (hbShipRes.status === 200) {
        const shipCheck = validateDhlShipmentQueryResponse(hbShipRes.data, reference);
        hbShipFound = shipCheck.kind === "matched";
        if (shipCheck.kind === "invalid") hbMismatchError = shipCheck.error;
      }
      steps?.push({
        title: "DHL Salt-Okunur Gönderi Sorgusu (GET /standardqueryapi/getshipment)",
        method: "GET",
        url: `${DHL_API_BASE}${hbShipPath}`,
        status: hbShipRes.status,
        ok: hbShipFound,
        durationMs: hbShipRes.durationMs,
        requestPreview: `referenceId=${reference}`,
        responsePreview: summarizeCarrierResponse(hbShipRes.rawText, hbShipRes.status),
      });
    }
    const found = (order.channelProvider === "hepsiburada" ? hbOrderVerified : getOrderRes.status === 200) || Boolean(shipment) || hbShipFound;
    return {
      ok: found,
      carrier: "dhl",
      reference: shipment?.reference || reference,
      barcode: shipment?.piece || shipment?.reference || reference,
      zplSize: "4x4",
      zplRotation: 270,
      ...(found ? {} : { error: hbMismatchError || "Salt-okunur sorguda mevcut DHL kaydı bulunamadı (yeni gönderi açılmadı)." }),
    };
  }

  const isMarketplace =
    order.channelProvider === "trendyol" ||
    order.channelProvider === "hepsiburada" ||
    order.channelProvider === "n11" ||
    order.channelProvider === "amazon";
  const orderDesi = Math.max(0, Math.min(500, Math.ceil(Number(order.desi) || 0)));
  const rawDesi = isMarketplace
    ? Math.max(creds.marketplaceDesi, orderDesi)
    : Math.max(1, orderDesi);
  // DHL/MNG rule: packagingType 1 -> KG=0,DS=0 | 2 -> KG=1,DS=1 | 3 -> KG>=2,DS>=2
  const packagingType = rawDesi <= 0 ? 1 : rawDesi === 1 ? 2 : 3;
  const desi = packagingType === 1 ? 0 : packagingType === 2 ? 1 : Math.max(2, rawDesi);
  const kg = desi;
  const content = cleanText(order.items[0]?.productName || "Sipariş Ürünü", 120) || "Sipariş Ürünü";
  const recipientName = cleanText(order.customerName, 100) || "Alıcı";
  const phone = normalizeTrPhone(order.phone, creds.fallbackPhone);

  const orderPayload = {
    order: {
      referenceId: reference,
      barcode: reference,
      billOfLandingId: order.rawOrderCode || order.orderCode,
      isCOD: 0,
      codAmount: 0,
      shipmentServiceType: 1,
      packagingType,
      content,
      smsPreference1: 0,
      smsPreference2: 0,
      smsPreference3: 0,
      paymentType: 1,
      deliveryType: 1,
      description: `Depo ${order.rawOrderCode || order.orderCode}`.slice(0, 120),
      marketPlaceShortCode: mpShort,
      marketPlaceSaleCode: mpSale,
      pudoId: "",
    },
    orderPieceList: [{ barcode: reference, desi, kg, content }],
    recipient: {
      cityCode,
      cityName,
      districtCode,
      districtName,
      address: addr.address.slice(0, 200),
      fullName: recipientName,
      mobilePhoneNumber: phone,
    },
  };

  let skipCreateOrder = false;
  if (order.channelProvider === "hepsiburada") {
    const preOrderPath = `/standardqueryapi/getorder/${encodeURIComponent(reference)}`;
    const preOrderRes = await dhlRequest(creds, preOrderPath, "GET", jwt);
    if (preOrderRes.status === 401) {
      dhlJwtCache.delete(dhlJwtCacheKey(creds));
    }
    steps?.push({
      title: "Hepsiburada DHL Mevcut Kayıt Kontrolü (GET /standardqueryapi/getorder)",
      method: "GET",
      url: `${DHL_API_BASE}${preOrderPath}`,
      status: preOrderRes.status,
      ok: preOrderRes.status === 200 || preOrderRes.status === 404,
      durationMs: preOrderRes.durationMs,
      requestPreview: `referenceId=${reference}`,
      responsePreview: summarizeCarrierResponse(preOrderRes.rawText, preOrderRes.status),
    });

    if (preOrderRes.status === 200) {
      const ordCheck = validateDhlOrderQueryResponse(preOrderRes.data, reference);
      if (ordCheck.kind === "invalid") {
        return {
          ok: false,
          carrier: "dhl",
          reference,
          barcode: reference,
          zplSize: "4x4",
          zplRotation: 270,
          pendingBranch: false,
          failureKind: "identity_mismatch",
          error: ordCheck.error,
        };
      }
      if (ordCheck.kind === "already_transformed") {
        const existingSh = ordCheck.shipmentId;
        return {
          ok: false,
          carrier: "dhl",
          reference,
          barcode: reference,
          ...(existingSh ? { shipmentId: existingSh } : {}),
          zplSize: "4x4",
          zplRotation: 270,
          pendingBranch: false,
          failureKind: "already_barcoded",
          error: existingSh
            ? `Bu Hepsiburada DHL gönderisi DHL sisteminde zaten barkodlanmış (Gönderi No: ${existingSh}). Mükerrer gönderi oluşturulmadı; etiketi DHL Online Şube'den yazdırabilirsiniz.`
            : "Bu Hepsiburada DHL gönderisi DHL sisteminde zaten gönderiye dönüştürülmüş. Mükerrer gönderi oluşturulmadı; etiketi DHL Online Şube'den yazdırabilirsiniz.",
        };
      }
      skipCreateOrder = true;
    } else if (preOrderRes.status === 404) {
      const preShipPath = `/standardqueryapi/getshipment/${encodeURIComponent(reference)}`;
      const preShipRes = await dhlRequest(creds, preShipPath, "GET", jwt);
      steps?.push({
        title: "Hepsiburada DHL Mevcut Gönderi Kontrolü (GET /standardqueryapi/getshipment)",
        method: "GET",
        url: `${DHL_API_BASE}${preShipPath}`,
        status: preShipRes.status,
        ok: preShipRes.status === 200 || preShipRes.status === 404,
        durationMs: preShipRes.durationMs,
        requestPreview: `referenceId=${reference}`,
        responsePreview: summarizeCarrierResponse(preShipRes.rawText, preShipRes.status),
      });
      if (preShipRes.status === 200) {
        const shipCheck = validateDhlShipmentQueryResponse(preShipRes.data, reference);
        if (shipCheck.kind === "invalid") {
          return {
            ok: false,
            carrier: "dhl",
            reference,
            barcode: reference,
            zplSize: "4x4",
            zplRotation: 270,
            pendingBranch: false,
            failureKind: "identity_mismatch",
            error: shipCheck.error,
          };
        }
        const existingSh = shipCheck.shipmentId;
        return {
          ok: false,
          carrier: "dhl",
          reference,
          barcode: reference,
          ...(existingSh ? { shipmentId: existingSh } : {}),
          zplSize: "4x4",
          zplRotation: 270,
          pendingBranch: false,
          failureKind: "already_barcoded",
          error: existingSh
            ? `Bu Hepsiburada DHL gönderisi DHL sisteminde zaten mevcut (Gönderi No: ${existingSh}). Mükerrer gönderi oluşturulmadı; etiketi DHL Online Şube'den yazdırabilirsiniz.`
            : "Bu Hepsiburada DHL gönderisi DHL sisteminde zaten mevcut. Mükerrer gönderi oluşturulmadı; etiketi DHL Online Şube'den yazdırabilirsiniz.",
        };
      } else if (preShipRes.status === 404) {
        return {
          ok: false,
          carrier: "dhl",
          reference,
          barcode: reference,
          zplSize: "4x4",
          zplRotation: 270,
          pendingBranch: false,
          failureKind: "not_found",
          error: `DHL sisteminde bu Hepsiburada kargo barkodu (${reference}) için mevcut sipariş veya gönderi kaydı bulunamadı (404). Resmi DHL eCommerce / MNG API dokümanlarında Hepsiburada için doğrulanmış pazaryeri kodu (marketPlaceShortCode) ve anlaşma eşleştirmesi bulunmadığından yeni gönderi açılmadı; etiketi Hepsiburada Satıcı Paneli veya DHL Online Şube üzerinden alabilirsiniz.`,
        };
      } else {
        return {
          ok: false,
          carrier: "dhl",
          reference,
          barcode: reference,
          zplSize: "4x4",
          zplRotation: 270,
          pendingBranch: false,
          failureKind: isTransientDhlStatus(preShipRes.status) ? "transient" : "validation",
          error: `DHL mevcut gönderi kontrolü başarısız (${extractDhlError(preShipRes.data, preShipRes.status, preShipRes.rawText)}); mükerrer gönderi riskine karşı yeni kayıt oluşturulmadı.`,
        };
      }
    } else {
      return {
        ok: false,
        carrier: "dhl",
        reference,
        barcode: reference,
        zplSize: "4x4",
        zplRotation: 270,
        pendingBranch: false,
        failureKind: isTransientDhlStatus(preOrderRes.status) ? "transient" : "validation",
        error: `DHL mevcut sipariş kontrolü başarısız (${extractDhlError(preOrderRes.data, preOrderRes.status, preOrderRes.rawText)}); mükerrer gönderi riskine karşı yeni kayıt oluşturulmadı.`,
      };
    }
  }

  if (!skipCreateOrder) {
    const createRes = await dhlRequest(creds, "/standardcmdapi/createOrder", "POST", jwt, orderPayload);
    if (createRes.status === 401) {
      dhlJwtCache.delete(dhlJwtCacheKey(creds));
    }
    const createErrText = extractDhlError(createRes.data, createRes.status, createRes.rawText);
    const alreadyExists = /\b3002\b|zaten\s+var|zaten\s+mevcut|duplicate|already\s+exists|daha\s+[oö]nce\s+kay[iı]tl[iı]/i.test(
      createErrText,
    );
    steps?.push({
      title: "DHL Sipariş Kaydı (POST /standardcmdapi/createOrder)",
      method: "POST",
      url: `${DHL_API_BASE}/standardcmdapi/createOrder`,
      status: createRes.status,
      ok: createRes.status === 200 || createRes.status === 201 || alreadyExists,
      durationMs: createRes.durationMs,
      requestPreview: `referenceId=${reference}, packagingType=${packagingType}, desi=${desi}, kg=${kg}`,
      responsePreview: summarizeCarrierResponse(createRes.rawText, createRes.status),
    });

    if (createRes.status !== 200 && createRes.status !== 201 && !alreadyExists) {
      return {
        ok: false,
        carrier: "dhl",
        reference,
        barcode: reference,
        zplSize: "4x4",
        zplRotation: 270,
        error: `DHL sipariş kaydı açılamadı: ${createErrText}`,
      };
    }

    if (options?.preRegisterOnly) {
      return {
        ok: true,
        carrier: "dhl",
        reference,
        barcode: reference,
        zplSize: "4x4",
        zplRotation: 270,
      };
    }

    if (!alreadyExists && (createRes.status === 200 || createRes.status === 201)) {
      await new Promise((r) => setTimeout(r, 1500));
    }
  } else if (options?.preRegisterOnly) {
    return {
      ok: true,
      carrier: "dhl",
      reference,
      barcode: reference,
      zplSize: "4x4",
      zplRotation: 270,
    };
  }

  const barcodePayload = {
    referenceId: reference,
    billOfLandingId: order.rawOrderCode || order.orderCode,
    isCOD: 0,
    codAmount: 0,
    packagingType,
    printReferenceBarcodeOnError: 0,
    message: "",
    additionalContent1: order.rawOrderCode || order.orderCode,
    additionalContent2: "",
    additionalContent3: "",
    additionalContent4: "",
    orderPieceList: [{ barcode: reference, desi, kg, content }],
  };

  const parseBc = (res: { data: unknown }) => parseAndValidateDhlCreateBarcodeResponse(res.data, reference);

  let bcRes = await dhlRequest(creds, "/barcodecmdapi/createbarcode", "POST", jwt, barcodePayload);
  steps?.push({
    title: "DHL Resmi ZPL Barkod (POST /barcodecmdapi/createbarcode)",
    method: "POST",
    url: `${DHL_API_BASE}/barcodecmdapi/createbarcode`,
    status: bcRes.status,
    ok: bcRes.status === 200 || bcRes.status === 201,
    durationMs: bcRes.durationMs,
    requestPreview: `referenceId=${reference}, packagingType=${packagingType}, desi=${desi}, kg=${kg}`,
    responsePreview: summarizeCarrierResponse(bcRes.rawText, bcRes.status),
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    const errCheck = extractDhlError(bcRes.data, bcRes.status);
    if (bcRes.status === 200 || bcRes.status === 201 || !isRetryableDhlError(errCheck)) break;
    await new Promise((r) => setTimeout(r, 2000));
    bcRes = await dhlRequest(creds, "/barcodecmdapi/createbarcode", "POST", jwt, barcodePayload);
    steps?.push({
      title: `DHL Barkod Tekrar #${attempt + 1}`,
      method: "POST",
      url: `${DHL_API_BASE}/barcodecmdapi/createbarcode`,
      status: bcRes.status,
      ok: bcRes.status === 200 || bcRes.status === 201,
      durationMs: bcRes.durationMs,
      requestPreview: `referenceId=${reference}`,
      responsePreview: summarizeCarrierResponse(bcRes.rawText, bcRes.status),
    });
  }

  let parsed = parseBc(bcRes);

  // Marketplace (N11/TRND) order stuck with isVerifiedOnMarketPlace=-1 -> cancel and re-create once
  if (
    ((bcRes.status !== 200 && bcRes.status !== 201) || !parsed.ok) &&
    (mpShort === "N11" || mpShort === "TRND") &&
    /20001|PLATFORM\s+SATI[SŞ]\s+KODU|UYGUN\s+STATUDE\s+DEGIL/i.test(extractDhlError(bcRes.data, bcRes.status))
  ) {
    const qRes = await dhlRequest(creds, `/standardqueryapi/getorder/${encodeURIComponent(reference)}`, "GET", jwt);
    const qCheck = qRes.status === 200 ? validateDhlOrderQueryResponse(qRes.data, reference) : null;
    const qObj = (Array.isArray(qRes.data) ? qRes.data[0] : qRes.data) as Record<string, unknown> | null;
    const ord = ((qObj?.order as Record<string, unknown>) || qObj) as Record<string, unknown> | null;
    if (qCheck?.kind === "open" && ord && Number(ord.isVerifiedOnMarketPlace) === -1) {
      const cancelRes = await dhlRequest(creds, `/standardcmdapi/cancelorder/${encodeURIComponent(reference)}`, "PUT", jwt);
      if (cancelRes.status === 200 || cancelRes.status === 201 || cancelRes.status === 204) {
        await new Promise((r) => setTimeout(r, 1200));
        const reCreate = await dhlRequest(creds, "/standardcmdapi/createOrder", "POST", jwt, orderPayload);
        if (reCreate.status === 200 || reCreate.status === 201) {
          await new Promise((r) => setTimeout(r, 2000));
          bcRes = await dhlRequest(creds, "/barcodecmdapi/createbarcode", "POST", jwt, barcodePayload);
          parsed = parseBc(bcRes);
        }
      }
    }
  }

  if ((bcRes.status === 200 || bcRes.status === 201) && !parsed.ok) {
    return {
      ok: false,
      carrier: "dhl",
      reference,
      barcode: parsed.barcode || reference,
      ...(parsed.shipmentId ? { shipmentId: parsed.shipmentId } : {}),
      zplSize: "4x4",
      zplRotation: 270,
      pendingBranch: false,
      failureKind: parsed.failureKind,
      error: parsed.error,
    };
  }

  if (bcRes.status !== 200 && bcRes.status !== 201) {
    const bcErr = extractDhlError(bcRes.data, bcRes.status, bcRes.rawText);
    const pendingBranch = isRetryableDhlError(bcErr);
    const qRes = await dhlRequest(creds, `/standardqueryapi/getorder/${encodeURIComponent(reference)}`, "GET", jwt);
    const qCheck = qRes.status === 200 ? validateDhlOrderQueryResponse(qRes.data, reference) : null;

    steps?.push({
      title: "DHL Sipariş Durum Sorgu (GET /standardqueryapi/getorder)",
      method: "GET",
      url: `${DHL_API_BASE}/standardqueryapi/getorder/${encodeURIComponent(reference)}`,
      status: qRes.status,
      ok: qRes.status === 200 && qCheck?.kind !== "invalid",
      durationMs: qRes.durationMs,
      requestPreview: `referenceId=${reference}`,
      responsePreview: summarizeCarrierResponse(qRes.rawText, qRes.status),
    });

    if (qCheck?.kind === "invalid") {
      return {
        ok: false,
        carrier: "dhl",
        reference,
        barcode: reference,
        zplSize: "4x4",
        zplRotation: 270,
        pendingBranch: false,
        failureKind: "identity_mismatch",
        error: qCheck.error,
      };
    }

    const existingSh = qCheck?.kind === "already_transformed" ? qCheck.shipmentId : "";
    const alreadyShipped = qCheck?.kind === "already_transformed";
    const errText = alreadyShipped
      ? existingSh
        ? `Bu gönderi DHL sisteminde zaten barkodlanmış (Gönderi No: ${existingSh}). DHL aynı gönderi için ikinci kez ZPL döndürmediğinden etiketi DHL Online Şube'den yazdırabilirsiniz.`
        : "Bu gönderi DHL sisteminde zaten barkodlanmış. Etiketi DHL Online Şube'den yazdırabilirsiniz."
      : `DHL resmi barkod alınamadı: ${bcErr}`;

    return {
      ok: false,
      carrier: "dhl",
      reference,
      barcode: reference,
      ...(existingSh ? { shipmentId: existingSh } : {}),
      zplSize: "4x4",
      zplRotation: 270,
      pendingBranch: alreadyShipped ? false : pendingBranch,
      failureKind: alreadyShipped
        ? "already_barcoded"
        : isTransientDhlStatus(bcRes.status)
          ? "transient"
          : "validation",
      error: errText,
    };
  }

  if (!parsed.ok) {
    return {
      ok: false,
      carrier: "dhl",
      reference,
      barcode: reference,
      zplSize: "4x4",
      zplRotation: 270,
      pendingBranch: false,
      failureKind: parsed.failureKind,
      error: parsed.error,
    };
  }

  return {
    ok: true,
    carrier: "dhl",
    reference,
    barcode: parsed.barcode || reference,
    shipmentId: parsed.shipmentId,
    zpl: parsed.zpl,
    zplSize: "4x4",
    zplRotation: 270,
  };
}

// ---------- HEPSIJET OFFICIAL ZPL ----------

function resolveSafeHepsijetBaseUrl(raw?: string): string {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return DEFAULT_HEPSIJET_BASE;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol === "https:" && (host === "hepsijet.com" || host.endsWith(".hepsijet.com"))) {
      return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
    }
  } catch {
    // fall back to official base URL
  }
  return DEFAULT_HEPSIJET_BASE;
}

function parseHepsijetCreds(channel: ResolvedChannelConfig) {
  const c = channel.credentials;
  return {
    baseUrl: resolveSafeHepsijetBaseUrl(c.apiBaseUrl),
    username: (c.username || "").trim(),
    password: (c.password || "").trim(),
    companyName: (c.companyName || "").trim(),
    abbreviationCode: (c.abbreviationCode || "").trim(),
    xdockCode: (c.xdockCode || "").trim(),
    senderAddressId: (c.senderAddressId || "").trim(),
    depotCity: (c.depotCity || "").trim(),
    depotTown: (c.depotTown || "").trim(),
    depotDistrict: (c.depotDistrict || "").trim(),
    depotAddress: (c.depotAddress || "").trim(),
  };
}

async function hepsijetGetToken(
  creds: { baseUrl: string; username: string; password: string },
  steps?: CargoQueryStep[],
): Promise<{ token?: string; error?: string }> {
  if (!creds.username || !creds.password) {
    return { error: "HepsiJet API kullanıcı adı veya şifresi eksik." };
  }
  const url = `${creds.baseUrl}/auth/getToken`;
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Basic ${encodeBasic(creds.username, creds.password)}`,
      },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const dataObj = (json?.data && typeof json.data === "object" ? json.data : null) as Record<string, unknown> | null;
    const token =
      typeof dataObj?.token === "string"
        ? dataObj.token
        : typeof json?.token === "string"
          ? json.token
          : "";
    const ok = res.ok && Boolean(token) && (json?.status === "OK" || json?.success === true);
    steps?.push({
      title: "HepsiJet Token Al (GET /auth/getToken)",
      method: "GET",
      url,
      status: res.status,
      ok,
      durationMs: Date.now() - t0,
      requestPreview: "auth=getToken",
      responsePreview: ok ? "X-Auth-Token alındı" : summarizeCarrierResponse(text, res.status),
    });
    if (!ok) {
      return { error: `HepsiJet oturum açılamadı (HTTP ${res.status}).` };
    }
    return { token };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    steps?.push({
      title: "HepsiJet Token Al (GET /auth/getToken)",
      method: "GET",
      url,
      status: 0,
      ok: false,
      durationMs: Date.now() - t0,
      requestPreview: "auth=getToken",
      responsePreview: summarizeCarrierResponse(msg, 0),
    });
    return { error: `HepsiJet bağlantı hatası: ${msg}` };
  }
}

async function hepsijetFetchZpl(
  baseUrl: string,
  token: string,
  deliveryNo: string,
  steps?: CargoQueryStep[],
  stepLabel?: string,
): Promise<{ ok: boolean; zpl: string; status: number }> {
  const url = `${baseUrl}/delivery/generateZplBarcode/${encodeURIComponent(deliveryNo)}/1`;
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json", "X-Auth-Token": token },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text().catch(() => "");
    let json: Record<string, unknown> | null = null;
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
    const dataField = json?.data as Record<string, unknown> | unknown[] | undefined;
    const list: unknown[] = Array.isArray(dataField)
      ? dataField
      : dataField && typeof dataField === "object" && Array.isArray(dataField.zplBarcodeDTOList)
        ? dataField.zplBarcodeDTOList
        : dataField
          ? [dataField]
          : json
            ? [json]
            : [];
    const zpl = list
      .map((x) => {
        if (typeof x === "string") return x;
        if (x && typeof x === "object") {
          const rec = x as Record<string, unknown>;
          if (typeof rec.zplBarcode === "string") return rec.zplBarcode;
          if (typeof rec.value === "string") return rec.value;
        }
        return "";
      })
      .filter((s) => s.includes("^XA"))
      .join("\n");

    steps?.push({
      title: stepLabel || `HepsiJet ZPL Çek (${deliveryNo})`,
      method: "GET",
      url,
      status: res.status,
      ok: Boolean(zpl),
      durationMs: Date.now() - t0,
      requestPreview: `deliveryNo=${deliveryNo}`,
      responsePreview: zpl ? `ZPL alındı (${zpl.length} karakter)` : summarizeCarrierResponse(text, res.status),
    });
    return { ok: Boolean(zpl), zpl, status: res.status };
  } catch (err) {
    steps?.push({
      title: stepLabel || `HepsiJet ZPL Çek (${deliveryNo})`,
      method: "GET",
      url,
      status: 0,
      ok: false,
      durationMs: Date.now() - t0,
      requestPreview: `deliveryNo=${deliveryNo}`,
      responsePreview: summarizeCarrierResponse(err instanceof Error ? err.message : String(err), 0),
    });
    return { ok: false, zpl: "", status: 0 };
  }
}

function expandMahalle(value: string): string {
  const t = cleanText(value, 120);
  if (!t) return "";
  return t.replace(/(?:\s+|^)(?:MAH\.?|MH\.?)$/i, (m) => m.replace(/(?:MAH\.?|MH\.?)$/i, "MAHALLESİ")).trim();
}

function stripMahalle(value: string): string {
  const t = cleanText(value, 120);
  if (!t) return "";
  return t.replace(/(?:\s+)(?:MAHALLES[İI]|MAH\.?|MH\.?)$/iu, "").trim() || t;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function testHepsijetConnection(
  channel: ResolvedChannelConfig,
): Promise<{ ok: boolean; message: string }> {
  const creds = parseHepsijetCreds(channel);
  const auth = await hepsijetGetToken(creds);
  if (!auth.token) {
    return { ok: false, message: auth.error || "HepsiJet bağlantısı doğrulanamadı." };
  }
  return { ok: true, message: `HepsiJet Kargo bağlantısı doğrulandı (${creds.username}).` };
}

// T-Soft stores OrderId in shipmentPackageId, not a carrier package number.
// Other package-scoped rows must never use the parent order as a delivery reference.
export function hepsijetDeliveryRef(order: AdapterOrderRecord): string {
  const tracking = (order.trackingNumber || "").trim();
  const raw = (order.rawOrderCode || order.orderCode || "").trim();
  const ref = tracking || raw;
  if (ref.length < 4 || cleanText(ref, 40) !== ref) return "";
  if (order.channelProvider !== "tsoft_rest" && order.shipmentPackageId?.trim() &&
      (!tracking || [raw, order.orderCode].some(code => code?.trim().toUpperCase() === tracking.toUpperCase()))) {
    return "";
  }
  return ref;
}

export async function fetchHepsijetOfficialLabel(
  channel: ResolvedChannelConfig,
  order: AdapterOrderRecord,
  steps?: CargoQueryStep[],
  options?: { readonly readOnly?: boolean },
): Promise<OfficialCarrierLabelResult> {
  const creds = parseHepsijetCreds(channel);
  const primaryRef = hepsijetDeliveryRef(order);
  const altRef = cleanText(order.rawOrderCode || order.orderCode, 40);
  if (!primaryRef) {
    return {
      ok: false,
      carrier: "hepsijet",
      reference: "",
      barcode: "",
      zplSize: "4x3.1",
      zplRotation: 270,
      error: "Geçerli HepsiJet gönderi/sipariş numarası bulunamadı.",
    };
  }

  const auth = await hepsijetGetToken(creds, steps);
  if (!auth.token) {
    return {
      ok: false,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zplSize: "4x3.1",
      zplRotation: 270,
      error: auth.error || "HepsiJet oturum açılamadı.",
    };
  }
  const token = auth.token;

  // 1. Existing shipment ZPL lookup by trackingNumber
  const first = await hepsijetFetchZpl(creds.baseUrl, token, primaryRef, steps);
  if (first.ok) {
    return {
      ok: true,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zpl: first.zpl,
      zplSize: "4x3.1",
      zplRotation: 270,
    };
  }

  // A failed lookup for a specific tracking number must not fall through
  // to a parent label or a second shipment under the same order.
  if (options?.readOnly || (altRef && altRef !== primaryRef)) {
    return {
      ok: false,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zplSize: "4x3.1",
      zplRotation: 270,
      error: options?.readOnly
        ? "Salt-okunur sorguda mevcut HepsiJet ZPL bulunamadı (yeni gönderi açılmadı)."
        : "HepsiJet takip numarasına ait etiket bulunamadı. Yeni gönderi açılmadı.",
    };
  }

  // 2. If sender depot config exists on channel, create shipment via sendDeliveryOrderEnhanced
  const hasDepotConfig = Boolean(
    creds.companyName &&
      creds.abbreviationCode &&
      creds.xdockCode &&
      creds.senderAddressId &&
      creds.depotCity &&
      creds.depotTown &&
      creds.depotDistrict &&
      creds.depotAddress,
  );
  if (!hasDepotConfig) {
    return {
      ok: false,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zplSize: "4x3.1",
      zplRotation: 270,
      error:
        "HepsiJet sisteminde bu barkod için kayıtlı ZPL bulunamadı. Yeni gönderi açmak için Kanallar ekranında HepsiJet depo bilgilerini tanımlayın.",
    };
  }

  const addr = resolveAddressParts(order);
  const phone = normalizeTrPhone(order.phone, "");
  const phone10 = phone.replace(/^0/, "");
  if (!addr.city || !addr.town || !addr.address || !phone10) {
    return {
      ok: false,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zplSize: "4x3.1",
      zplRotation: 270,
      error: "HepsiJet gönderisi açmak için alıcı il, ilçe, adres veya telefon bilgisi eksik.",
    };
  }

  const fullName = cleanText(order.customerName, 100);
  const nameParts = fullName.split(" ").filter(Boolean);
  const firstName = nameParts.slice(0, -1).join(" ") || nameParts[0] || "Müşteri";
  const lastName = nameParts.length > 1 ? nameParts[nameParts.length - 1] || "Alıcı" : "Alıcı";
  const district = addr.district || addr.town;
  const hashHex = await sha256Hex(JSON.stringify([primaryRef, addr.city, addr.town, district, addr.address]));
  const customerAddressId = `${creds.abbreviationCode}_${hashHex.slice(0, 20)}`;
  const desi = Math.max(1, Math.min(500, Math.ceil(Number(order.desi) || 1)));
  const todayIso = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());

  const makeBody = (deliveryType: string, districtName: string) => ({
    company: { name: creds.companyName, abbreviationCode: creds.abbreviationCode },
    delivery: {
      customerDeliveryNo: primaryRef,
      customerOrderId: altRef || primaryRef,
      totalParcels: "1",
      desi,
      deliverySlotOriginal: "0",
      deliveryDateOriginal: todayIso,
      deliveryType,
      product: { productCode: "HX_STD" },
      receiver: { companyCustomerId: customerAddressId, firstName, lastName, phone1: phone10 },
      senderAddress: {
        companyAddressId: creds.senderAddressId,
        country: { name: "Türkiye" },
        city: { name: creds.depotCity },
        town: { name: creds.depotTown },
        district: { name: creds.depotDistrict },
        addressLine1: creds.depotAddress,
      },
      recipientAddress: {
        companyAddressId: customerAddressId,
        country: { name: "Türkiye" },
        city: { name: addr.city },
        town: { name: addr.town },
        district: { name: districtName },
        addressLine1: addr.address,
      },
      recipientPerson: fullName || `${firstName} ${lastName}`,
      recipientPersonPhone1: phone10,
    },
    currentXDock: { abbreviationCode: creds.xdockCode },
  });

  const stripped = stripMahalle(district);
  const expanded = expandMahalle(district);
  const attempts: Array<[string, string]> = [];
  const pushAttempt = (t: string, d: string) => {
    if (!d) return;
    if (!attempts.some((x) => x[0] === t && x[1] === d)) attempts.push([t, d]);
  };
  pushAttempt("RETAIL", stripped);
  pushAttempt("RETAIL", district);
  pushAttempt("RETAIL", expanded);
  pushAttempt("MARKETPLACE", stripped || district);
  pushAttempt("NORMAL", stripped || expanded || district);

  let lastErr = "";
  for (const [dType, dName] of attempts) {
    const t0 = Date.now();
    const sendUrl = `${creds.baseUrl}/delivery/sendDeliveryOrderEnhanced`;
    try {
      const r = await fetch(sendUrl, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "X-Auth-Token": token },
        body: JSON.stringify(makeBody(dType, dName)),
        signal: AbortSignal.timeout(20000),
      });
      const text = await r.text().catch(() => "");
      let data: Record<string, unknown> | null = null;
      try {
        data = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } catch {
        data = null;
      }
      const ok = r.ok && (data?.status === "OK" || data?.success === true);
      steps?.push({
        title: `HepsiJet Gönderi Aç (${dType})`,
        method: "POST",
        url: sendUrl,
        status: r.status,
        ok,
        durationMs: Date.now() - t0,
        requestPreview: `deliveryNo=${primaryRef}`,
        responsePreview: summarizeCarrierResponse(text, r.status),
      });
      if (ok) break;
      lastErr = String(data?.message || data?.detail || `HTTP ${r.status}`).slice(0, 180);
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }

  const after = await hepsijetFetchZpl(creds.baseUrl, token, primaryRef, steps, "HepsiJet ZPL Çek (Gönderi Sonrası)");
  if (after.ok) {
    return {
      ok: true,
      carrier: "hepsijet",
      reference: primaryRef,
      barcode: primaryRef,
      zpl: after.zpl,
      zplSize: "4x3.1",
      zplRotation: 270,
    };
  }

  return {
    ok: false,
    carrier: "hepsijet",
    reference: primaryRef,
    barcode: primaryRef,
    zplSize: "4x3.1",
    zplRotation: 270,
    error: `HepsiJet resmi ZPL barkodu alınamadı${lastErr ? ` (${lastErr})` : ""}.`,
  };
}
