import { isDeepStrictEqual } from 'node:util';
import { createRecordEncryption } from '../core/record-encryption.js';

const envelope = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const context = (workspaceId, { campaignId, batchId, steps, contacts }, roster) => ({
  workspaceId, purpose: 'campaign-archive-audience', recordId: [campaignId, batchId, steps, contacts, roster]
});
const states = new Set(['pending', 'waiting', 'sending', 'blocked', 'uncertain', 'sent', 'cancelled']);
const mismatch = () => Object.assign(new Error('A audiência do arquivo de campanhas diverge da origem.'), { code: 'CAMPAIGN_ARCHIVE_AUDIENCE_MISMATCH' });

function publicStatus({ pending, waiting, sending, sent, blocked, uncertain }) {
  return { remaining: pending + waiting, sent, blocked, uncertain: uncertain + sending };
}

export function createCampaignArchiveAudience(keyProvider) {
  const encryption = createRecordEncryption(keyProvider);
  const columns = `campaign_id AS "campaignId",batch_id AS "batchId",step_count AS steps,contact_count AS contacts,
    envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext`;

  async function create(tx, workspaceId, group) {
    const { campaignId, batchId, campaign, contacts, steps, counts } = group;
    const ordered = [...contacts].sort((left, right) => Number(left) - Number(right));
    const identity = { campaignId, batchId, steps, contacts: ordered.length };
    const value = { title: campaign.title, channel: campaign.account === 'demo' ? 'demo' : 'whatsapp', ...publicStatus(counts) };
    const { rows: [saved] } = await tx.query(`SELECT ${columns} FROM crm.campaign_archive_audiences
      WHERE workspace_id=$1 AND campaign_id=$2`, [workspaceId, campaignId]);
    if (saved) {
      const stored = await encryption.open(context(workspaceId, saved, ordered), saved);
      if (!isDeepStrictEqual(stored, value) || saved.batchId !== batchId || saved.steps !== steps) throw mismatch();
      return;
    }
    const protectedValue = await encryption.seal(context(workspaceId, identity, ordered), value);
    await tx.query(`INSERT INTO crm.campaign_archive_audiences
      (workspace_id,campaign_id,batch_id,step_count,contact_count,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspaceId,campaignId,batchId,steps,ordered.length,...envelope(protectedValue)]);
    const linked = await tx.query(`UPDATE crm.campaign_archives SET audience_campaign_id=campaign_id
      WHERE workspace_id=$1 AND campaign_id=$2 AND batch_id=$3 AND audience_campaign_id IS NULL`, [workspaceId,campaignId,batchId]);
    if (linked.rowCount !== 1) throw mismatch();
  }

  return {
    collector(tx, workspaceId) {
      let group;
      return {
        async take(row, value) {
          if (row.scheduleId === '0') {
            if (group) await create(tx, workspaceId, group);
            group = { campaignId: row.campaignId, batchId: row.batchId, campaign: value,
              contacts: new Set(), steps: 0, counts: Object.fromEntries([...states].map(state => [state, 0])) };
          } else {
            if (!group || group.campaignId !== row.campaignId || !states.has(value.status)) throw mismatch();
            group.contacts.add(row.contactId);
            group.steps += 1;
            group.counts[value.status] += 1;
          }
        },
        async finish() { if (group) await create(tx, workspaceId, group); }
      };
    },
    async list(tx, workspaceId, readContact) {
      const { rows } = await tx.query(`SELECT ${columns}, roster.ids, roster.total
        FROM crm.campaign_archive_audiences proof JOIN LATERAL (
          SELECT count(*)::int AS total, array_agg(DISTINCT step.contact_id ORDER BY step.contact_id) AS ids
          FROM crm.campaign_archive_steps step WHERE step.workspace_id=proof.workspace_id AND step.campaign_id=proof.campaign_id
        ) roster ON true
        WHERE proof.workspace_id=$1 ORDER BY proof.campaign_id DESC LIMIT 25`, [workspaceId]);
      const result = [];
      for (const row of rows) {
        const contacts = row.ids ?? [];
        if (contacts.length !== row.contacts || row.total !== row.steps) throw mismatch();
        if (!contacts.length) continue;
        let allowed = true;
        for (const id of contacts) {
          if (!await readContact(tx, Number(id))) { allowed = false; break; }
        }
        if (!allowed) continue;
        const { title, channel, sent, remaining, uncertain, blocked } = await encryption.open(context(workspaceId, row, contacts), row);
        result.push({ id: 'legacy-' + row.campaignId, status: 'archived', title, channel, total: row.steps, sent, remaining, uncertain, blocked });
      }
      return result;
    }
  };
}
