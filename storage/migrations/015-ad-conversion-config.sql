CREATE TABLE crm.ad_conversion_configs (
  workspace_id text PRIMARY KEY,
  batch_id uuid NOT NULL,
  catalog_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('config-conversoes'::text) STORED,
  catalog_domain text GENERATED ALWAYS AS ('catalogo-funis'::text) STORED,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  catalog_plan_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  ad_plan_sha256 bytea NOT NULL,
  history_batch_size integer NOT NULL CHECK (history_batch_size BETWEEN 1 AND 100),
  source_present boolean NOT NULL,
  dispatch_paused boolean NOT NULL DEFAULT true CHECK (dispatch_paused),
  cursor_event_id bigint CHECK (cursor_event_id >= 0),
  maximum_event_id bigint CHECK (maximum_event_id >= 0),
  source_enabled boolean,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  UNIQUE (workspace_id, batch_id, source_present),
  CHECK (source_present = (maximum_event_id IS NOT NULL)),
  CHECK (source_present OR (cursor_event_id IS NULL AND source_enabled IS NULL)),
  CONSTRAINT ad_config_shared_manifest CHECK (
    catalog_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.pipelines",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
    AND history_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.commercial-events",1,"' || pg_catalog.encode(catalog_plan_sha256, 'hex') || '",' || history_batch_size::text || ']', 'UTF8'))
    AND ad_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.ad-conversions",1,"' || pg_catalog.encode(history_plan_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT ad_config_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, ad_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT ad_config_catalog_batch_fk FOREIGN KEY (workspace_id, catalog_batch_id, catalog_domain, catalog_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256)
);

CREATE TABLE crm.ad_conversion_connections (
  workspace_id text NOT NULL,
  id integer NOT NULL CHECK (id > 0),
  config_batch_id uuid NOT NULL,
  source_present boolean GENERATED ALWAYS AS (true) STORED,
  active_after_event_id bigint NOT NULL CHECK (active_after_event_id >= 0),
  enabled boolean NOT NULL,
  archived boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, config_batch_id, id),
  CONSTRAINT ad_connection_config_fk FOREIGN KEY (workspace_id, config_batch_id, source_present)
    REFERENCES crm.ad_conversion_configs (workspace_id, batch_id, source_present)
);

CREATE TABLE crm.ad_conversion_rules (
  workspace_id text NOT NULL,
  id integer NOT NULL CHECK (id > 0),
  config_batch_id uuid NOT NULL,
  connection_id integer NOT NULL,
  priority bigint NOT NULL CHECK (priority >= 0),
  enabled boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, id),
  CONSTRAINT ad_rule_connection_fk FOREIGN KEY (workspace_id, config_batch_id, connection_id)
    REFERENCES crm.ad_conversion_connections (workspace_id, config_batch_id, id)
);

ALTER TABLE crm.ad_conversion_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_configs FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_connections FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_rules FORCE ROW LEVEL SECURITY;

CREATE POLICY ad_configs_select ON crm.ad_conversion_configs FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_configs_insert ON crm.ad_conversion_configs FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_connections_select ON crm.ad_conversion_connections FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_connections_insert ON crm.ad_conversion_connections FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_rules_select ON crm.ad_conversion_rules FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_rules_insert ON crm.ad_conversion_rules FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.ad_conversion_configs, crm.ad_conversion_connections, crm.ad_conversion_rules TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ad_conversion_configs, crm.ad_conversion_connections, crm.ad_conversion_rules TO crm_runtime;
