const ERROR_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;

function extractCodeFromObject(obj: unknown, depth = 0): string {
  if (!obj || typeof obj !== "object" || depth > 2) return "";
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 3)) {
      const found = extractCodeFromObject(item, depth + 1);
      if (found) return found;
    }
    return "";
  }
  const rec = obj as Record<string, unknown>;
  const codeKeys = ["errorCode", "error_code", "code", "detailCode", "responseCode", "exceptionCode"];
  for (const key of codeKeys) {
    const val = rec[key];
    if (typeof val === "string" || typeof val === "number") {
      const candidate = String(val).trim();
      const upper = candidate.toUpperCase();
      if (
        candidate &&
        ERROR_CODE_RE.test(candidate) &&
        upper !== "OK" &&
        upper !== "SUCCESS" &&
        upper !== "TRUE" &&
        upper !== "FALSE" &&
        upper !== "200" &&
        upper !== "201"
      ) {
        return candidate;
      }
    }
  }
  for (const nestedKey of ["error", "errors", "exception", "fault", "data", "result"]) {
    if (rec[nestedKey] && typeof rec[nestedKey] === "object") {
      const found = extractCodeFromObject(rec[nestedKey], depth + 1);
      if (found) return found;
    }
  }
  return "";
}

function classifyKnownErrorMessage(rawText: string, status: number): string {
  const lower = rawText.toLocaleLowerCase("tr-TR");
  if (
    /sipari[sş]\s*(bilgisi\s*)?bulunamad[iı]|order\s*not\s*found|g[oö]nderi\s*bulunamad[iı]|kay[iı]t\s*bulunamad[iı]|not_found/.test(
      lower,
    )
  ) {
    return "Sipariş bilgisi bulunamadı";
  }
  if (/var[iı][sş]\s*[sş]ube(si)?\s*bulunamad[iı]|destination\s*branch|branch\s*not\s*found|[sş]ube\s*bulunamad[iı]/.test(lower)) {
    return "Varış şubesi bulunamadı";
  }
  if (
    /daha\s*sonra\s*tekrar\s*dene|try\s*again\s*later|too\s*many\s*requests|rate\s*limit|temporarily\s*unavailable|service\s*unavailable|timeout|timed?\s*out|zaman\s*a[sş][iı]m[iı]|aborted/.test(
      lower,
    )
  ) {
    return "Daha sonra tekrar deneyin";
  }
  if (
    status === 401 ||
    status === 403 ||
    /do[gğ]rulama\s*gerek|unauthorized|forbidden|invalid\s*token|expired\s*token|authentication|yetkisiz|oturum\s*(s[uü]resi|ge[cç]ersiz)/.test(
      lower,
    )
  ) {
    return "Doğrulama gerekiyor";
  }
  return "Servis hata mesajı döndürdü (içerik gizlendi)";
}

function hasJsonErrorIndicator(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rec = parsed as Record<string, unknown>;
  if (rec.success === false) return true;
  if (typeof rec.status === "string" && /^(FAIL|ERROR|FAILED)$/i.test(rec.status.trim())) return true;
  if (rec.error || (Array.isArray(rec.errors) && rec.errors.length > 0)) return true;
  if (typeof rec.errorCode === "string" && rec.errorCode.trim()) return true;
  if (typeof rec.error_code === "string" && rec.error_code.trim()) return true;
  return false;
}

export function summarizeCarrierResponse(rawText: string | null | undefined, status: number): string {
  const text = typeof rawText === "string" ? rawText : "";
  const trimmed = text.trim();
  const len = text.length;
  const hasZpl = text.includes("^XA");

  let kind: "JSON" | "ZPL" | "HTML" | "metin" | "boş";
  let parsedJson: unknown = null;
  if (!trimmed) {
    kind = "boş";
  } else {
    let isJson = false;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        parsedJson = JSON.parse(trimmed);
        isJson = true;
      } catch {
        isJson = false;
      }
    }
    if (isJson) {
      kind = "JSON";
    } else if (hasZpl) {
      kind = "ZPL";
    } else if (/^\s*<(?:!doctype|html|head|body|title|div|p|h1|xml)\b/i.test(trimmed) || (trimmed.startsWith("<") && trimmed.endsWith(">"))) {
      kind = "HTML";
    } else {
      kind = "metin";
    }
  }

  const isError = status === 0 || status >= 400 || hasJsonErrorIndicator(parsedJson);
  const errorCode = parsedJson ? extractCodeFromObject(parsedJson) : "";

  const parts: string[] = [
    `Tür: ${kind}`,
    `Boyut: ${len} karakter`,
    `ZPL: ${hasZpl ? "evet" : "hayır"}`,
  ];
  if (errorCode) {
    parts.push(`Kod: ${errorCode}`);
  }
  if (isError) {
    parts.push(classifyKnownErrorMessage(text, status));
  }
  return parts.join(" | ");
}

export function maskCarrierTraceUrl(url: string): string {
  return url
    .replace(/(\/sellers\/)[^/?#]+/gi, "$1{id}")
    .replace(/(\/merchantid\/)[^/?#]+/gi, "$1{id}");
}
