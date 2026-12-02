ALTER TABLE crm.ad_conversion_sales ADD CONSTRAINT ad_sale_delivery_scope_key
  UNIQUE (workspace_id, sale_ordinal, config_batch_id, sales_plan_sha256);

CREATE TABLE crm.ad_delivery_import_keys (
  workspace_id text PRIMARY KEY,
  config_batch_id uuid NOT NULL,
  source_present boolean GENERATED ALWAYS AS (true) STORED,
  identity_key_id text NOT NULL CHECK (identity_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  verification_tag bytea NOT NULL CHECK (pg_catalog.octet_length(verification_tag) = 32),
  UNIQUE (workspace_id, config_batch_id, identity_key_id),
  CONSTRAINT ad_delivery_identity_config_fk FOREIGN KEY (workspace_id, config_batch_id, source_present)
    REFERENCES crm.ad_conversion_configs (workspace_id, batch_id, source_present)
);

CREATE TABLE crm.ad_conversion_deliveries (
  workspace_id text NOT NULL,
  delivery_ordinal integer NOT NULL CHECK (delivery_ordinal > 0),
  batch_id uuid NOT NULL,
  config_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('entregas-conversoes'::text) STORED,
  source_present boolean GENERATED ALWAYS AS (true) STORED,
  source_manifest_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  ad_plan_sha256 bytea NOT NULL,
  sales_plan_sha256 bytea NOT NULL,
  deliveries_plan_sha256 bytea NOT NULL,
  sales_batch_size integer NOT NULL CHECK (sales_batch_size BETWEEN 1 AND 100),
  batch_number integer NOT NULL CHECK (batch_number > 0),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  sale_ordinal integer,
  connection_id integer,
  identity_key_id text NOT NULL,
  event_key_digest bytea NOT NULL CHECK (pg_catalog.octet_length(event_key_digest) = 32),
  original_status text NOT NULL CHECK (original_status IN ('pending', 'sending', 'sent', 'blocked', 'failed', 'uncertain', 'cancelled')),
  resume_status text GENERATED ALWAYS AS (CASE WHEN original_status = 'sending' THEN 'uncertain' ELSE original_status END) STORED,
  dispatch text NOT NULL,
  requires_review boolean NOT NULL,
  dispatch_paused boolean NOT NULL DEFAULT true CHECK (dispatch_paused),
  attempts bigint NOT NULL CHECK (attempts >= 0),
  next_attempt_at_ms bigint CHECK (next_attempt_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  last_attempt_at_ms bigint CHECK (last_attempt_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, delivery_ordinal),
  UNIQUE (workspace_id, batch_id, batch_position),
  UNIQUE (workspace_id, sale_ordinal),
  CONSTRAINT ad_delivery_event_identity_key UNIQUE (workspace_id, event_key_digest),
  CHECK (delivery_ordinal = (batch_number - 1)::bigint * batch_size + batch_position),
  CHECK (CASE
    WHEN original_status IN ('sent', 'cancelled') THEN dispatch = 'terminal'
    WHEN original_status IN ('sending', 'uncertain') THEN dispatch = 'requires_reconciliation'
    WHEN original_status = 'pending' THEN dispatch = 'requires_operator'
      OR (dispatch = 'pending_requires_release' AND NOT requires_review AND sale_ordinal IS NOT NULL AND connection_id IS NOT NULL)
    ELSE dispatch = 'requires_operator' END),
  CONSTRAINT ad_delivery_shared_manifest CHECK (
    sales_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.ad-sales",1,"' || pg_catalog.encode(ad_plan_sha256, 'hex') || '",' || sales_batch_size::text || ']', 'UTF8'))
    AND deliveries_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.ad-deliveries",1,"' || pg_catalog.encode(sales_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT ad_delivery_config_fk FOREIGN KEY (workspace_id, config_batch_id, source_present, source_manifest_sha256, history_plan_sha256, ad_plan_sha256)
    REFERENCES crm.ad_conversion_configs (workspace_id, batch_id, source_present, source_manifest_sha256, history_plan_sha256, ad_plan_sha256),
  CONSTRAINT ad_delivery_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, deliveries_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT ad_delivery_sale_fk FOREIGN KEY (workspace_id, sale_ordinal, config_batch_id, sales_plan_sha256)
    REFERENCES crm.ad_conversion_sales (workspace_id, sale_ordinal, config_batch_id, sales_plan_sha256),
  CONSTRAINT ad_delivery_connection_fk FOREIGN KEY (workspace_id, config_batch_id, connection_id)
    REFERENCES crm.ad_conversion_connections (workspace_id, config_batch_id, id),
  CONSTRAINT ad_delivery_identity_fk FOREIGN KEY (workspace_id, config_batch_id, identity_key_id)
    REFERENCES crm.ad_delivery_import_keys (workspace_id, config_batch_id, identity_key_id)
);

ALTER TABLE crm.ad_delivery_import_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_delivery_import_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_deliveries FORCE ROW LEVEL SECURITY;

CREATE POLICY ad_delivery_keys_select ON crm.ad_delivery_import_keys FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_delivery_keys_insert ON crm.ad_delivery_import_keys FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_deliveries_select ON crm.ad_conversion_deliveries FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_deliveries_insert ON crm.ad_conversion_deliveries FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ad_delivery_import_keys, crm.ad_conversion_deliveries TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ad_delivery_import_keys, crm.ad_conversion_deliveries TO crm_runtime;
