ALTER TABLE crm.inbox_postgres_inbound
  ADD COLUMN command_id uuid,
  ADD COLUMN command_actor_id text,
  ADD CONSTRAINT inbox_inbound_command_coordinates CHECK (
    (command_id IS NULL AND command_actor_id IS NULL)
    OR (command_id IS NOT NULL AND command_actor_id IS NOT NULL AND whatsapp_channel_id IS NULL)
  ),
  ADD CONSTRAINT inbox_inbound_command_actor_fk FOREIGN KEY (workspace_id,command_actor_id)
    REFERENCES crm.auth_workspace_membership(workspace_id,user_id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX inbox_inbound_command_unique ON crm.inbox_postgres_inbound(workspace_id,command_id)
  WHERE command_id IS NOT NULL;
GRANT INSERT (command_id,command_actor_id) ON crm.inbox_postgres_inbound TO crm_runtime;
