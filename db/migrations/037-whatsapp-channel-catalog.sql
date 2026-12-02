ALTER TABLE crm.import_batches ADD CONSTRAINT whatsapp_catalog_single_record_check
  CHECK (domain NOT IN ('canais-whatsapp', 'selecao-canais-whatsapp') OR record_count = 1);

CREATE TABLE crm.whatsapp_channels (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  channel_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('primary', 'secondary')),
  state text NOT NULL CHECK (state IN ('active', 'paused', 'archived')),
  account_state text NOT NULL CHECK (account_state IN ('recorded', 'unrecorded', 'ambiguous')),
  pairing text NOT NULL CHECK (pairing IN ('pairing_required', 'keep_archived')),
  connections_paused boolean NOT NULL DEFAULT true CHECK (connections_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  selection_eligible boolean GENERATED ALWAYS AS (state <> 'archived' AND account_state <> 'ambiguous') STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('canais-whatsapp'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 8192),
  archive_sha256 text GENERATED ALWAYS AS (pg_catalog.encode(pg_catalog.sha256(pg_catalog.decode(
    kind || '|' || state || '|' || account_state || '|' || pairing || '|' || CASE WHEN connections_paused THEN '1|' ELSE '0|' END
    || CASE WHEN effects_paused THEN '1|' ELSE '0|' END, 'escape') || nonce || tag || ciphertext),'hex')) STORED,
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  UNIQUE (workspace_id, source_manifest_sha256, channel_plan_sha256, identity_batch_id, ordinal, batch_id,
    envelope_version, key_id, archive_sha256, selection_eligible),
  CHECK ((state = 'archived') = (pairing = 'keep_archived')),
  CHECK (state <> 'archived' OR account_state <> 'ambiguous'),
  CONSTRAINT whatsapp_channel_plan_check CHECK (channel_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.whatsapp-channels",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT whatsapp_channel_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT whatsapp_channel_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, channel_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

CREATE TABLE crm.whatsapp_channel_selections (
  workspace_id text NOT NULL,
  source_manifest_sha256 bytea NOT NULL CHECK (pg_catalog.octet_length(source_manifest_sha256) = 32),
  channel_plan_sha256 bytea NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal = 1),
  identity_batch_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  state text NOT NULL CHECK (state IN ('recorded', 'unrecorded', 'requires_review')),
  catalog_state text NOT NULL CHECK (catalog_state IN ('present', 'absent', 'unrecorded')),
  channel_count integer NOT NULL CHECK (channel_count >= 0),
  channel_ordinal integer CHECK (channel_ordinal > 0 AND channel_ordinal <= channel_count),
  channel_batch_id uuid,
  channel_envelope_version smallint,
  channel_key_id text,
  channel_archive_sha256 text,
  connections_paused boolean NOT NULL DEFAULT true CHECK (connections_paused),
  effects_paused boolean NOT NULL DEFAULT true CHECK (effects_paused),
  target_eligible boolean GENERATED ALWAYS AS (state = 'recorded') STORED,
  identity_domain text GENERATED ALWAYS AS ('identidade'::text) STORED,
  identity_batch_number integer GENERATED ALWAYS AS (1) STORED,
  identity_transform_version integer GENERATED ALWAYS AS (1) STORED,
  domain text GENERATED ALWAYS AS ('selecao-canais-whatsapp'::text) STORED,
  transform_version integer GENERATED ALWAYS AS (1) STORED,
  envelope_version smallint NOT NULL CHECK (envelope_version > 0),
  key_id text NOT NULL CHECK (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  nonce bytea NOT NULL CHECK (pg_catalog.octet_length(nonce) = 12),
  tag bytea NOT NULL CHECK (pg_catalog.octet_length(tag) = 16),
  ciphertext bytea NOT NULL CHECK (pg_catalog.octet_length(ciphertext) BETWEEN 2 AND 8192),
  PRIMARY KEY (workspace_id, source_manifest_sha256, ordinal),
  UNIQUE (workspace_id, batch_id),
  CHECK (catalog_state <> 'absent' OR channel_count = 0),
  CHECK ((state = 'recorded' AND catalog_state = 'present'
    AND pg_catalog.num_nonnulls(channel_ordinal, channel_batch_id, channel_envelope_version, channel_key_id, channel_archive_sha256) = 5)
    OR (state <> 'recorded'
    AND pg_catalog.num_nonnulls(channel_ordinal, channel_batch_id, channel_envelope_version, channel_key_id, channel_archive_sha256) = 0)),
  CONSTRAINT whatsapp_selection_plan_check CHECK (channel_plan_sha256 = pg_catalog.sha256(pg_catalog.convert_to(
    '["follow-leadz.crm.whatsapp-channels",1,"' || pg_catalog.encode(source_manifest_sha256, 'hex') || '"]', 'UTF8'))),
  CONSTRAINT whatsapp_selection_identity_fk FOREIGN KEY (workspace_id, identity_batch_id, identity_domain, source_manifest_sha256,
    identity_batch_number, identity_transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version),
  CONSTRAINT whatsapp_selection_channel_fk FOREIGN KEY (workspace_id, source_manifest_sha256, channel_plan_sha256, identity_batch_id,
    channel_ordinal, channel_batch_id, channel_envelope_version, channel_key_id, channel_archive_sha256, target_eligible)
    REFERENCES crm.whatsapp_channels (workspace_id, source_manifest_sha256, channel_plan_sha256, identity_batch_id, ordinal, batch_id,
      envelope_version, key_id, archive_sha256, selection_eligible),
  CONSTRAINT whatsapp_selection_checkpoint_fk FOREIGN KEY (workspace_id, batch_id, domain, channel_plan_sha256, ordinal, transform_version)
    REFERENCES crm.import_batches (workspace_id, batch_id, domain, manifest_sha256, batch_number, transform_version)
);

ALTER TABLE crm.whatsapp_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.whatsapp_channels FORCE ROW LEVEL SECURITY;
ALTER TABLE crm.whatsapp_channel_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE crm.whatsapp_channel_selections FORCE ROW LEVEL SECURITY;

CREATE POLICY whatsapp_channels_select ON crm.whatsapp_channels FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY whatsapp_channels_insert ON crm.whatsapp_channels FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY whatsapp_channel_selections_select ON crm.whatsapp_channel_selections FOR SELECT TO crm_runtime
  USING (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));
CREATE POLICY whatsapp_channel_selections_insert ON crm.whatsapp_channel_selections FOR INSERT TO crm_runtime
  WITH CHECK (workspace_id = NULLIF(pg_catalog.current_setting('crm.workspace_id', true), ''));

GRANT SELECT ON crm.whatsapp_channels, crm.whatsapp_channel_selections TO crm_runtime, crm_backup;
GRANT INSERT ON crm.whatsapp_channels, crm.whatsapp_channel_selections TO crm_runtime;
