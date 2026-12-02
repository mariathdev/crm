CREATE TABLE crm.saved_reply_archive_roots (
  workspace_id text PRIMARY KEY,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256)=32),
  plan_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(plan_sha256)=32),
  identity_batch_id uuid NOT NULL,
  expected_count integer NOT NULL CHECK (expected_count>=0),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  UNIQUE (workspace_id, source_manifest_sha256, plan_sha256),
  CHECK (plan_sha256=pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.saved-replies",1,"' || pg_catalog.encode(source_manifest_sha256,'hex') || '"]','UTF8'))),
  CONSTRAINT saved_reply_archive_identity_fk FOREIGN KEY
    (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256, identity_batch_number, transform_version)
    REFERENCES crm.import_batches (workspace_id,batch_id,domain,manifest_sha256,batch_number,transform_version)
);

CREATE TABLE crm.saved_reply_archives (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL,
  plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal>0),
  id bigint NOT NULL CHECK (id>0),
  batch_id uuid NOT NULL,
  has_attachment boolean NOT NULL,
  domain text GENERATED ALWAYS AS ('mensagens-salvas'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 131072),
  PRIMARY KEY (workspace_id,id),
  UNIQUE (workspace_id,source_manifest_sha256,ordinal),
  UNIQUE (workspace_id,batch_id),
  UNIQUE (workspace_id,id,has_attachment),
  CONSTRAINT saved_reply_archive_root_fk FOREIGN KEY (workspace_id,source_manifest_sha256,plan_sha256)
    REFERENCES crm.saved_reply_archive_roots (workspace_id,source_manifest_sha256,plan_sha256),
  CONSTRAINT saved_reply_archive_checkpoint_fk FOREIGN KEY
    (workspace_id,batch_id,domain,plan_sha256,ordinal,transform_version)
    REFERENCES crm.import_batches (workspace_id,batch_id,domain,manifest_sha256,batch_number,transform_version)
);

CREATE TABLE crm.saved_reply_archive_attachments (
  workspace_id text NOT NULL,
  reply_id bigint NOT NULL,
  has_attachment boolean GENERATED ALWAYS AS (true) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version=1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce)=12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag)=16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 25165824),
  PRIMARY KEY (workspace_id,reply_id),
  CONSTRAINT saved_reply_archive_attachment_parent_fk FOREIGN KEY (workspace_id,reply_id,has_attachment)
    REFERENCES crm.saved_reply_archives (workspace_id,id,has_attachment)
);

ALTER TABLE crm.saved_reply_archives ADD COLUMN attachment_reply_id bigint
  GENERATED ALWAYS AS (CASE WHEN has_attachment THEN id END) STORED;
ALTER TABLE crm.saved_reply_archives ADD CONSTRAINT saved_reply_archive_requires_attachment_fk
  FOREIGN KEY (workspace_id,attachment_reply_id) REFERENCES crm.saved_reply_archive_attachments (workspace_id,reply_id)
  DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE crm.saved_reply_archive_roots ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.saved_reply_archive_roots FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.saved_reply_archives ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.saved_reply_archives FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.saved_reply_archive_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.saved_reply_archive_attachments FORCE ROW LEVEL SECURITY;
CREATE POLICY saved_reply_archive_roots_workspace ON crm.saved_reply_archive_roots TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY saved_reply_archives_workspace ON crm.saved_reply_archives TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
CREATE POLICY saved_reply_archive_attachments_workspace ON crm.saved_reply_archive_attachments TO crm_runtime
  USING (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''))
  WITH CHECK (workspace_id=NULLIF(pg_catalog.current_setting('crm.workspace_id',true),''));
GRANT SELECT ON crm.saved_reply_archive_roots, crm.saved_reply_archives, crm.saved_reply_archive_attachments TO crm_runtime, crm_backup;
GRANT INSERT ON crm.saved_reply_archive_roots, crm.saved_reply_archives, crm.saved_reply_archive_attachments TO crm_runtime;
