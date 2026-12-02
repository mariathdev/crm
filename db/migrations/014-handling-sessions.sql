CREATE TABLE crm.handling_sessions (
  workspace_id text NOT NULL,
  session_id bigint NOT NULL CHECK (session_id > 0),
  contact_id bigint NOT NULL,
  batch_id uuid NOT NULL,
  catalog_batch_id uuid NOT NULL,
  identity_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('sessoes-atendimento'::text) STORED,
  catalog_domain text GENERATED ALWAYS AS ('catalogo-funis'::text) STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  catalog_plan_sha256 bytea NOT NULL,
  history_plan_sha256 bytea NOT NULL,
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 100),
  batch_position integer NOT NULL CHECK (batch_position BETWEEN 1 AND batch_size),
  started_at_ms bigint NOT NULL CHECK (started_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  ended_at_ms bigint CHECK (ended_at_ms BETWEEN -8640000000000000 AND 8640000000000000),
  pipeline_id integer NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, session_id),
  UNIQUE (workspace_id, batch_id, batch_position),
  CONSTRAINT handling_session_shared_manifest CHECK (
    catalog_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.pipelines",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
    AND history_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.commercial-events",1,"' || pg_catalog.encode(catalog_plan_sha256, 'hex') || '",' || batch_size::text || ']', 'UTF8'))
  ),
  CONSTRAINT handling_session_lead_fk FOREIGN KEY (workspace_id, contact_id, source_manifest_sha256)
    REFERENCES crm.lead_pipeline_links (workspace_id, contact_id, source_manifest_sha256),
  CONSTRAINT handling_session_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, history_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT handling_session_catalog_batch_fk FOREIGN KEY (workspace_id, catalog_batch_id, catalog_domain, catalog_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT handling_session_identity_batch_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT handling_session_pipeline_fk FOREIGN KEY (workspace_id, pipeline_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog (workspace_id, id, batch_id)
);

CREATE INDEX handling_sessions_by_lead ON crm.handling_sessions (workspace_id, contact_id, started_at_ms, session_id);

ALTER TABLE crm.handling_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.handling_sessions FORCE ROW LEVEL SECURITY;

CREATE POLICY handling_sessions_select ON crm.handling_sessions FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY handling_sessions_insert ON crm.handling_sessions FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.handling_sessions TO crm_runtime, crm_backup;
GRANT INSERT ON crm.handling_sessions TO crm_runtime;
