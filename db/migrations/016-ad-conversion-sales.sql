ALTER TABLE crm.ad_conversion_configs ADD CONSTRAINT ad_config_sale_scope_key
  UNIQUE (workspace_id, batch_id, source_present, source_manifest_sha256, history_plan_sha256, ad_plan_sha256);

ALTER TABLE crm.commercial_events ADD CONSTRAINT commercial_event_gain_key
  UNIQUE (workspace_id, event_id, source_manifest_sha256, history_plan_sha256, contact_id, pipeline_id, occurred_at_ms, conversion);

CREATE TABLE crm.ad_conversion_sales (
  workspace_id text NOT NULL,
  sale_ordinal integer NOT NULL CHECK (sale_ordinal > 0),
  batch_id uuid NOT NULL,
  config_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('vendas-conversoes'::text) STORED,
  source_present boolean GENERATED ALWAYS AS (true) STORED,
  conversion boolean GENERATED ALWAYS AS (true) STORED,
  source_manifest_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  ad_plan_sha256 bytea NOT NULL,
  sales_plan_sha256 bytea NOT NULL,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  requires_review boolean NOT NULL,
  event_id bigint,
  event_contact_id bigint,
  event_pipeline_id integer,
  event_at_ms bigint,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, sale_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  CHECK (sale_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK (requires_review = (event_id IS NULL)),
  CHECK ((event_id IS NULL) = (event_contact_id IS NULL) AND (event_id IS NULL) = (event_pipeline_id IS NULL)
    AND (event_id IS NULL) = (event_at_ms IS NULL)),
  CONSTRAINT ad_sale_shared_manifest CHECK (
    sales_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.ad-sales",1,"' || pg_catalog.encode(ad_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT ad_sale_config_fk FOREIGN KEY (workspace_id, config_batch_id, source_present, source_manifest_sha256, history_plan_sha256, ad_plan_sha256)
    REFERENCES crm.ad_conversion_configs (workspace_id, batch_id, source_present, source_manifest_sha256, history_plan_sha256, ad_plan_sha256),
  CONSTRAINT ad_sale_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, sales_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT ad_sale_gain_fk FOREIGN KEY (workspace_id, event_id, source_manifest_sha256, history_plan_sha256,
      event_contact_id, event_pipeline_id, event_at_ms, conversion)
    REFERENCES crm.commercial_events (workspace_id, event_id, source_manifest_sha256, history_plan_sha256, contact_id, pipeline_id, occurred_at_ms, conversion)
);

CREATE UNIQUE INDEX ad_sale_unique_linked_position ON crm.ad_conversion_sales (workspace_id, event_contact_id, event_pipeline_id)
  WHERE event_id IS NOT NULL;

ALTER TABLE crm.ad_conversion_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_sales FORCE ROW LEVEL SECURITY;

CREATE POLICY ad_sales_select ON crm.ad_conversion_sales FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_sales_insert ON crm.ad_conversion_sales FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ad_conversion_sales TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ad_conversion_sales TO crm_runtime;
