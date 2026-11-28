CREATE TABLE crm.lead_pipeline_links (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL CHECK (contact_id > 0),
  batch_id uuid NOT NULL,
  contact_batch_id uuid NOT NULL,
  catalog_batch_id uuid NOT NULL,
  domain text GENERATED ALWAYS AS ('leads-funil'::text) STORED,
  contact_domain text GENERATED ALWAYS AS ('contatos'::text) STORED,
  catalog_domain text GENERATED ALWAYS AS ('catalogo-funis'::text) STORED,
  manifest_sha256 bytea NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  inbox_batch_size integer NOT NULL CHECK (inbox_batch_size BETWEEN 1 AND 100),
  inbox_plan_sha256 bytea NOT NULL,
  catalog_plan_sha256 bytea NOT NULL,
  pipeline_id integer NOT NULL,
  stage_id integer NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) > 0),
  PRIMARY KEY (workspace_id, contact_id),
  -- Keep the persisted dependencies bound to the versioned digests of a single source manifest.
  CONSTRAINT lead_link_shared_manifest CHECK (
    inbox_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.inbox-batches",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '",' || inbox_batch_size::text || ']', 'UTF8'))
    AND catalog_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.pipelines",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
    AND manifest_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.lead-links",1,"' || pg_catalog.encode(inbox_plan_sha256, 'hex') || '","'
      || pg_catalog.encode(catalog_plan_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT lead_link_contact_fk FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id),
  CONSTRAINT lead_link_manifest_fk FOREIGN KEY (workspace_id, batch_id, domain, manifest_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT lead_link_contact_manifest_fk FOREIGN KEY (workspace_id, contact_batch_id, contact_domain, inbox_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT lead_link_catalog_manifest_fk FOREIGN KEY (workspace_id, catalog_batch_id, catalog_domain, catalog_plan_sha256)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256),
  CONSTRAINT lead_link_stage_catalog_fk FOREIGN KEY (workspace_id, pipeline_id, stage_id, catalog_batch_id)
    REFERENCES crm.pipeline_catalog_stages (workspace_id, pipeline_id, id, batch_id)
);

CREATE INDEX lead_links_by_batch ON crm.lead_pipeline_links (workspace_id, batch_id, contact_id);

ALTER TABLE crm.lead_pipeline_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.lead_pipeline_links FORCE ROW LEVEL SECURITY;

CREATE POLICY lead_pipeline_links_select ON crm.lead_pipeline_links FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY lead_pipeline_links_insert ON crm.lead_pipeline_links FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.lead_pipeline_links TO crm_runtime, crm_backup;
GRANT INSERT ON crm.lead_pipeline_links TO crm_runtime;
