let hrSchemaVerified = false;

export async function ensureHrSchema(db: D1Database): Promise<void> {
  if (hrSchemaVerified) return;
  await db.batch([
    db.prepare(
      `CREATE TABLE IF NOT EXISTS hr_employees (
         id TEXT PRIMARY KEY,
         tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
         full_name TEXT NOT NULL,
         tc_no_encrypted TEXT NOT NULL,
         tc_no_hash TEXT NOT NULL,
         tc_no_masked TEXT NOT NULL,
         birth_date TEXT NOT NULL,
         hire_date TEXT NOT NULL,
         termination_date TEXT,
         salary_minor_encrypted TEXT NOT NULL,
         salary_type TEXT NOT NULL CHECK (salary_type IN ('net', 'gross')),
         currency TEXT NOT NULL DEFAULT 'TRY',
         idempotency_key TEXT,
         created_by TEXT NOT NULL,
         updated_by TEXT NOT NULL,
         created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
         updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       )`,
    ),
    db.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employees_tenant_tc_hash
       ON hr_employees (tenant_id, tc_no_hash)`,
    ),
    db.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employees_tenant_idempotency
       ON hr_employees (tenant_id, idempotency_key)
       WHERE idempotency_key IS NOT NULL`,
    ),
    db.prepare(
      `CREATE INDEX IF NOT EXISTS idx_hr_employees_tenant_active
       ON hr_employees (tenant_id, termination_date, full_name)`,
    ),
  ]);
  hrSchemaVerified = true;
}

export function resetHrSchemaCacheForTests(): void {
  hrSchemaVerified = false;
}
