CREATE TABLE IF NOT EXISTS tsoft_rest_tokens (
  tenant_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  token_encrypted TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  obtained_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (tenant_id, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_tsoft_rest_tokens_tenant_expires
  ON tsoft_rest_tokens (tenant_id, expires_at);
