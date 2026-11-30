\set ON_ERROR_STOP on
BEGIN TRANSACTION READ ONLY;
SET LOCAL ROLE crm_backup;
SET LOCAL statement_timeout = '4s';
SET LOCAL lock_timeout = '1s';
SET LOCAL search_path = pg_catalog;
SET LOCAL timezone = 'UTC';

WITH observation AS (
  SELECT statement_timestamp() AS instant, floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint AS millis
), manual AS (
  SELECT job.state, GREATEST(job.available_at,job.created_at) AS due_since, job.lease_expires_at,
    hold.intent_id IS NOT NULL AND job.state IN ('pending','reserved') AS held, observation.instant,
    (job.state='pending' OR (job.state='reserved' AND job.lease_expires_at<=observation.instant))
      AND job.available_at<=observation.instant AND hold.intent_id IS NULL AS due
  FROM crm.send_intents job CROSS JOIN observation
  LEFT JOIN crm.manual_send_restore_holds hold ON hold.workspace_id=job.workspace_id AND hold.intent_id=job.id
  WHERE job.kind='manual-message' AND job.state IN ('pending','reserved','started','uncertain')
), waits AS (
  SELECT COALESCE(wait.next_attempt_at,wait.due_at) AS due_at, observation.millis,
    hold.command_id IS NOT NULL AND resumed.command_id IS NULL AS held
  FROM crm.operation_workflow_local_waits wait CROSS JOIN observation
  LEFT JOIN crm.workflow_wait_restore_holds hold USING (workspace_id,command_id)
  LEFT JOIN crm.workflow_wait_restore_resumes resumed USING (workspace_id,command_id,generation)
  WHERE wait.state='pending'
), attempts AS (
  SELECT 'email' AS queue, state, COALESCE(reserved_at,started_at) AS started_at
  FROM crm.email_outbound_attempts WHERE state IN ('queued','started','uncertain','paused')
  UNION ALL
  SELECT 'conversion', state, started_at FROM crm.ad_conversion_relay_attempts WHERE state IN ('started','uncertain','paused')
  UNION ALL
  SELECT 'conversion', 'queued', NULL
  FROM crm.ad_conversion_intents intent
  WHERE intent.state='queued' AND NOT EXISTS (SELECT 1 FROM crm.ad_conversion_relay_attempts attempt
    WHERE attempt.workspace_id=intent.workspace_id AND attempt.sale_id=intent.sale_id)
  UNION ALL
  SELECT 'oauth', status, started_at FROM crm.oauth_exchange_attempts WHERE status IN ('started','uncertain')
  UNION ALL
  SELECT 'calendar', state, started_at FROM crm.calendar_effect_attempts WHERE state IN ('started','uncertain')
  UNION ALL
  SELECT 'calendar', state, NULL::timestamptz FROM crm.calendar_effect_outbox
  WHERE attempt_id IS NULL AND state IN ('queued','paused')
  UNION ALL
  SELECT 'workflowHttp', state, started_at FROM crm.workflow_http_outbox WHERE state IN ('queued','started','uncertain','paused')
), attempt_totals AS (
  SELECT q.name, json_build_object(
    'queued', count(a.state) FILTER (WHERE a.state='queued'),
    'inFlight', count(a.state) FILTER (WHERE a.state='started'),
    'uncertain', count(a.state) FILTER (WHERE a.state='uncertain'),
    'paused', count(a.state) FILTER (WHERE a.state='paused'),
    'oldestInFlightSeconds', floor(extract(epoch FROM
      max(o.instant - a.started_at) FILTER (WHERE a.state='started')))::bigint
  ) AS value
  FROM (VALUES ('email'),('conversion'),('oauth'),('calendar'),('workflowHttp')) AS q(name)
  CROSS JOIN observation o LEFT JOIN attempts a ON a.queue=q.name
  GROUP BY q.name
)
SELECT json_build_object(
  'observedAt', (SELECT instant FROM observation),
  'schemaVersion', (SELECT max(version) FROM crm.schema_migrations),
  'manual', (SELECT json_build_object(
    'due', count(*) FILTER (WHERE due),
    'paused', count(*) FILTER (WHERE held),
    'expiredReservations', count(*) FILTER (WHERE state='reserved' AND lease_expires_at<=instant AND NOT held),
    'expiredAttempts', count(*) FILTER (WHERE state='started' AND lease_expires_at<=instant),
    'uncertain', count(*) FILTER (WHERE state='uncertain'),
    'oldestDueSeconds', floor(extract(epoch FROM max(instant - due_since) FILTER (WHERE due)))::bigint
  ) FROM manual),
  'workflows', (SELECT json_build_object(
    'due', count(*) FILTER (WHERE due_at<=millis AND NOT held),
    'paused', count(*) FILTER (WHERE held),
    'oldestDueSeconds', max((millis-due_at)/1000) FILTER (WHERE due_at<=millis AND NOT held)
  ) FROM waits),
  'attempts', (SELECT json_object_agg(name,value ORDER BY name) FROM attempt_totals)
);
COMMIT;
