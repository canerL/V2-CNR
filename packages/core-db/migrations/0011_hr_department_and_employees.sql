-- Migration 0011: HR (İnsan Kaynakları) department permission + encrypted hr_employees table.
-- Safe for both fresh installations and upgrades from 0001..0010.

-- 1) Update user_department_permissions CHECK constraint to allow 'hr' while preserving all existing rows.
CREATE TABLE IF NOT EXISTS user_department_permissions_new (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_code TEXT NOT NULL CHECK (
    department_code IN ('overview', 'connect', 'channels', 'orders', 'products', 'warehouse', 'accounting', 'hr', 'users', 'settings')
  ),
  granted_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, user_id, department_code)
);

INSERT OR IGNORE INTO user_department_permissions_new (tenant_id, user_id, department_code, granted_by_user_id, created_at)
SELECT tenant_id, user_id, department_code, granted_by_user_id, created_at
FROM user_department_permissions;

DROP TABLE user_department_permissions;

ALTER TABLE user_department_permissions_new RENAME TO user_department_permissions;

-- Grant 'hr' department access to existing super_admin accounts without modifying staff permissions.
INSERT OR IGNORE INTO user_department_permissions (tenant_id, user_id, department_code)
SELECT tenant_id, id, 'hr'
FROM users
WHERE role = 'super_admin';

-- Enable 'hr' module on existing tenants carrying the default pre-0011 module JSON.
UPDATE tenants
SET enabled_modules_json = REPLACE(enabled_modules_json, '"accounting","users"', '"accounting","hr","users"')
WHERE enabled_modules_json NOT LIKE '%"hr"%'
  AND enabled_modules_json LIKE '%"accounting","users"%';

-- 2) Isolated HR employee registry table (KVKK: T.C. Kimlik No & salary stored AES-256-GCM encrypted).
CREATE TABLE IF NOT EXISTS hr_employees (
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
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employees_tenant_tc_hash
  ON hr_employees (tenant_id, tc_no_hash);

CREATE UNIQUE INDEX IF NOT EXISTS idx_hr_employees_tenant_idempotency
  ON hr_employees (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hr_employees_tenant_active
  ON hr_employees (tenant_id, termination_date, full_name);
