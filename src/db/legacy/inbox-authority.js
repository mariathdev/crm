/** Operates on the frozen SQLite snapshot while the live PostgreSQL writer is stopped. */
export function* readLegacyInboxAuthority(source) {
  const labels = source.prepare('SELECT label FROM lead_labels WHERE lead_id=? ORDER BY label_key');
  const rows = source.prepare(`SELECT lead.id,lead.channel,lead.address,lead.assigned_user_id,lead.assigned_user_name,
    opt_out.lead_id IS NOT NULL AS suppressed,lead.handoff,lead.draft,lead.created_at,lead.created_source
    FROM leads lead LEFT JOIN opt_out ON opt_out.lead_id=lead.id
    WHERE lead.channel IN ('demo','whatsapp','email') ORDER BY lead.id`);
  rows.setReadBigInts(true);
  for (const row of rows.iterate()) {
    yield {
      id: row.id,
      channel: row.channel,
      address: row.address,
      authority: { assignedUserId: row.assigned_user_id, assignedUserName: row.assigned_user_name, suppressed: Boolean(row.suppressed) },
      presentation: {
        handoff: row.handoff === 1n ? true : row.handoff === 0n ? false : null,
        draft: row.draft,
        created_at: row.created_at,
        created_source: row.created_source,
        labels: labels.all(row.id).map(item => item.label)
      }
    };
  }
}
