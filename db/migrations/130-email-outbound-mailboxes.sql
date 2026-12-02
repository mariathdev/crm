ALTER TABLE crm.email_outbound_attempts
  ADD COLUMN mailbox_account_id uuid,
  ADD CONSTRAINT email_outbound_provisioned_coordinates CHECK (
    (mailbox_account_id IS NULL AND account_id<>'4ed6e8d6-26f6-455d-a9ef-798b278396b3')
    OR (mailbox_account_id IS NOT NULL AND mailbox_account_id=account_id)
  ),
  ADD CONSTRAINT email_outbound_provisioned_mailbox_fk FOREIGN KEY (workspace_id,mailbox_account_id)
  REFERENCES crm.email_imap_mailboxes(workspace_id,account_id) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX email_outbound_provisioned_mailbox ON crm.email_outbound_attempts (workspace_id,mailbox_account_id)
  WHERE mailbox_account_id IS NOT NULL;


ALTER TABLE crm.email_outbound_attempts DROP CONSTRAINT email_outbound_queue_state_check;
ALTER TABLE crm.email_outbound_attempts ADD CONSTRAINT email_outbound_queue_state_check
  CHECK ((reserved_at IS NULL OR reserved_at >= started_at) AND (
    (state='queued' AND reserved_at IS NULL AND ended_at IS NULL)
    OR (state='started' AND ended_at IS NULL)
    OR (state IN ('paused','invalid') AND reserved_at IS NULL AND ended_at>=started_at AND ended_at IS NOT NULL)
    OR (state IN ('accepted','uncertain','blocked') AND ended_at>=COALESCE(reserved_at,started_at) AND ended_at IS NOT NULL)
  ));

CREATE OR REPLACE FUNCTION crm.check_email_outbound_transition() RETURNS trigger
  LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (OLD.state='queued' AND (
        (NEW.state='started' AND NEW.reserved_at IS NOT NULL)
        OR (NEW.state IN ('blocked','paused','invalid') AND NEW.reserved_at IS NULL)
      ))
    OR (OLD.state='started' AND (NEW.state IN ('accepted','uncertain')
        OR (NEW.state='blocked' AND OLD.mailbox_account_id IS NOT NULL))
      AND NEW.reserved_at IS NOT DISTINCT FROM OLD.reserved_at) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid outbound email state transition' USING ERRCODE='23514';
END;
$$;
