ALTER TABLE crm.inbox_contact_addresses
  ADD CONSTRAINT inbox_contact_native_sale_anchor UNIQUE (workspace_id, contact_id, originated_in_postgres);

ALTER TABLE crm.inbox_contact_stage_moves
  ADD COLUMN first_sale_id uuid,
  ADD CONSTRAINT inbox_stage_first_sale_anchor UNIQUE (workspace_id, contact_id, pipeline_ordinal, revision, first_sale_id);

CREATE TABLE crm.inbox_contact_first_sales (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL CHECK (contact_id > 0),
  pipeline_ordinal integer NOT NULL CHECK (pipeline_ordinal > 0),
  stage_revision bigint NOT NULL CHECK (stage_revision BETWEEN 1 AND 9007199254740991),
  sale_id uuid NOT NULL,
  originated_in_postgres boolean GENERATED ALWAYS AS (true) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 262144),
  PRIMARY KEY (workspace_id, contact_id, pipeline_ordinal),
  UNIQUE (workspace_id, sale_id),
  CONSTRAINT inbox_first_sale_stage_anchor UNIQUE (workspace_id, contact_id, pipeline_ordinal, stage_revision, sale_id),
  CONSTRAINT inbox_first_sale_native_contact_fk FOREIGN KEY (workspace_id, contact_id, originated_in_postgres)
    REFERENCES crm.inbox_contact_addresses (workspace_id, contact_id, originated_in_postgres),
  CONSTRAINT inbox_first_sale_stage_fk FOREIGN KEY (workspace_id, contact_id, pipeline_ordinal, stage_revision, sale_id)
    REFERENCES crm.inbox_contact_stage_moves (workspace_id, contact_id, pipeline_ordinal, revision, first_sale_id)
    DEFERRABLE INITIALLY DEFERRED
);

ALTER TABLE crm.inbox_contact_stage_moves
  ADD CONSTRAINT inbox_stage_first_sale_fk FOREIGN KEY (workspace_id, contact_id, pipeline_ordinal, revision, first_sale_id)
  REFERENCES crm.inbox_contact_first_sales (workspace_id, contact_id, pipeline_ordinal, stage_revision, sale_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX inbox_stage_moves_by_pipeline ON crm.inbox_contact_stage_moves (workspace_id, contact_id, pipeline_ordinal, revision);

ALTER TABLE crm.inbox_contact_first_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_contact_first_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_first_sales_read ON crm.inbox_contact_first_sales FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_first_sales_insert ON crm.inbox_contact_first_sales FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_contact_first_sales TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_contact_first_sales TO crm_runtime;
