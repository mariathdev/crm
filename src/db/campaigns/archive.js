import { createHash } from 'node:crypto';
import { applyImportBatchInTransaction, deterministicImportBatchId } from '../import/batches.js';
import { withWorkspaceTransaction } from '../core/postgres.js';
import { withBatchRecordEncryption, withPinnedImportKey } from '../core/record-encryption.js';
import { createCampaignArchiveAudience } from './archive-audience.js';

const domain = 'campanhas-historicas';
const batchFor = workspaceId => deterministicImportBatchId([domain, workspaceId, 1]);
const mismatch = () => Object.assign(new Error('O arquivo de campanhas diverge do manifesto de origem.'), { code: 'CAMPAIGN_ARCHIVE_MISMATCH' });
const context = (workspaceId, { batchId, campaignId, scheduleId, contactId }) => ({
  workspaceId, purpose: 'campaign-archive', recordId: [batchId, campaignId, scheduleId, contactId]
});
const envelopeValues = ({ version, keyId, nonce, tag, ciphertext }) => [version, keyId, nonce, tag, ciphertext];
const columns = 'envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext';

function* records(snapshot, batchId) {
  for (const record of snapshot.campaigns()) {
    yield { identity: { batchId, campaignId: String(record.id), scheduleId: '0', contactId: '0' }, record };
    for (const { record: step, sourceAddress, sourceChannel } of snapshot.steps(record.id)) {
      yield { identity: { batchId, campaignId: String(record.id), scheduleId: String(step.id), contactId: String(step.contactId) },
        record: { ...step, sourceAddress, sourceChannel } };
    }
  }
}

function digestRow(manifest, authenticate, { batchId, campaignId, scheduleId, contactId }, record) {
  manifest.update(Buffer.from(authenticate([batchId, campaignId, scheduleId, contactId, record]), 'hex'));
}

async function readAccepted(tx, workspaceId, batchId) {
  const { rows: [accepted] } = await tx.query(`SELECT batch.record_count,batch.manifest_sha256,pin.key_id AS id,
    pg_catalog.encode(pin.verification_tag,'hex') AS "verificationTag"
    FROM crm.import_batches batch LEFT JOIN crm.campaign_archive_pins pin USING (workspace_id,batch_id)
    WHERE batch.workspace_id=$1 AND batch.batch_id=$2 AND batch.domain=$3 AND batch.batch_number=1 AND batch.transform_version=1`,
  [workspaceId, batchId, domain]);
  if (accepted && !accepted.id) throw mismatch();
  return accepted;
}

function withManifestKey(keyProvider, workspaceId, batchId, stored, operation) {
  return withPinnedImportKey(keyProvider, { workspaceId, purpose: 'campaign-archive-manifest' }, stored,
    ['follow-leadz.crm.campaign-archive-manifest', 1, workspaceId, batchId], operation);
}

async function verifyArchive(tx, encryption, workspaceId, batchId, expected, authenticate, audience) {
  const manifest = createHash('sha256');
  let after = { campaignId: '0', scheduleId: '0' };
  let count = 0;
  for (;;) {
    const { rows } = await tx.query(`SELECT * FROM (
      SELECT campaign_id AS "campaignId",0::bigint AS "scheduleId",0::bigint AS "contactId",batch_id AS "batchId",${columns}
      FROM crm.campaign_archives WHERE workspace_id=$1 AND campaign_id>=$2
      UNION ALL
      SELECT campaign_id,schedule_id,contact_id,batch_id,${columns}
      FROM crm.campaign_archive_steps WHERE workspace_id=$1 AND (campaign_id,schedule_id)>($2::bigint,$3::bigint)
      ) AS archive WHERE ("campaignId","scheduleId")>($2::bigint,$3::bigint)
      ORDER BY "campaignId","scheduleId" LIMIT 100`, [workspaceId, after.campaignId, after.scheduleId]);
    for (const row of rows) {
      if (row.batchId !== batchId) throw mismatch();
      const record = await encryption.open(context(workspaceId, row), row);
      digestRow(manifest, authenticate, row, record);
      await audience?.take(row, record);
      count += 1;
    }
    if (rows.length < 100) break;
    after = rows.at(-1);
  }
  if (count !== expected.record_count || !manifest.digest().equals(expected.manifest_sha256)) throw mismatch();
  await audience?.finish();
  return { records: count, manifest: expected.manifest_sha256.toString('hex') };
}

export function createCampaignArchive({ pool, keyProvider }) {
  const audiences = createCampaignArchiveAudience(keyProvider);
  return {
    list: audiences.list,
    verify(workspaceId, expected) {
      const batchId = batchFor(workspaceId);
      return withBatchRecordEncryption(keyProvider, encryption => withWorkspaceTransaction(pool, workspaceId, async tx => {
        const accepted = await readAccepted(tx, workspaceId, batchId);
        if (expected && (accepted?.record_count !== expected.records
          || accepted?.manifest_sha256.toString('hex') !== expected.manifest)) throw mismatch();
        if (!accepted) {
          const { rowCount } = await tx.query(`SELECT 1 FROM crm.campaign_archive_pins WHERE workspace_id=$1 LIMIT 1`, [workspaceId]);
          if (rowCount) throw mismatch();
          return { records: 0, manifest: null };
        }
        return withManifestKey(keyProvider, workspaceId, batchId, accepted, ({ digest }) =>
          verifyArchive(tx, encryption, workspaceId, batchId, accepted, digest, expected && audiences.collector(tx, workspaceId)));
      }, { readOnlySnapshot: !expected }));
    },
    async importSnapshot(workspaceId, snapshot, verifyContact) {
      const batchId = batchFor(workspaceId);
      return withBatchRecordEncryption(keyProvider, encryption => withWorkspaceTransaction(pool, workspaceId, async tx => {
        const accepted = await readAccepted(tx, workspaceId, batchId);
        return withManifestKey(keyProvider, workspaceId, batchId, accepted, async ({ pin, digest }) => {
          const manifest = createHash('sha256');
          let campaigns = 0;
          let steps = 0;
          for (const { identity, record } of records(snapshot, batchId)) {
            digestRow(manifest, digest, identity, record);
            if (identity.scheduleId === '0') campaigns += 1;
            else steps += 1;
          }
          const manifestSha256 = manifest.digest('hex');
          const batch = await applyImportBatchInTransaction(tx, workspaceId, { batchId, domain, batchNumber: 1, transformVersion: 1,
            expectedCount: campaigns + steps, manifestSha256 }, async () => {
            await tx.query(`INSERT INTO crm.campaign_archive_pins (workspace_id,batch_id,key_id,verification_tag)
              VALUES ($1,$2,$3,pg_catalog.decode($4,'hex'))`, [workspaceId, batchId, pin.id, pin.verificationTag]);
            let inserted = 0;
            for (const { identity, record } of records(snapshot, batchId)) {
              const { campaignId, scheduleId, contactId } = identity;
              if (scheduleId !== '0' && !await verifyContact(tx, contactId, record.sourceAddress, record.sourceChannel)) throw mismatch();
              const envelope = await encryption.seal(context(workspaceId, identity), record);
              const result = scheduleId === '0'
                ? await tx.query(`INSERT INTO crm.campaign_archives
                  (workspace_id,campaign_id,batch_id,envelope_version,key_id,nonce,tag,ciphertext) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [workspaceId, campaignId, batchId, ...envelopeValues(envelope)])
                : await tx.query(`INSERT INTO crm.campaign_archive_steps
                  (workspace_id,campaign_id,batch_id,schedule_id,contact_id,envelope_version,key_id,nonce,tag,ciphertext)
                  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [workspaceId, campaignId, batchId, scheduleId, contactId, ...envelopeValues(envelope)]);
              inserted += result.rowCount;
            }
            return inserted;
          });
          const proof = await verifyArchive(tx, encryption, workspaceId, batchId,
            { record_count: campaigns + steps, manifest_sha256: Buffer.from(manifestSha256, 'hex') }, digest,
            audiences.collector(tx, workspaceId));
          return { campaigns, steps, replayed: batch.replayed, ...proof };
        });
      }));
    }
  };
}
