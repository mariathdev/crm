CREATE TABLE crm.ad_conversion_relay_attempts (
  workspace_id text NOT NULL,
  sale_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('started','accepted','uncertain','blocked','paused','invalid')),
  started_at timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp(),
  ended_at timestamptz,
  accepted_reference_sha256 bytea CHECK (pg_catalog.octet_length(accepted_reference_sha256)=32),
  PRIMARY KEY (workspace_id, sale_id),
  FOREIGN KEY (workspace_id, sale_id) REFERENCES crm.ad_conversion_intents (workspace_id, sale_id),
  CHECK ((state='started' AND ended_at IS NULL) OR
    (state<>'started' AND ended_at IS NOT NULL AND ended_at>=started_at)),
  CHECK ((state='accepted')=(accepted_reference_sha256 IS NOT NULL))
);

CREATE INDEX ad_conversion_relay_started_idx ON crm.ad_conversion_relay_attempts (workspace_id, started_at) WHERE state='started';
ALTER TABLE crm.ad_conversion_relay_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.ad_conversion_relay_attempts FORCE ROW LEVEL SECURITY;
CREATE POLICY ad_conversion_relay_read ON crm.ad_conversion_relay_attempts FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY ad_conversion_relay_reserve ON crm.ad_conversion_relay_attempts FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock()
    AND state IN ('started','blocked','paused','invalid') AND EXISTS (
      SELECT 1 FROM crm.ad_conversion_intents intent
      WHERE intent.workspace_id=ad_conversion_relay_attempts.workspace_id
        AND intent.sale_id=ad_conversion_relay_attempts.sale_id AND intent.state='queued'
    ));
CREATE POLICY ad_conversion_relay_close ON crm.ad_conversion_relay_attempts FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state='started')
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND state IN ('accepted','uncertain'));
GRANT SELECT ON crm.ad_conversion_relay_attempts TO crm_runtime, crm_backup;
GRANT INSERT ON crm.ad_conversion_relay_attempts TO crm_runtime;
GRANT UPDATE (state,ended_at,accepted_reference_sha256) ON crm.ad_conversion_relay_attempts TO crm_runtime;
