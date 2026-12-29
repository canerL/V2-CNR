import { Hono, type Context, type Next } from "hono";
import {
  CreateHrEmployeeInputSchema,
  HrRevealScopeSchema,
  maskTurkishIdentityNumber,
  UpdateHrEmployeeInputSchema,
  type CurrencyCode,
  type HrEmployeeListItem,
  type HrEmployeeListResponse,
  type HrEmployeeRevealResponse,
  type SalaryType,
} from "@omni-commerce/shared-contracts";
import { computeTcBlindIndex, openHrField, sealHrField } from "./crypto.js";
import { ensureHrSchema } from "./schema.js";

export interface HrHubBindings {
  readonly ENVIRONMENT: string;
  readonly ENCRYPTION_KEY?: string;
  readonly DB?: D1Database;
}

interface HrHubVariables {
  tenantId: string;
  actor: string;
  role: string;
  correlationId: string;
}

interface HrEmployeeDbRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly full_name: string;
  readonly tc_no_encrypted: string;
  readonly tc_no_hash: string;
  readonly tc_no_masked: string;
  readonly birth_date: string;
  readonly hire_date: string;
  readonly termination_date: string | null;
  readonly salary_minor_encrypted: string;
  readonly salary_type: SalaryType;
  readonly currency: CurrencyCode;
  readonly created_at: string;
  readonly updated_at: string;
}

function toListItem(row: HrEmployeeDbRow): HrEmployeeListItem {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    fullName: row.full_name,
    tcNoMasked: row.tc_no_masked,
    birthDate: row.birth_date,
    hireDate: row.hire_date,
    terminationDate: row.termination_date ?? null,
    salaryType: row.salary_type,
    currency: row.currency,
    salaryMasked: true,
    isActive: row.termination_date === null || row.termination_date === "",
    createdAtIso: row.created_at,
    updatedAtIso: row.updated_at,
  };
}

function formatZodFirstError(issues: ReadonlyArray<{ readonly message: string }>): string {
  return issues[0]?.message || "Girilen personel bilgileri geçersiz.";
}

export const app = new Hono<{ Bindings: HrHubBindings; Variables: HrHubVariables }>();

app.use("/internal/*", async (c: Context<{ Bindings: HrHubBindings; Variables: HrHubVariables }>, next: Next) => {
  if (c.req.path === "/internal/health") {
    await next();
    return;
  }
  if (c.req.header("x-internal-gateway") !== "omni-api-gateway") {
    return c.json(
      { ok: false, error: { code: "FORBIDDEN", message: "Yetkisiz dahili erişim.", retryable: false } },
      403,
    );
  }
  const tenantId = c.req.header("x-internal-tenant-id")?.trim();
  if (!tenantId) {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Kiracı bilgisi eksik.", retryable: false } },
      400,
    );
  }
  c.set("tenantId", tenantId);
  c.set("actor", c.req.header("x-internal-actor")?.trim() || "system");
  c.set("role", c.req.header("x-internal-role")?.trim() || "staff");
  c.set("correlationId", c.req.header("x-correlation-id")?.trim() || crypto.randomUUID());
  await next();
  return;
});

app.get("/internal/health", (c) => {
  return c.json({
    ok: true,
    data: {
      service: "omni-commerce-hr-hub",
      status: "healthy",
      environment: c.env.ENVIRONMENT || "development",
    },
  });
});

/**
 * List HR employees for the authenticated tenant.
 * KVKK: Returns masked T.C. Kimlik No and salaryMasked: true (never plaintext TCKN or salary).
 */
app.get("/internal/employees", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "Veritabanı bağlantısı yok.", retryable: true } },
      503,
    );
  }
  await ensureHrSchema(c.env.DB);

  const tenantId = c.get("tenantId");
  const statusFilter = (c.req.query("status") || "all").trim().toLowerCase();
  const search = (c.req.query("search") || "").trim().toLocaleLowerCase("tr-TR");

  const result = await c.env.DB.prepare(
    `SELECT id, tenant_id, full_name, tc_no_encrypted, tc_no_hash, tc_no_masked,
            birth_date, hire_date, termination_date, salary_minor_encrypted,
            salary_type, currency, created_at, updated_at
     FROM hr_employees
     WHERE tenant_id = ?
     ORDER BY (termination_date IS NOT NULL) ASC, full_name COLLATE NOCASE ASC`,
  )
    .bind(tenantId)
    .all<HrEmployeeDbRow>();

  const allItems = result.results.map(toListItem);
  const activeCount = allItems.filter((item) => item.isActive).length;
  const terminatedCount = allItems.length - activeCount;

  const filtered = allItems.filter((item) => {
    if (statusFilter === "active" && !item.isActive) return false;
    if (statusFilter === "terminated" && item.isActive) return false;
    if (search && !item.fullName.toLocaleLowerCase("tr-TR").includes(search)) return false;
    return true;
  });

  const payload: HrEmployeeListResponse = {
    employees: filtered,
    totalCount: allItems.length,
    activeCount,
    terminatedCount,
  };
  return c.json({ ok: true, data: payload }, 200, { "Cache-Control": "no-store" });
});

/**
 * Create a new employee record with AES-256-GCM encryption for T.C. Kimlik No & salary,
 * duplicate TCKN protection via keyed blind index, and idempotencyKey support.
 */
app.post("/internal/employees", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "İK servisi yapılandırması eksik.", retryable: true } },
      503,
    );
  }
  await ensureHrSchema(c.env.DB);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz JSON gövdesi.", retryable: false } },
      400,
    );
  }

  const parsed = CreateHrEmployeeInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "VALIDATION_ERROR", message: formatZodFirstError(parsed.error.issues), retryable: false } },
      400,
    );
  }

  const input = parsed.data;
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const encKey = c.env.ENCRYPTION_KEY;

  // Idempotency guard: return existing record instead of creating a duplicate on retry/double-click
  if (input.idempotencyKey) {
    const existingByKey = await c.env.DB.prepare(
      `SELECT id, tenant_id, full_name, tc_no_encrypted, tc_no_hash, tc_no_masked,
              birth_date, hire_date, termination_date, salary_minor_encrypted,
              salary_type, currency, created_at, updated_at
       FROM hr_employees
       WHERE tenant_id = ? AND idempotency_key = ?
       LIMIT 1`,
    )
      .bind(tenantId, input.idempotencyKey)
      .first<HrEmployeeDbRow>();

    if (existingByKey) {
      return c.json({ ok: true, data: toListItem(existingByKey) }, 200, { "Cache-Control": "no-store" });
    }
  }

  const tcHash = await computeTcBlindIndex(tenantId, input.tcNo, encKey);
  const existingByTc = await c.env.DB.prepare(
    `SELECT id FROM hr_employees WHERE tenant_id = ? AND tc_no_hash = ? LIMIT 1`,
  )
    .bind(tenantId, tcHash)
    .first<{ id: string }>();

  if (existingByTc) {
    return c.json(
      {
        ok: false,
        error: {
          code: "DUPLICATE_EMPLOYEE",
          message: "Bu T.C. Kimlik Numarası ile kayıtlı bir personel zaten mevcut.",
          retryable: false,
        },
      },
      409,
    );
  }

  const tcEncrypted = await sealHrField(input.tcNo, encKey);
  const salaryEncrypted = await sealHrField(String(input.salaryMinor), encKey);
  const tcMasked = maskTurkishIdentityNumber(input.tcNo);
  const nowIso = new Date().toISOString();
  const employeeId = `emp_${crypto.randomUUID().replace(/-/g, "")}`;

  try {
    await c.env.DB.prepare(
      `INSERT INTO hr_employees (
         id, tenant_id, full_name, tc_no_encrypted, tc_no_hash, tc_no_masked,
         birth_date, hire_date, termination_date, salary_minor_encrypted,
         salary_type, currency, idempotency_key, created_by, updated_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        employeeId,
        tenantId,
        input.fullName,
        tcEncrypted,
        tcHash,
        tcMasked,
        input.birthDate,
        input.hireDate,
        input.terminationDate ?? null,
        salaryEncrypted,
        input.salaryType,
        input.currency,
        input.idempotencyKey ?? null,
        actor,
        actor,
        nowIso,
        nowIso,
      )
      .run();
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (/UNIQUE constraint failed/i.test(msg)) {
      return c.json(
        {
          ok: false,
          error: {
            code: "DUPLICATE_EMPLOYEE",
            message: "Bu T.C. Kimlik Numarası veya işlem anahtarı ile kayıt zaten mevcut.",
            retryable: false,
          },
        },
        409,
      );
    }
    return c.json(
      { ok: false, error: { code: "DB_ERROR", message: "Personel kaydı kaydedilemedi.", retryable: true } },
      500,
    );
  }

  const created: HrEmployeeListItem = {
    id: employeeId,
    tenantId,
    fullName: input.fullName,
    tcNoMasked: tcMasked,
    birthDate: input.birthDate,
    hireDate: input.hireDate,
    terminationDate: input.terminationDate ?? null,
    salaryType: input.salaryType,
    currency: input.currency,
    salaryMasked: true,
    isActive: !input.terminationDate,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
  return c.json({ ok: true, data: created }, 201, { "Cache-Control": "no-store" });
});

/**
 * KVKK-minimized single-record reveal endpoint.
 * Decrypts ONLY the requested scope ("salary" | "tc" | "all") on explicit user click.
 */
app.get("/internal/employees/:id/reveal", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "İK servisi yapılandırması eksik.", retryable: true } },
      503,
    );
  }
  await ensureHrSchema(c.env.DB);

  const scopeParsed = HrRevealScopeSchema.safeParse(c.req.query("scope") || "salary");
  if (!scopeParsed.success) {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz görüntüleme kapsamı.", retryable: false } },
      400,
    );
  }

  const tenantId = c.get("tenantId");
  const employeeId = c.req.param("id");
  const row = await c.env.DB.prepare(
    `SELECT id, tenant_id, full_name, tc_no_encrypted, tc_no_hash, tc_no_masked,
            birth_date, hire_date, termination_date, salary_minor_encrypted,
            salary_type, currency, created_at, updated_at
     FROM hr_employees
     WHERE id = ? AND tenant_id = ?
     LIMIT 1`,
  )
    .bind(employeeId, tenantId)
    .first<HrEmployeeDbRow>();

  if (!row) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "Personel kaydı bulunamadı.", retryable: false } },
      404,
    );
  }

  const scope = scopeParsed.data;
  const encKey = c.env.ENCRYPTION_KEY;
  try {
    const tcNo = scope === "tc" || scope === "all" ? await openHrField(row.tc_no_encrypted, encKey) : undefined;
    const salaryStr =
      scope === "salary" || scope === "all" ? await openHrField(row.salary_minor_encrypted, encKey) : undefined;
    const salaryMinor = salaryStr !== undefined ? Number.parseInt(salaryStr, 10) : undefined;
    if (salaryMinor !== undefined && (!Number.isInteger(salaryMinor) || salaryMinor < 1)) {
      return c.json(
        { ok: false, error: { code: "DATA_CORRUPT", message: "Ücret verisi çözülemedi.", retryable: false } },
        500,
      );
    }

    const payload: HrEmployeeRevealResponse = {
      id: row.id,
      ...(tcNo !== undefined ? { tcNo } : {}),
      ...(salaryMinor !== undefined ? { salaryMinor } : {}),
      salaryType: row.salary_type,
      currency: row.currency,
      updatedAtIso: row.updated_at,
    };
    return c.json({ ok: true, data: payload }, 200, { "Cache-Control": "no-store" });
  } catch {
    return c.json(
      { ok: false, error: { code: "DECRYPT_ERROR", message: "Şifreli personel verisi çözülemedi.", retryable: false } },
      500,
    );
  }
});

/**
 * Update an existing employee record with optimistic concurrency protection (expectedUpdatedAt -> 409).
 */
app.patch("/internal/employees/:id", async (c) => {
  if (!c.env.DB || !c.env.ENCRYPTION_KEY) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "İK servisi yapılandırması eksik.", retryable: true } },
      503,
    );
  }
  await ensureHrSchema(c.env.DB);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json(
      { ok: false, error: { code: "BAD_REQUEST", message: "Geçersiz JSON gövdesi.", retryable: false } },
      400,
    );
  }

  const parsed = UpdateHrEmployeeInputSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      { ok: false, error: { code: "VALIDATION_ERROR", message: formatZodFirstError(parsed.error.issues), retryable: false } },
      400,
    );
  }

  const input = parsed.data;
  const tenantId = c.get("tenantId");
  const actor = c.get("actor");
  const employeeId = c.req.param("id");
  const encKey = c.env.ENCRYPTION_KEY;

  const existing = await c.env.DB.prepare(
    `SELECT id, tenant_id, created_at, updated_at
     FROM hr_employees
     WHERE id = ? AND tenant_id = ?
     LIMIT 1`,
  )
    .bind(employeeId, tenantId)
    .first<{ id: string; tenant_id: string; created_at: string; updated_at: string }>();

  if (!existing) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "Güncellenecek personel kaydı bulunamadı.", retryable: false } },
      404,
    );
  }

  if (input.expectedUpdatedAt && existing.updated_at !== input.expectedUpdatedAt) {
    return c.json(
      {
        ok: false,
        error: {
          code: "CONFLICT",
          message: "Bu personel kaydı başka bir kullanıcı tarafından güncellenmiş. Lütfen listeyi yenileyip tekrar deneyin.",
          retryable: false,
        },
      },
      409,
    );
  }

  const tcHash = await computeTcBlindIndex(tenantId, input.tcNo, encKey);
  const dup = await c.env.DB.prepare(
    `SELECT id FROM hr_employees WHERE tenant_id = ? AND tc_no_hash = ? AND id != ? LIMIT 1`,
  )
    .bind(tenantId, tcHash, employeeId)
    .first<{ id: string }>();

  if (dup) {
    return c.json(
      {
        ok: false,
        error: {
          code: "DUPLICATE_EMPLOYEE",
          message: "Bu T.C. Kimlik Numarası başka bir personel kaydında kullanılıyor.",
          retryable: false,
        },
      },
      409,
    );
  }

  const tcEncrypted = await sealHrField(input.tcNo, encKey);
  const salaryEncrypted = await sealHrField(String(input.salaryMinor), encKey);
  const tcMasked = maskTurkishIdentityNumber(input.tcNo);
  const nowIso = new Date().toISOString();

  const updateRes = input.expectedUpdatedAt
    ? await c.env.DB.prepare(
        `UPDATE hr_employees
         SET full_name = ?, tc_no_encrypted = ?, tc_no_hash = ?, tc_no_masked = ?,
             birth_date = ?, hire_date = ?, termination_date = ?,
             salary_minor_encrypted = ?, salary_type = ?, currency = ?,
             updated_by = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND updated_at = ?`,
      )
        .bind(
          input.fullName,
          tcEncrypted,
          tcHash,
          tcMasked,
          input.birthDate,
          input.hireDate,
          input.terminationDate ?? null,
          salaryEncrypted,
          input.salaryType,
          input.currency,
          actor,
          nowIso,
          employeeId,
          tenantId,
          input.expectedUpdatedAt,
        )
        .run()
    : await c.env.DB.prepare(
        `UPDATE hr_employees
         SET full_name = ?, tc_no_encrypted = ?, tc_no_hash = ?, tc_no_masked = ?,
             birth_date = ?, hire_date = ?, termination_date = ?,
             salary_minor_encrypted = ?, salary_type = ?, currency = ?,
             updated_by = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ?`,
      )
        .bind(
          input.fullName,
          tcEncrypted,
          tcHash,
          tcMasked,
          input.birthDate,
          input.hireDate,
          input.terminationDate ?? null,
          salaryEncrypted,
          input.salaryType,
          input.currency,
          actor,
          nowIso,
          employeeId,
          tenantId,
        )
        .run();

  if (input.expectedUpdatedAt && Number(updateRes.meta?.changes ?? 0) === 0) {
    return c.json(
      {
        ok: false,
        error: {
          code: "CONFLICT",
          message: "Bu personel kaydı eşzamanlı olarak değiştirildi. Lütfen listeyi yenileyip tekrar deneyin.",
          retryable: false,
        },
      },
      409,
    );
  }

  const updated: HrEmployeeListItem = {
    id: employeeId,
    tenantId,
    fullName: input.fullName,
    tcNoMasked: tcMasked,
    birthDate: input.birthDate,
    hireDate: input.hireDate,
    terminationDate: input.terminationDate ?? null,
    salaryType: input.salaryType,
    currency: input.currency,
    salaryMasked: true,
    isActive: !input.terminationDate,
    createdAtIso: existing.created_at,
    updatedAtIso: nowIso,
  };
  return c.json({ ok: true, data: updated }, 200, { "Cache-Control": "no-store" });
});

/**
 * Delete an employee record (strictly tenant-isolated).
 */
app.delete("/internal/employees/:id", async (c) => {
  if (!c.env.DB) {
    return c.json(
      { ok: false, error: { code: "CONFIG_ERROR", message: "Veritabanı bağlantısı yok.", retryable: true } },
      503,
    );
  }
  await ensureHrSchema(c.env.DB);

  const tenantId = c.get("tenantId");
  const employeeId = c.req.param("id");
  const delRes = await c.env.DB.prepare(
    `DELETE FROM hr_employees WHERE id = ? AND tenant_id = ?`,
  )
    .bind(employeeId, tenantId)
    .run();

  if (Number(delRes.meta?.changes ?? 0) === 0) {
    return c.json(
      { ok: false, error: { code: "NOT_FOUND", message: "Silinecek personel kaydı bulunamadı.", retryable: false } },
      404,
    );
  }
  return c.json({ ok: true, data: { id: employeeId, deleted: true } }, 200, { "Cache-Control": "no-store" });
});

export default app;
