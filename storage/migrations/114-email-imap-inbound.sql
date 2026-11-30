CREATE TABLE crm.email_imap_cursors (
  workspace_id text NOT NULL REFERENCES crm.auth_workspace_catalog(id),
  account_id uuid NOT NULL,
  uid_validity bigint NOT NULL CHECK (uid_validity BETWEEN 1 AND 4294967295),
  last_uid bigint NOT NULL CHECK (last_uid BETWEEN 0 AND 4294967295),
  active boolean NOT NULL,
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 1 AND 128),
  PRIMARY KEY (workspace_id, account_id, uid_validity)
);

CREATE UNIQUE INDEX email_imap_one_active_per_account
  ON crm.email_imap_cursors (workspace_id, account_id) WHERE active;
CREATE FUNCTION crm.require_email_imap_cursor_advance() RETURNS trigger
LANGUAGE plpgsql SET search_path TO pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.last_uid < OLD.last_uid OR (NOT NEW.active AND NEW.last_uid <> OLD.last_uid)
      OR (NOT OLD.active AND NEW.active) THEN
      RAISE EXCEPTION 'O cursor IMAP deve avançar mantendo sua geração.' USING ERRCODE = '23514';
    END IF;
  ELSIF current_user = 'crm_runtime' AND EXISTS (
    SELECT 1 FROM crm.email_imap_cursors cursor WHERE cursor.workspace_id = NEW.workspace_id
      AND cursor.account_id = NEW.account_id AND cursor.uid_validity >= NEW.uid_validity
  ) THEN
    RAISE EXCEPTION 'A geração da caixa IMAP deve avançar.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION crm.require_email_imap_cursor_advance() FROM PUBLIC;
CREATE TRIGGER email_imap_cursor_advance BEFORE INSERT OR UPDATE ON crm.email_imap_cursors
  FOR EACH ROW EXECUTE FUNCTION crm.require_email_imap_cursor_advance();
ALTER TABLE crm.email_imap_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_imap_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY email_imap_cursors_read ON crm.email_imap_cursors FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_imap_cursors_open ON crm.email_imap_cursors FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND active);
CREATE POLICY email_imap_cursors_advance ON crm.email_imap_cursors FOR UPDATE TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND active)
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '') AND crm.holds_demo_writer_lock());
GRANT SELECT ON crm.email_imap_cursors TO crm_runtime, crm_backup;
GRANT INSERT, UPDATE (last_uid, active, envelope_version, key_id, nonce, tag, ciphertext) ON crm.email_imap_cursors TO crm_runtime;

CREATE TABLE crm.email_imap_received (
  workspace_id text NOT NULL,
  account_id uuid NOT NULL,
  uid_validity bigint NOT NULL,
  uid bigint NOT NULL CHECK (uid BETWEEN 1 AND 4294967295),
  envelope_version smallint NOT NULL CHECK (envelope_version = 1),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 9 AND 1048584),
  PRIMARY KEY (workspace_id, account_id, uid_validity, uid),
  FOREIGN KEY (workspace_id, account_id, uid_validity)
    REFERENCES crm.email_imap_cursors (workspace_id, account_id, uid_validity)
);
ALTER TABLE crm.email_imap_received ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.email_imap_received FORCE ROW LEVEL SECURITY;
CREATE POLICY email_imap_received_read ON crm.email_imap_received FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY email_imap_received_insert ON crm.email_imap_received FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), '')
    AND crm.holds_demo_writer_lock() AND EXISTS (
      SELECT 1 FROM crm.email_imap_cursors cursor
      WHERE cursor.workspace_id = email_imap_received.workspace_id AND cursor.account_id = email_imap_received.account_id
        AND cursor.uid_validity = email_imap_received.uid_validity AND cursor.active AND cursor.last_uid >= email_imap_received.uid
    ));
GRANT SELECT ON crm.email_imap_received TO crm_runtime, crm_backup;
GRANT INSERT ON crm.email_imap_received TO crm_runtime;
