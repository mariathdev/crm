CREATE TABLE crm.email_mailboxes (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  email_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  visibility text NOT NULL CHECK (visibility IN ('private', 'shared')),
  lifecycle text NOT NULL CHECK (lifecycle IN ('active', 'archived')),
  verification text NOT NULL CHECK (verification IN ('verified', 'unverified', 'unrecorded')),
  owner_state text NOT NULL CHECK (owner_state IN ('active', 'inactive')),
  connection_kind text NOT NULL CHECK (connection_kind IN ('imap_smtp', 'native')),
  native_grant text NOT NULL CHECK (native_grant IN ('none', 'awaiting_verification', 'removed')),
  synchronization_paused boolean NOT NULL DEFAULT true CHECK (synchronization_paused),
  send_paused boolean NOT NULL DEFAULT true CHECK (send_paused),
  native_activation_paused boolean NOT NULL DEFAULT true CHECK (native_activation_paused),
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('caixas-email'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 6 AND 229380),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK ((connection_kind = 'imap_smtp' AND native_grant = 'none')
    OR (connection_kind = 'native' AND ((lifecycle = 'active' AND native_grant = 'awaiting_verification')
      OR (lifecycle = 'archived' AND native_grant = 'removed')))),
  CONSTRAINT email_mailbox_plan_check CHECK (
    email_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
      '["follow-leadz.crm.email",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))
  ),
  CONSTRAINT email_mailbox_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT email_mailbox_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, email_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.email_mailboxes ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_mailboxes FORCE ROW LEVEL SECURITY;

CREATE POLICY email_mailbox_select ON crm.email_mailboxes FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_mailbox_insert ON crm.email_mailboxes FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.email_mailboxes TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_mailboxes TO crm_runtime;
