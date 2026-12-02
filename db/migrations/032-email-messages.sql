CREATE TABLE crm.email_messages (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  email_plan_sha256 bytea NOT NULL,
  identity_batch_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  batch_id uuid NOT NULL,
  mailbox_ordinal integer NOT NULL CHECK (mailbox_ordinal > 0),
  mailbox_batch_id uuid NOT NULL,
  mailbox_connection_kind text NOT NULL,
  mailbox_key_id text NOT NULL,
  mailbox_envelope_version smallint NOT NULL,
  mailbox_archive_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(mailbox_archive_sha256) = 32),
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  delivery text NOT NULL,
  content text NOT NULL CHECK (content IN ('ready', 'oversized', 'unrecorded')),
  sent_copy text NOT NULL CHECK (sent_copy IN ('stored', 'failed', 'unavailable', 'pending', 'none', 'unrecorded')),
  origin text NOT NULL CHECK (origin IN ('local', 'imap', 'native', 'unrecorded')),
  author_state text NOT NULL CHECK (author_state IN ('none', 'active', 'inactive')),
  lead_state text NOT NULL CHECK (lead_state IN ('none', 'candidate', 'missing', 'requires_review')),
  reply_state text NOT NULL CHECK (reply_state IN ('none', 'candidate', 'unresolved', 'ambiguous', 'unrecorded')),
  remote_state text NOT NULL CHECK (remote_state IN ('not_applicable', 'candidate', 'unverified', 'ambiguous')),
  attachment_count integer NOT NULL CHECK (attachment_count >= 0),
  attachment_state text NOT NULL CHECK (attachment_state IN ('matched', 'unrecorded', 'requires_review')),
  delivery_paused boolean NOT NULL DEFAULT true CHECK (delivery_paused),
  domain text GENERATED ALWAYS AS ('mensagens-email'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 8388608),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK ((direction = 'in' AND delivery = 'received')
    OR (direction = 'out' AND delivery IN ('sent', 'accepted', 'failed', 'sending', 'uncertain'))),
  CHECK ((origin IN ('local', 'unrecorded') AND remote_state = 'not_applicable')
    OR (origin = 'imap' AND mailbox_connection_kind = 'imap_smtp' AND remote_state IN ('candidate', 'unverified', 'ambiguous'))
    OR (origin = 'native' AND mailbox_connection_kind = 'native' AND remote_state IN ('candidate', 'ambiguous'))),
  CONSTRAINT email_message_mailbox_fk FOREIGN KEY (workspace_id, source_manifest_sha256, email_plan_sha256, identity_batch_id,
    mailbox_ordinal, mailbox_batch_id, mailbox_connection_kind, mailbox_key_id, mailbox_envelope_version, mailbox_archive_sha256)
    REFERENCES crm.email_mailboxes (workspace_id, source_manifest_sha256, email_plan_sha256, identity_batch_id, ordinal, batch_id,
      connection_kind, key_id, envelope_version, archive_sha256),
  CONSTRAINT email_message_batch_fk FOREIGN KEY (workspace_id, batch_id, domain, email_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

CREATE INDEX email_message_mailbox_index ON crm.email_messages (workspace_id, source_manifest_sha256, mailbox_ordinal);

ALTER TABLE crm.email_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY email_message_select ON crm.email_messages FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_message_insert ON crm.email_messages FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.email_messages TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_messages TO crm_runtime;
