-- Migration 0009: Multi-tenant SaaS licensing, module gating, and platform administrator support

ALTER TABLE tenants ADD COLUMN plan_code TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE tenants ADD COLUMN license_expires_at TEXT;
ALTER TABLE tenants ADD COLUMN max_users INTEGER NOT NULL DEFAULT 10;
ALTER TABLE tenants ADD COLUMN enabled_modules_json TEXT NOT NULL DEFAULT '["overview","connect","channels","orders","products","warehouse","accounting","users","settings"]';
ALTER TABLE tenants ADD COLUMN notes TEXT;

ALTER TABLE users ADD COLUMN is_platform_admin INTEGER NOT NULL DEFAULT 0;
