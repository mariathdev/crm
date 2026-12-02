ALTER TABLE crm.email_messages
  ADD COLUMN archive_sha256 bytea GENERATED ALWAYS AS (pg_catalog.sha256(pg_catalog.decode(
    identity_batch_id::text || '|' || mailbox_ordinal::text || '|' || mailbox_batch_id::text || '|' ||
    mailbox_connection_kind || '|' || mailbox_key_id || '|' || mailbox_envelope_version::text || '|' ||
    pg_catalog.encode(mailbox_archive_sha256, 'hex') || '|' || direction || '|' || delivery || '|' || content || '|' ||
    sent_copy || '|' || origin || '|' || author_state || '|' || lead_state || '|' || reply_state || '|' || remote_state || '|' ||
    attachment_count::text || '|' || attachment_state || '|' || CASE WHEN delivery_paused THEN '1|' ELSE '0|' END, 'escape')
    || nonce || tag || ciphertext)) STORED,
  ADD CONSTRAINT email_message_archive_coordinate_key UNIQUE (
    workspace_id, source_manifest_sha256, email_plan_sha256, identity_batch_id, ordinal, batch_id, mailbox_ordinal,
    attachment_count, attachment_state, key_id, envelope_version, archive_sha256);

CREATE TABLE crm.email_attachments (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  email_plan_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  batch_id uuid NOT NULL,
  message_ordinal integer NOT NULL CHECK (message_ordinal > 0),
  message_batch_id uuid NOT NULL,
  mailbox_ordinal integer NOT NULL,
  message_attachment_count integer NOT NULL CHECK (message_attachment_count > 0),
  message_attachment_state text NOT NULL,
  message_key_id text NOT NULL,
  message_envelope_version smallint NOT NULL,
  message_archive_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(message_archive_sha256) = 32),
  part_number integer NOT NULL CHECK (part_number BETWEEN 1 AND message_attachment_count),
  delivery_paused boolean NOT NULL DEFAULT true CHECK (delivery_paused),
  publication_paused boolean NOT NULL DEFAULT true CHECK (publication_paused),
  domain text GENERATED ALWAYS AS ('anexos-email'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 6 AND 10489860),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  UNIQUE (workspace_id, source_manifest_sha256, message_ordinal, part_number),
  CONSTRAINT email_attachment_message_fk FOREIGN KEY (workspace_id, source_manifest_sha256, email_plan_sha256, identity_batch_id,
    message_ordinal, message_batch_id, mailbox_ordinal, message_attachment_count, message_attachment_state, message_key_id,
    message_envelope_version, message_archive_sha256)
    REFERENCES crm.email_messages (workspace_id, source_manifest_sha256, email_plan_sha256, identity_batch_id,
      ordinal, batch_id, mailbox_ordinal, attachment_count, attachment_state, key_id, envelope_version, archive_sha256),
  CONSTRAINT email_attachment_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, email_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.email_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_attachments FORCE ROW LEVEL SECURITY;

CREATE POLICY email_attachment_select ON crm.email_attachments FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_attachment_insert ON crm.email_attachments FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.email_attachments TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_attachments TO crm_runtime;
