ALTER TABLE crm.commercial_touches ADD CONSTRAINT commercial_touch_source_key
  UNIQUE (workspace_id, contact_id, source_manifest_sha256, touch_id);

CREATE TABLE crm.commercial_events (
  workspace_id text NOT NULL,
  event_id bigint NOT NULL CHECK (event_id > 0),
  contact_id bigint NOT NULL,
  batch_id uuid NOT NULL,
  catalog_batch_id uuid NOT NULL,
  identity_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('eventos-comerciais'::text) STORED,
  catalog_domain text GENERATED ALWAYS AS ('catalogo-funis'::text) STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  catalog_plan_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  occurred_at_ms bigint NOT NULL CHECK (occurred_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  pipeline_id integer NOT NULL,
  previous_pipeline_id integer,
  from_stage_pipeline_id integer,
  from_stage_id integer,
  to_stage_id integer,
  touch_id bigint,
  canonical_touch_id bigint,
  conversion boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, event_id),
  UNIQUE (workspace_id, batch_id, batch_position),
  CHECK (touch_id IS NULL OR canonical_touch_id IS NULL),
  CHECK ((from_stage_pipeline_id IS NULL) = (from_stage_id IS NULL)),
  CHECK (from_stage_pipeline_id IS NULL OR from_stage_pipeline_id = pipeline_id
    OR from_stage_pipeline_id = COALESCE(previous_pipeline_id, pipeline_id)),
  CONSTRAINT commercial_event_shared_manifest CHECK (
    catalog_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.pipelines",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
    AND history_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.commercial-events",1,"' || pg_catalog.encode(catalog_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT commercial_event_lead_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256),
  CONSTRAINT commercial_event_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, history_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT commercial_event_catalog_batch_fk FOREIGN KEY (workspace_id, catalog_batch_id, catalog_domain, catalog_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT commercial_event_identity_batch_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT commercial_event_pipeline_fk FOREIGN KEY (workspace_id, pipeline_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog (workspace_id, id, batch_id),
  CONSTRAINT commercial_event_previous_pipeline_fk FOREIGN KEY (workspace_id, previous_pipeline_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog (workspace_id, id, batch_id),
  CONSTRAINT commercial_event_from_stage_fk FOREIGN KEY (workspace_id, from_stage_pipeline_id, from_stage_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog_stages (workspace_id, pipeline_id, id, batch_id),
  CONSTRAINT commercial_event_to_stage_fk FOREIGN KEY (workspace_id, pipeline_id, to_stage_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog_stages (workspace_id, pipeline_id, id, batch_id),
  CONSTRAINT commercial_event_touch_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256, touch_id)
    REFERENCES crm.commercial_touches (workspace_id, contact_id, source_manifest_sha256, touch_id),
  CONSTRAINT commercial_event_canonical_touch_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256, canonical_touch_id)
    REFERENCES crm.commercial_touches (workspace_id, contact_id, source_manifest_sha256, touch_id)
);

CREATE INDEX commercial_events_by_lead ON crm.commercial_events (workspace_id, contact_id, occurred_at_ms, event_id);
CREATE INDEX commercial_event_conversion_cursor ON crm.commercial_events (workspace_id, event_id) WHERE conversion;

ALTER TABLE crm.commercial_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.commercial_events FORCE ROW LEVEL SECURITY;

CREATE POLICY commercial_events_select ON crm.commercial_events FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY commercial_events_insert ON crm.commercial_events FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.commercial_events TO crm_runtime, crm_backup;
GRANT INSERT ON crm.commercial_events TO crm_runtime;
