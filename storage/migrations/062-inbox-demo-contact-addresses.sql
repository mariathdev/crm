CREATE TABLE crm.inbox_demo_contact_addresses (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  lookup_key_id text NOT NULL CHECK (lookup_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  address_digest bytea NOT NULL CHECK (pg_catalog.octet_length(address_digest) = 32),
  originated_in_postgres boolean NOT NULL,
  pipeline_ordinal integer CHECK (pipeline_ordinal > 0),
  catalog_revision bigint,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 8192),
  PRIMARY KEY (workspace_id, contact_id),
  UNIQUE (workspace_id, lookup_key_id, address_digest),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id),
  CONSTRAINT inbox_demo_contact_catalog_fk FOREIGN KEY (workspace_id, pipeline_ordinal, catalog_revision)
    REFERENCES crm.pipeline_stage_history (workspace_id, pipeline_id, revision),
  CHECK (originated_in_postgres = (pipeline_ordinal IS NOT NULL)),
  CHECK (pipeline_ordinal IS NOT NULL OR catalog_revision IS NULL)
);
ALTER TABLE crm.inbox_demo_contact_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_demo_contact_addresses FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_demo_contact_addresses_read ON crm.inbox_demo_contact_addresses FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_demo_contact_addresses_index ON crm.inbox_demo_contact_addresses FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_demo_contact_addresses TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_demo_contact_addresses TO crm_runtime;

ALTER TABLE crm.messages ADD COLUMN inbox_inbound_id bigint;
ALTER TABLE crm.messages ADD CONSTRAINT inbox_native_message_marker
  CHECK (inbox_inbound_id IS NULL OR (inbox_inbound_id = id AND direction = 'in'));
ALTER TABLE crm.messages ADD CONSTRAINT inbox_native_message_contact
  UNIQUE (workspace_id, inbox_inbound_id, contact_id);

CREATE TABLE crm.inbox_postgres_inbound (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  message_id bigint NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 1024),
  PRIMARY KEY (workspace_id, message_id),
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id),
  CONSTRAINT inbox_native_inbound_message_fk FOREIGN KEY (workspace_id, message_id, contact_id)
    REFERENCES crm.messages (workspace_id, inbox_inbound_id, contact_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX inbox_postgres_inbound_by_contact ON crm.inbox_postgres_inbound (workspace_id, contact_id, message_id);
ALTER TABLE crm.messages ADD CONSTRAINT inbox_native_message_inbound_fk
  FOREIGN KEY (workspace_id, inbox_inbound_id) REFERENCES crm.inbox_postgres_inbound (workspace_id, message_id)
  DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.inbox_postgres_inbound ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_postgres_inbound FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_postgres_inbound_read ON crm.inbox_postgres_inbound FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_postgres_inbound_write ON crm.inbox_postgres_inbound FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_postgres_inbound TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_postgres_inbound TO crm_runtime;

ALTER TABLE crm.inbox_contact_stage_moves DROP CONSTRAINT inbox_contact_stage_moves_workspace_id_contact_id_fkey;
ALTER TABLE crm.inbox_contact_stage_moves ADD CONSTRAINT inbox_stage_move_contact_fk
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id);
