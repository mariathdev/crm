ALTER TABLE crm.send_intents
  ADD COLUMN blocked_reason text,
  ADD COLUMN uncertain_reason text,
  DROP CONSTRAINT send_intents_check,
  ADD CONSTRAINT send_intent_lifecycle CHECK (
    ((state = 'pending' AND lease_id IS NULL AND lease_expires_at IS NULL)
      OR (state IN ('reserved', 'started', 'blocked', 'uncertain', 'confirmed')
        AND lease_id IS NOT NULL AND lease_expires_at IS NOT NULL))
    AND (state = 'blocked') = (blocked_reason IS NOT NULL)
    AND (state = 'uncertain') = (uncertain_reason IS NOT NULL)
    AND blocked_reason IN ('membership_inactive', 'reply_denied', 'lead_out_of_scope', 'destination_unavailable', 'suppressed') IS NOT FALSE
    AND uncertain_reason IN ('lease_expired', 'transport_unconfirmed') IS NOT FALSE
  );

CREATE INDEX send_intents_started_by_expiry ON crm.send_intents (workspace_id, lease_expires_at, id)
  WHERE state = 'started';

ALTER TABLE crm.send_attempts
  ADD COLUMN confirmed_at timestamptz CHECK (pg_catalog.isfinite(confirmed_at)),
  ADD COLUMN receipt_version smallint CHECK (receipt_version > 0),
  ADD COLUMN receipt_key_id text CHECK (receipt_key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  ADD COLUMN receipt_nonce bytea CHECK (pg_catalog.octet_length(receipt_nonce) = 12),
  ADD COLUMN receipt_tag bytea CHECK (pg_catalog.octet_length(receipt_tag) = 16),
  ADD COLUMN receipt_ciphertext bytea CHECK (pg_catalog.octet_length(receipt_ciphertext) BETWEEN 1 AND 2048),
  ADD CONSTRAINT send_attempt_receipt_complete CHECK (
    pg_catalog.num_nonnulls(confirmed_at, receipt_version, receipt_key_id, receipt_nonce, receipt_tag, receipt_ciphertext) IN (0, 6)
  );

GRANT UPDATE (blocked_reason, uncertain_reason) ON crm.send_intents TO crm_runtime;
GRANT UPDATE (confirmed_at, receipt_version, receipt_key_id, receipt_nonce, receipt_tag, receipt_ciphertext)
  ON crm.send_attempts TO crm_runtime;
