ALTER TABLE crm.inbox_demo_contact_addresses RENAME TO inbox_contact_addresses;

ALTER TABLE crm.inbox_contact_addresses DROP CONSTRAINT inbox_demo_contact_addresses_workspace_id_contact_id_fkey;
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_capture_address_contact_fk
  FOREIGN KEY (workspace_id, contact_id) REFERENCES crm.contacts (workspace_id, id);
ALTER TABLE crm.inbox_contact_addresses ADD COLUMN native_authority_id bigint
  GENERATED ALWAYS AS (CASE WHEN originated_in_postgres THEN contact_id END) STORED;
ALTER TABLE crm.inbox_contact_addresses ADD CONSTRAINT inbox_capture_native_authority_fk
  FOREIGN KEY (workspace_id, native_authority_id) REFERENCES crm.inbox_contact_authority (workspace_id, contact_id);

ALTER TABLE crm.inbox_contact_addresses DROP CONSTRAINT inbox_demo_contact_addresses_workspace_id_lookup_key_id_add_key;
CREATE INDEX inbox_capture_address_lookup ON crm.inbox_contact_addresses (workspace_id, lookup_key_id, address_digest);
CREATE UNIQUE INDEX inbox_capture_native_address_unique ON crm.inbox_contact_addresses (workspace_id, lookup_key_id, address_digest)
  WHERE originated_in_postgres;
