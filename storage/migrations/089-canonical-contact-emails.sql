CREATE TABLE crm.inbox_canonical_contact_emails (
  workspace_id text NOT NULL,
  contact_id bigint NOT NULL,
  profile_revision bigint NOT NULL CHECK (profile_revision BETWEEN 0 AND 9007199254740991),
  profile_ref bigint GENERATED ALWAYS AS (NULLIF(profile_revision, 0)) STORED,
  key_id text CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  effective_digest bytea CHECK (pg_catalog.octet_length(effective_digest) = 32),
  origin_digest bytea CHECK (pg_catalog.octet_length(origin_digest) = 32),
  CHECK ((key_id IS NOT NULL) = (pg_catalog.num_nonnulls(effective_digest, origin_digest) > 0)),
  PRIMARY KEY (workspace_id, contact_id),
  CONSTRAINT inbox_canonical_contact_email_contact_fk FOREIGN KEY (workspace_id, contact_id)
    REFERENCES crm.contacts (workspace_id, id) ON DELETE CASCADE,
  CONSTRAINT inbox_canonical_contact_email_profile_fk FOREIGN KEY (workspace_id, contact_id, profile_ref)
    REFERENCES crm.inbox_contact_profile_history (workspace_id, contact_id, revision)
);

CREATE INDEX inbox_canonical_contact_email_effective
  ON crm.inbox_canonical_contact_emails (workspace_id, key_id, effective_digest, contact_id) WHERE effective_digest IS NOT NULL;
CREATE INDEX inbox_canonical_contact_email_origin
  ON crm.inbox_canonical_contact_emails (workspace_id, key_id, origin_digest, contact_id) WHERE origin_digest IS NOT NULL;

ALTER TABLE crm.inbox_canonical_contact_emails ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.inbox_canonical_contact_emails FORCE ROW LEVEL SECURITY;
CREATE POLICY inbox_canonical_contact_email_read ON crm.inbox_canonical_contact_emails FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY inbox_canonical_contact_email_write ON crm.inbox_canonical_contact_emails TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock())
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.inbox_canonical_contact_emails TO crm_runtime, crm_backup;
GRANT INSERT ON crm.inbox_canonical_contact_emails TO crm_runtime;
GRANT UPDATE (profile_revision, key_id, effective_digest, origin_digest) ON crm.inbox_canonical_contact_emails TO crm_runtime;
