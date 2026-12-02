const optionalJobFields = ['campaign_id', 'run_id', 'step_no', 'delay_seconds', 'channel_id', 'sender_user_id', 'blocked_reason', 'automation_kind'];
const campaignText = { account: 128, title: 64, ends_at: 32, next_at: 32 };
const jobText = { due_at: 32, body: 4000, account: 128, status: 32, run_id: 128, channel_id: 128,
  sender_user_id: 128, blocked_reason: 128, automation_kind: 128 };
const jobStates = new Set(['pending', 'waiting', 'sending', 'blocked', 'uncertain', 'sent', 'cancelled']);
const maxText = 4000;
const invalid = () => Object.assign(new Error('A origem de campanhas contém registros incompatíveis.'), { code: 'LEGACY_CAMPAIGN_INVALID' });
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const integerWithin = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const textWithin = (value, max) => typeof value === 'string' && value.length <= max && value.isWellFormed() && !value.includes('\0');
const optional = check => value => value === null || check(value);

function exactInstant(value) {
  if (!textWithin(value, 32)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function textProjection(column, name, maximum) {
  return `CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${maximum * 4}
    THEN CAST(${column} AS BLOB) WHEN ${column} IS NULL THEN NULL ELSE -1 END AS ${name}`;
}

function decodeFields(row, names, decoder) {
  try {
    for (const name of names) if (row[name] !== null) row[name] = decoder.decode(row[name]);
  } catch { throw invalid(); }
  return row;
}

export function normalizeLegacyCampaign(row) {
  const { id, account, title, ends_at: endsAt, next_at: nextAt, interval_seconds: interval } = row;
  if (!positiveId(id) || !textWithin(account, 128) || !account.trim() || !textWithin(title, 64) || !title.trim()
    || !exactInstant(endsAt) || !exactInstant(nextAt) || !integerWithin(interval, 10, 86400)) throw invalid();
  return { id, account, title, endsAt, nextAt, interval };
}

export function normalizeLegacyCampaignStep(row) {
  const { id, campaign_id: campaignId, lead_id: contactId, due_at: dueAt, body, audio_id: attachmentId, account, status,
    run_id: runId, step_no: step, delay_seconds: delay, channel_id: channelId, sender_user_id: senderId,
    blocked_reason: reason, automation_kind: automationKind } = row;
  if (![id, campaignId, contactId].every(positiveId) || !exactInstant(dueAt) || !textWithin(body, maxText)
    || !optional(positiveId)(attachmentId) || !textWithin(account, 128) || !account.trim() || !jobStates.has(status)
    || !optional(value => integerWithin(value, 0, 1000000))(step)
    || !optional(value => integerWithin(value, 0, 2147483647))(delay)
    || ![runId, channelId, senderId, reason, automationKind].every(optional(value => textWithin(value, 128)))) throw invalid();
  return { id, campaignId, contactId, dueAt, body, attachmentId, account, status, runId, step, delay, channelId, senderId, reason, automationKind };
}

/** Iterators share the caller's read transaction. The cutover caller must hold the legacy writer lock. */
export function readLegacyCampaignSnapshot(source) {
  const campaignsPresent = source.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaigns'").get();
  const columns = new Set(source.prepare('PRAGMA table_info(scheduled_messages)').all().map(column => column.name));
  if (!campaignsPresent) {
    if (columns.has('campaign_id') && source.prepare('SELECT 1 FROM scheduled_messages WHERE campaign_id IS NOT NULL LIMIT 1').get()) throw invalid();
    return null;
  }
  const { encoding } = source.prepare('PRAGMA encoding').get();
  const decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true });
  const texts = Object.entries(campaignText).map(([field, limit]) => textProjection(field, field, limit));
  const headers = source.prepare(`SELECT id,interval_seconds,${texts.join(',')} FROM campaigns ORDER BY id`);
  if (!columns.has('campaign_id')) {
    if (source.prepare('SELECT 1 FROM campaigns LIMIT 1').get()) throw invalid();
    return null;
  }
  if (source.prepare(`SELECT 1 FROM scheduled_messages job LEFT JOIN campaigns campaign ON campaign.id=job.campaign_id
    WHERE job.campaign_id IS NOT NULL AND (campaign.id IS NULL OR job.account IS NOT campaign.account) LIMIT 1`).get()) throw invalid();
  const selected = ['due_at', 'body', 'account', 'status', ...optionalJobFields].map(field => {
    if (!columns.has(field)) return 'NULL AS ' + field;
    const name = 'job.' + field;
    return Object.hasOwn(jobText, field) ? textProjection(name, field, jobText[field]) : name;
  });
  const addresses = [textProjection('lead.address', 'sourceAddress', 512), textProjection('lead.channel', 'sourceChannel', 64)];
  const jobs = source.prepare(`SELECT job.id,job.lead_id,job.audio_id,${selected.join(',')},${addresses.join(',')}
    FROM scheduled_messages job LEFT JOIN leads lead ON lead.id=job.lead_id WHERE job.campaign_id=? ORDER BY job.id`);
  return {
    *campaigns() {
      for (const record of headers.iterate()) yield normalizeLegacyCampaign(decodeFields(record, Object.keys(campaignText), decoder));
    },
    *steps(campaignId) {
      for (const row of jobs.iterate(campaignId)) {
        decodeFields(row, [...Object.keys(jobText), 'sourceAddress', 'sourceChannel'], decoder);
        if (!textWithin(row.sourceAddress, 512) || !row.sourceAddress || !textWithin(row.sourceChannel, 64)) throw invalid();
        yield { record: normalizeLegacyCampaignStep(row), sourceAddress: row.sourceAddress, sourceChannel: row.sourceChannel };
      }
    }
  };
}
