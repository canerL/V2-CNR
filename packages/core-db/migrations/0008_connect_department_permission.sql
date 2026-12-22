-- Migration 0008: Allow 'connect' department_code in user_department_permissions CHECK constraint.

CREATE TABLE IF NOT EXISTS user_department_permissions_new (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_code TEXT NOT NULL CHECK (
    department_code IN ('overview', 'connect', 'channels', 'orders', 'products', 'warehouse', 'accounting', 'users', 'settings')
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
