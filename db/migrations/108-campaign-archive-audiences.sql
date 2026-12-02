CREATE TABLE crm.campaign_archive_audiences (
  workspace_id text NOT NULL,
  campaign_id bigint NOT NULL,
  batch_id uuid NOT NULL,
  step_count integer NOT NULL CHECK (step_count >= 0),
  contact_count integer NOT NULL CHECK (contact_count BETWEEN 0 AND step_count),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 262144),
  PRIMARY KEY (workspace_id, campaign_id),
  FOREIGN KEY (workspace_id, campaign_id, batch_id)
    REFERENCES crm.campaign_archives (workspace_id, campaign_id, batch_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE crm.campaign_archives ADD COLUMN audience_campaign_id bigint,
  ADD CONSTRAINT campaign_archive_audience_identity UNIQUE (workspace_id, audience_campaign_id),
  ADD CONSTRAINT campaign_archive_audience_campaign CHECK (audience_campaign_id IS NULL OR audience_campaign_id=campaign_id),
  ADD CONSTRAINT campaign_archive_audience_proof_fk FOREIGN KEY (workspace_id, audience_campaign_id)
    REFERENCES crm.campaign_archive_audiences (workspace_id, campaign_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.campaign_archive_audiences ADD CONSTRAINT campaign_archive_audience_parent_fk FOREIGN KEY (workspace_id, campaign_id)
  REFERENCES crm.campaign_archives (workspace_id, audience_campaign_id) DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE crm.campaign_archive_audiences ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.campaign_archive_audiences FORCE ROW LEVEL SECURITY;
CREATE POLICY campaign_archive_audience_read ON crm.campaign_archive_audiences FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY campaign_archive_audience_write ON crm.campaign_archive_audiences FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.campaign_archive_audiences TO crm_runtime, crm_backup;
GRANT INSERT ON crm.campaign_archive_audiences TO crm_runtime;
CREATE POLICY campaign_archive_publish_audience ON crm.campaign_archives FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND audience_campaign_id IS NULL)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND audience_campaign_id=campaign_id);
GRANT UPDATE (audience_campaign_id) ON crm.campaign_archives TO crm_runtime;
