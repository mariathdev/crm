CREATE TABLE crm.inbox_contact_display (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4194304),
  PRIMARY KEY (workspace_id, contact_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id)
    DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE crm.inbox_contact_display ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_display FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_display_read ON crm.inbox_contact_display FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_display_import ON crm.inbox_contact_display FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_contact_display TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_display TO crm_runtime;
