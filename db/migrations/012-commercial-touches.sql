ALTER TABLE crm.lead_pipeline_links ADD CONSTRAINT lead_link_source_key
  UNIQUE (workspace_id, contact_id, source_manifest_sha256);

CREATE TABLE crm.commercial_touches (
  workspace_id text NOT NULL,
  touch_id bigint NOT NULL CHECK (touch_id > 0),
  contact_id bigint NOT NULL,
  batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('toques-comerciais'::text) STORED,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  catalog_plan_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  occurred_at_ms bigint NOT NULL CHECK (occurred_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, touch_id),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT commercial_touch_shared_manifest CHECK (
    catalog_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.pipelines",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
    AND history_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.commercial-events",1,"' || pg_catalog.encode(catalog_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT commercial_touch_lead_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256),
  CONSTRAINT commercial_touch_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, history_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256)
);

CREATE INDEX commercial_touches_by_lead ON crm.commercial_touches (workspace_id, contact_id, occurred_at_ms, touch_id);

ALTER TABLE crm.commercial_touches ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.commercial_touches FORCE ROW LEVEL SECURITY;

CREATE POLICY commercial_touches_select ON crm.commercial_touches FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY commercial_touches_insert ON crm.commercial_touches FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.commercial_touches TO crm_runtime, crm_backup;
GRANT INSERT ON crm.commercial_touches TO crm_runtime;
