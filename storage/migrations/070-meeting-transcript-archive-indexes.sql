CREATE INDEX meeting_transcript_session_event_idx ON crm.meeting_transcript_records
  (workspace_id,source_manifest_sha256,event_ordinal,record_ordinal)
  WHERE record_type='session' AND event_ordinal IS NOT NULL;

CREATE INDEX meeting_transcript_session_contact_idx ON crm.meeting_transcript_records
  (workspace_id,source_manifest_sha256,contact_id,record_ordinal)
  WHERE record_type='session' AND event_ordinal IS NOT NULL;

CREATE INDEX meeting_transcript_checkpoint_idx ON crm.meeting_transcript_records
  (workspace_id,batch_id,record_ordinal);
