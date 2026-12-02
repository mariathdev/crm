CREATE TABLE crm.inbox_contact_label_history (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 4194304),
  PRIMARY KEY (workspace_id, contact_id, revision),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_display (workspace_id, contact_id)
);
ALTER TABLE crm.inbox_contact_label_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_label_history FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_contact_label_history_read ON crm.inbox_contact_label_history FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_contact_label_history_append ON crm.inbox_contact_label_history FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_contact_label_history TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_label_history TO crm_runtime;
