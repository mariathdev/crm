CREATE TABLE crm.ad_conversion_intents (
  workspace_id text NOT NULL,
  sale_id uuid NOT NULL,
  sale_anchor uuid GENERATED ALWAYS AS (sale_id) STORED,
  contact_id bigint NOT NULL,
  pipeline_ordinal integer NOT NULL,
  stage_revision bigint NOT NULL,
  provider text CHECK (provider IN ('meta', 'google')),
  state text NOT NULL CHECK (state IN ('queued', 'blocked')),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 131072),
  PRIMARY KEY (workspace_id, sale_id),
  FOREIGN KEY (workspace_id, contact_id, pipeline_ordinal, stage_revision, sale_id)
    REFERENCES crm.inbox_contact_first_sales (workspace_id, contact_id, pipeline_ordinal, stage_revision, sale_id),
  CHECK (state <> 'queued' OR provider IS NOT NULL)
);

ALTER TABLE crm.inbox_contact_first_sales ADD COLUMN conversion_sale_id uuid,
  ADD CONSTRAINT first_sale_conversion_identity CHECK (conversion_sale_id IS NULL OR conversion_sale_id=sale_id),
  ADD CONSTRAINT first_sale_conversion_anchor UNIQUE (workspace_id,sale_id,conversion_sale_id),
  ADD CONSTRAINT first_sale_conversion_proof FOREIGN KEY (workspace_id,conversion_sale_id)
    REFERENCES crm.ad_conversion_intents (workspace_id,sale_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.ad_conversion_intents ADD CONSTRAINT ad_conversion_sale_proof
  FOREIGN KEY (workspace_id,sale_id,sale_anchor) REFERENCES crm.inbox_contact_first_sales (workspace_id,sale_id,conversion_sale_id)
  DEFERRABLE INITIALLY DEFERRED;

CREATE INDEX ad_conversion_intents_by_contact ON crm.ad_conversion_intents (workspace_id, contact_id, stage_revision, sale_id);
ALTER TABLE crm.ad_conversion_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY ad_conversion_intents_read ON crm.ad_conversion_intents FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_conversion_intents_enqueue ON crm.ad_conversion_intents FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.ad_conversion_intents TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ad_conversion_intents TO crm_runtime;
