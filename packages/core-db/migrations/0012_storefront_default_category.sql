-- Migration 0012: Per-storefront default category for passive draft product creation
ALTER TABLE storefront_connections ADD COLUMN default_category_id TEXT NOT NULL DEFAULT '';
