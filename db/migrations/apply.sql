-- Executar com psql -X --single-transaction --set=ON_ERROR_STOP=1.
\set ON_ERROR_STOP on
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
-- Um savepoint exige uma transação explícita e impede aplicação parcial em autocommit.
SAVEPOINT crm_migration;
RELEASE SAVEPOINT crm_migration;

SELECT pg_catalog.pg_advisory_xact_lock(251128, 3) AS migration_lock \gset

CREATE TABLE IF NOT EXISTS crm.schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);
GRANT SELECT ON crm.schema_migrations TO crm_backup;

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 1
) AS apply_001 \gset
\if :apply_001
  \ir 001-tenant-boundary.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (1, 'tenant-boundary');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 2
) AS apply_002 \gset
\if :apply_002
  \ir 002-contact-message.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (2, 'contact-message');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 3
) AS apply_003 \gset
\if :apply_003
  \ir 003-message-attachments.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (3, 'message-attachments');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 4
) AS apply_004 \gset
\if :apply_004
  \ir 004-contact-identifiers.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (4, 'contact-identifiers');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 5
) AS apply_005 \gset
\if :apply_005
  \ir 005-send-intents.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (5, 'send-intents');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 6
) AS apply_006 \gset
\if :apply_006
  \ir 006-send-reconciliation.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (6, 'send-reconciliation');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 7
) AS apply_007 \gset
\if :apply_007
  \ir 007-import-batches.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (7, 'import-batches');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 8
) AS apply_008 \gset
\if :apply_008
  \ir 008-import-memberships.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (8, 'import-memberships');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 9
) AS apply_009 \gset
\if :apply_009
  \ir 009-pipeline-catalog.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (9, 'pipeline-catalog');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 10
) AS apply_010 \gset
\if :apply_010
  \ir 010-pipeline-routing.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (10, 'pipeline-routing');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 11
) AS apply_011 \gset
\if :apply_011
  \ir 011-lead-pipeline-links.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (11, 'lead-pipeline-links');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 12
) AS apply_012 \gset
\if :apply_012
  \ir 012-commercial-touches.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (12, 'commercial-touches');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 13
) AS apply_013 \gset
\if :apply_013
  \ir 013-commercial-events.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (13, 'commercial-events');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 14
) AS apply_014 \gset
\if :apply_014
  \ir 014-handling-sessions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (14, 'handling-sessions');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 15
) AS apply_015 \gset
\if :apply_015
  \ir 015-ad-conversion-config.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (15, 'ad-conversion-config');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 16
) AS apply_016 \gset
\if :apply_016
  \ir 016-ad-conversion-sales.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (16, 'ad-conversion-sales');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 17
) AS apply_017 \gset
\if :apply_017
  \ir 017-ad-conversion-deliveries.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (17, 'ad-conversion-deliveries');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 18
) AS apply_018 \gset
\if :apply_018
  \ir 018-operation-tasks.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (18, 'operation-tasks');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 19
) AS apply_019 \gset
\if :apply_019
  \ir 019-operation-alerts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (19, 'operation-alerts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 20
) AS apply_020 \gset
\if :apply_020
  \ir 020-calendar-settings.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (20, 'calendar-settings');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 21
) AS apply_021 \gset
\if :apply_021
  \ir 021-calendar-events.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (21, 'calendar-events');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 22
) AS apply_022 \gset
\if :apply_022
  \ir 022-import-meeting-transcripts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (22, 'meeting-transcripts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 23
) AS apply_023 \gset
\if :apply_023
  \ir 023-meeting-transcript-receipts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (23, 'meeting-transcript-receipts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 24
) AS apply_024 \gset
\if :apply_024
  \ir 024-meeting-transcript-requests.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (24, 'meeting-transcript-requests');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 25
) AS apply_025 \gset
\if :apply_025
  \ir 025-company-profiles.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (25, 'company-profiles');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 26
) AS apply_026 \gset
\if :apply_026
  \ir 026-company-materials.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (26, 'company-materials');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 27
) AS apply_027 \gset
\if :apply_027
  \ir 027-company-logo-links.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (27, 'company-logo-links');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 28
) AS apply_028 \gset
\if :apply_028
  \ir 028-oauth-registrations.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (28, 'oauth-registrations');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 29
) AS apply_029 \gset
\if :apply_029
  \ir 029-oauth-grants.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (29, 'oauth-grants');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 30
) AS apply_030 \gset
\if :apply_030
  \ir 030-email-mailboxes.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (30, 'email-mailboxes');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 31
) AS apply_031 \gset
\if :apply_031
  \ir 031-email-cursors.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (31, 'email-cursors');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 32
) AS apply_032 \gset
\if :apply_032
  \ir 032-email-messages.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (32, 'email-messages');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 33
) AS apply_033 \gset
\if :apply_033
  \ir 033-email-attachments.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (33, 'email-attachments');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 34
) AS apply_034 \gset
\if :apply_034
  \ir 034-workflow-definitions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (34, 'workflow-definitions');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 35
) AS apply_035 \gset
\if :apply_035
  \ir 035-workflow-runs.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (35, 'workflow-runs');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 36
) AS apply_036 \gset
\if :apply_036
  \ir 036-workflow-event-evidence.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (36, 'workflow-event-evidence');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 37
) AS apply_037 \gset
\if :apply_037
  \ir 037-whatsapp-channel-catalog.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (37, 'whatsapp-channel-catalog');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 38
) AS apply_038 \gset
\if :apply_038
  \ir 038-ai-agent-configurations.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (38, 'ai-agent-configurations');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 39
) AS apply_039 \gset
\if :apply_039
  \ir 039-ai-action-definitions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (39, 'ai-action-definitions');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 40
) AS apply_040 \gset
\if :apply_040
  \ir 040-ai-provider-configurations.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (40, 'ai-provider-configurations');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 41
) AS apply_041 \gset
\if :apply_041
  \ir 041-ai-action-run-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (41, 'ai-action-run-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 42
) AS apply_042 \gset
\if :apply_042
  \ir 042-manual-scheduled-sends.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (42, 'manual-scheduled-sends');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 43
) AS apply_043 \gset
\if :apply_043
  \ir 043-legacy-manual-schedule-links.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (43, 'legacy-manual-schedule-links');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 44
) AS apply_044 \gset
\if :apply_044
  \ir 044-inbox-contact-authority.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (44, 'inbox-contact-authority');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 45
) AS apply_045 \gset
\if :apply_045
  \ir 045-inbox-media-refs.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (45, 'inbox-media-refs');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 46
) AS apply_046 \gset
\if :apply_046
  \ir 046-auth-sessions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (46, 'auth-sessions');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 47
) AS apply_047 \gset
\if :apply_047
  \ir 047-auth-identity.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (47, 'auth-identity');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 48
) AS apply_048 \gset
\if :apply_048
  \ir 048-auth-membership-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (48, 'auth-membership-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 49
) AS apply_049 \gset
\if :apply_049
  \ir 049-auth-webauthn.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (49, 'auth-webauthn');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 50
) AS apply_050 \gset
\if :apply_050
  \ir 050-auth-webauthn-revocation.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (50, 'auth-webauthn-revocation');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 51
) AS apply_051 \gset
\if :apply_051
  \ir 051-auth-owner-recovery.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (51, 'auth-owner-recovery');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 52
) AS apply_052 \gset
\if :apply_052
  \ir 052-pipeline-stage-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (52, 'pipeline-stage-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 53
) AS apply_053 \gset
\if :apply_053
  \ir 053-inbox-contact-display.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (53, 'inbox-contact-display');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 54
) AS apply_054 \gset
\if :apply_054
  \ir 054-inbox-legacy-media-inventory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (54, 'inbox-legacy-media-inventory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 55
) AS apply_055 \gset
\if :apply_055
  \ir 055-inbox-schedule-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (55, 'inbox-schedule-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 56
) AS apply_056 \gset
\if :apply_056
  \ir 056-inbox-contact-label-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (56, 'inbox-contact-label-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 57
) AS apply_057 \gset
\if :apply_057
  \ir 057-inbox-contact-profile-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (57, 'inbox-contact-profile-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 58
) AS apply_058 \gset
\if :apply_058
  \ir 058-inbox-confirmed-drafts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (58, 'inbox-confirmed-drafts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 59
) AS apply_059 \gset
\if :apply_059
  \ir 059-auth-workspace-creations.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (59, 'auth-workspace-creations');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 60
) AS apply_060 \gset
\if :apply_060
  \ir 060-inbox-contact-assignments.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (60, 'inbox-contact-assignments');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 61
) AS apply_061 \gset
\if :apply_061
  \ir 061-inbox-contact-stage-moves.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (61, 'inbox-contact-stage-moves');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 62
) AS apply_062 \gset
\if :apply_062
  \ir 062-inbox-demo-contact-addresses.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (62, 'inbox-demo-contact-addresses');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 63
) AS apply_063 \gset
\if :apply_063
  \ir 063-inbox-contact-capture.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (63, 'inbox-contact-capture');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 64
) AS apply_064 \gset
\if :apply_064
  \ir 064-email-mailbox-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (64, 'email-mailbox-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 65
) AS apply_065 \gset
\if :apply_065
  \ir 065-email-contact-authority.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (65, 'email-contact-authority');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 66
) AS apply_066 \gset
\if :apply_066
  \ir 066-email-attachment-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (66, 'email-attachment-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 67
) AS apply_067 \gset
\if :apply_067
  \ir 067-operation-task-records.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (67, 'operation-task-records');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 68
) AS apply_068 \gset
\if :apply_068
  \ir 068-operation-task-notifications.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (68, 'operation-task-notifications');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 69
) AS apply_069 \gset
\if :apply_069
  \ir 069-calendar-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (69, 'calendar-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 70
) AS apply_070 \gset
\if :apply_070
  \ir 070-meeting-transcript-archive-indexes.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (70, 'meeting-transcript-archive-indexes');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 71
) AS apply_071 \gset
\if :apply_071
  \ir 071-operation-calendar-records.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (71, 'operation-calendar-records');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 72
) AS apply_072 \gset
\if :apply_072
  \ir 072-operation-calendar-events.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (72, 'operation-calendar-events');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 73
) AS apply_073 \gset
\if :apply_073
  \ir 073-company-material-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (73, 'company-material-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 74
) AS apply_074 \gset
\if :apply_074
  \ir 074-operation-company-profile.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (74, 'operation-company-profile');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 75
) AS apply_075 \gset
\if :apply_075
  \ir 075-operation-company-materials.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (75, 'operation-company-materials');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 76
) AS apply_076 \gset
\if :apply_076
  \ir 076-workflow-definition-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (76, 'workflow-definition-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 77
) AS apply_077 \gset
\if :apply_077
  \ir 077-workflow-run-directory.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (77, 'workflow-run-directory');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 78
) AS apply_078 \gset
\if :apply_078
  \ir 078-operation-workflow-drafts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (78, 'operation-workflow-drafts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 79
) AS apply_079 \gset
\if :apply_079
  \ir 079-saved-reply-archive.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (79, 'saved-reply-archive');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 80
) AS apply_080 \gset
\if :apply_080
  \ir 080-operation-saved-replies.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (80, 'operation-saved-replies');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 81
) AS apply_081 \gset
\if :apply_081
  \ir 081-inbox-contact-handoff.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (81, 'inbox-contact-handoff');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 82
) AS apply_082 \gset
\if :apply_082
  \ir 082-inbox-contact-handoff-state.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (82, 'inbox-contact-handoff-state');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 83
) AS apply_083 \gset
\if :apply_083
  \ir 083-inbox-contact-attribution.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (83, 'inbox-contact-attribution');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 84
) AS apply_084 \gset
\if :apply_084
  \ir 084-workspace-transit-key-catalog.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (84, 'workspace-transit-key-catalog');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 85
) AS apply_085 \gset
\if :apply_085
  \ir 085-operation-workflow-local-runs.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (85, 'operation-workflow-local-runs');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 86
) AS apply_086 \gset
\if :apply_086
  \ir 086-email-archived-lead-links.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (86, 'email-archived-lead-links');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 87
) AS apply_087 \gset
\if :apply_087
  \ir 087-inbox-native-handling.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (87, 'inbox-native-handling');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 88
) AS apply_088 \gset
\if :apply_088
  \ir 088-email-contact-origin.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (88, 'email-contact-origin');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 89
) AS apply_089 \gset
\if :apply_089
  \ir 089-canonical-contact-emails.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (89, 'canonical-contact-emails');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 90
) AS apply_090 \gset
\if :apply_090
  \ir 090-operation-workflow-stage-effects.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (90, 'operation-workflow-stage-effects');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 91
) AS apply_091 \gset
\if :apply_091
  \ir 091-operation-workflow-local-waits.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (91, 'operation-workflow-local-waits');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 92
) AS apply_092 \gset
\if :apply_092
  \ir 092-operation-pipeline-routing.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (92, 'operation-pipeline-routing');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 93
) AS apply_093 \gset
\if :apply_093
  \ir 093-operation-pipeline-activation.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (93, 'operation-pipeline-activation');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 94
) AS apply_094 \gset
\if :apply_094
  \ir 094-inbox-capture-attribution.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (94, 'inbox-capture-attribution');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 95
) AS apply_095 \gset
\if :apply_095
  \ir 095-operation-workflow-local-messages.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (95, 'operation-workflow-local-messages');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 96
) AS apply_096 \gset
\if :apply_096
  \ir 096-operation-workflow-wait-messages.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (96, 'operation-workflow-wait-messages');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 97
) AS apply_097 \gset
\if :apply_097
  \ir 097-inbox-contact-first-sales.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (97, 'inbox-contact-first-sales');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 98
) AS apply_098 \gset
\if :apply_098
  \ir 098-operation-calendar-ics.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (98, 'operation-calendar-ics');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 99
) AS apply_099 \gset
\if :apply_099
  \ir 099-auth-invitations.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (99, 'auth-invitations');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 100
) AS apply_100 \gset
\if :apply_100
  \ir 100-auth-invitation-delivery.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (100, 'auth-invitation-delivery');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 101
) AS apply_101 \gset
\if :apply_101
  \ir 101-auth-recovery-requests.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (101, 'auth-recovery-requests');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 102
) AS apply_102 \gset
\if :apply_102
  \ir 102-auth-restored-state.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (102, 'auth-restored-state');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 103
) AS apply_103 \gset
\if :apply_103
  \ir 103-operation-campaigns.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (103, 'operation-campaigns');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 104
) AS apply_104 \gset
\if :apply_104
  \ir 104-operation-campaign-dispatch.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (104, 'operation-campaign-dispatch');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 105
) AS apply_105 \gset
\if :apply_105
  \ir 105-operation-campaign-archive.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (105, 'operation-campaign-archive');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 106
) AS apply_106 \gset
\if :apply_106
  \ir 106-runtime-queue-restore-holds.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (106, 'runtime-queue-restore-holds');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 107
) AS apply_107 \gset
\if :apply_107
  \ir 107-webauthn-vps-validation.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (107, 'webauthn-vps-validation');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 108
) AS apply_108 \gset
\if :apply_108
  \ir 108-campaign-archive-audiences.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (108, 'campaign-archive-audiences');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 109
) AS apply_109 \gset
\if :apply_109
  \ir 109-email-outbound.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (109, 'email-outbound');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 110
) AS apply_110 \gset
\if :apply_110
  \ir 110-email-outbound-worker.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (110, 'email-outbound-worker');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 111
) AS apply_111 \gset
\if :apply_111
  \ir 111-workflow-wait-restore-resumes.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (111, 'workflow-wait-restore-resumes');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 112
) AS apply_112 \gset
\if :apply_112
  \ir 112-ad-conversion-intents.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (112, 'ad-conversion-intents');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 113
) AS apply_113 \gset
\if :apply_113
  \ir 113-ad-conversion-relay-attempts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (113, 'ad-conversion-relay-attempts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 114
) AS apply_114 \gset
\if :apply_114
  \ir 114-email-imap-inbound.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (114, 'email-imap-inbound');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 115
) AS apply_115 \gset
\if :apply_115
  \ir 115-email-imap-history.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (115, 'email-imap-history');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 116
) AS apply_116 \gset
\if :apply_116
  \ir 116-email-imap-message-receipts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (116, 'email-imap-message-receipts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 117
) AS apply_117 \gset
\if :apply_117
  \ir 117-email-imap-lead-links.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (117, 'email-imap-lead-links');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 118
) AS apply_118 \gset
\if :apply_118
  \ir 118-email-imap-contact-origin.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (118, 'email-imap-contact-origin');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 119
) AS apply_119 \gset
\if :apply_119
  \ir 119-whatsapp-channel-configuration.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (119, 'whatsapp-channel-configuration');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 120
) AS apply_120 \gset
\if :apply_120
  \ir 120-whatsapp-session-state.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (120, 'whatsapp-session-state');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 121
) AS apply_121 \gset
\if :apply_121
  \ir 121-whatsapp-inbound-receipts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (121, 'whatsapp-inbound-receipts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 122
) AS apply_122 \gset
\if :apply_122
  \ir 122-whatsapp-inbox-projection.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (122, 'whatsapp-inbox-projection');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 123
) AS apply_123 \gset
\if :apply_123
  \ir 123-oauth-authorization-state.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (123, 'oauth-authorization-state');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 124
) AS apply_124 \gset
\if :apply_124
  \ir 124-oauth-exchange-attempts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (124, 'oauth-exchange-attempts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 125
) AS apply_125 \gset
\if :apply_125
  \ir 125-oauth-validation-grants.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (125, 'oauth-validation-grants');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 126
) AS apply_126 \gset
\if :apply_126
  \ir 126-calendar-effect-outbox.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (126, 'calendar-effect-outbox');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 127
) AS apply_127 \gset
\if :apply_127
  \ir 127-calendar-effect-attempts.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (127, 'calendar-effect-attempts');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 128
) AS apply_128 \gset
\if :apply_128
  \ir 128-workflow-http-outbox.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (128, 'workflow-http-outbox');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 129
) AS apply_129 \gset
\if :apply_129
  \ir 129-workflow-http-attempt.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (129, 'workflow-http-attempt');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 130
) AS apply_130 \gset
\if :apply_130
  \ir 130-email-outbound-mailboxes.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (130, 'email-outbound-mailboxes');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 131
) AS apply_131 \gset
\if :apply_131
  \ir 131-email-outbound-replies.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (131, 'email-outbound-replies');
\endif


SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 132
) AS apply_132 \gset
\if :apply_132
  \ir 132-inbox-restore-suppressions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (132, 'inbox-restore-suppressions');
\endif


SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 133
) AS apply_133 \gset
\if :apply_133
  \ir 133-workflow-inbox-triggers.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (133, 'workflow-inbox-triggers');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 134
) AS apply_134 \gset
\if :apply_134
  \ir 134-inbox-inbound-commands.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (134, 'inbox-inbound-commands');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 135
) AS apply_135 \gset
\if :apply_135
  \ir 135-workflow-inbox-waits.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (135, 'workflow-inbox-waits');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 136
) AS apply_136 \gset
\if :apply_136
  \ir 136-workflow-webhook-waits.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (136, 'workflow-webhook-waits');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 137
) AS apply_137 \gset
\if :apply_137
  \ir 137-inbox-contact-oppositions.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (137, 'inbox-contact-oppositions');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 138
) AS apply_138 \gset
\if :apply_138
  \ir 138-auth-password-changes.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (138, 'auth-password-changes');
\endif

SELECT NOT EXISTS (
  SELECT 1 FROM crm.schema_migrations WHERE version = 139
) AS apply_139 \gset
\if :apply_139
  \ir 139-auth-member-recovery.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (139, 'auth-member-recovery');
\endif

SELECT NOT EXISTS (
  SELECT FROM crm.schema_migrations WHERE version = 140
) AS apply_140 \gset
\if :apply_140
  \ir 140-auth-owner-totp.sql
  INSERT INTO crm.schema_migrations (version, name) VALUES (140, 'auth-owner-totp');
\endif
