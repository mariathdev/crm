import { normalizeEmail } from '../../email/service.js';
import { createContactLookup } from '../contacts/identifiers.js';
import { postgresRecordId } from '../core/postgres.js';

const pageSize = 50;
const lookupKind = 'canonical-email';
const indexError = () => Object.assign(new Error('O índice canônico de e-mail diverge do perfil.'), {
  code: 'CONTACT_CANONICAL_EMAIL_INVALID'
});

export function canonicalEmail(value) {
  try { return normalizeEmail(value); }
  catch { return null; }
}

function addresses(contact) {
  const origin = contact.channel === 'email' ? canonicalEmail(contact.address) : null;
  return { origin, effective:contact.email ? canonicalEmail(contact.email) : origin };
}

export function createInboxCanonicalEmailIndex({ keyProvider, readLookupKeyIds, readContact }) {
  const lookup = createContactLookup(keyProvider, readLookupKeyIds);

  async function stamp(tx, workspaceId, contact) {
    if (!contact) throw indexError();
    const { id, profileRevision } = contact;
    const { origin, effective } = addresses(contact);
    const values = [...new Set([origin, effective].filter(Boolean))];
    const entries = await lookup.toWrite(workspaceId, values.map(value => ({ kind:lookupKind, value })));
    const digests = new Map(values.map((value, index) => [value, entries[index].digest]));
    const { rowCount } = await tx.query(`INSERT INTO crm.inbox_canonical_contact_emails AS previous
      (workspace_id, contact_id, profile_revision, key_id, effective_digest, origin_digest) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (workspace_id, contact_id) DO UPDATE SET profile_revision=EXCLUDED.profile_revision, key_id=EXCLUDED.key_id,
        effective_digest=EXCLUDED.effective_digest, origin_digest=EXCLUDED.origin_digest
      WHERE (previous.profile_revision,previous.key_id,previous.effective_digest,previous.origin_digest)
        IS DISTINCT FROM (EXCLUDED.profile_revision,EXCLUDED.key_id,EXCLUDED.effective_digest,EXCLUDED.origin_digest)`,
    [workspaceId, postgresRecordId(id), profileRevision, entries[0]?.keyId ?? null, digests.get(effective) ?? null, digests.get(origin) ?? null]);
    if (rowCount !== 0 && rowCount !== 1) throw indexError();
  }

  return {
    stamp,
    async indexPage(tx, workspaceId, after) {
      const { rows } = await tx.query(`SELECT contact.id::text FROM crm.contacts contact
        WHERE contact.workspace_id=$1 AND contact.id>$2 ORDER BY contact.id LIMIT ${pageSize}`, [workspaceId, postgresRecordId(after)]);
      for (const {id} of rows) await stamp(tx, workspaceId, await readContact(tx, workspaceId, id,
        { lock:true, includeProfileRevision:true }));
      return rows.length === pageSize ? rows.at(-1).id : null;
    },

    async find(tx, workspaceId, value, canRead) {
      if (typeof value!=='string' || canonicalEmail(value)!==value || typeof canRead!=='function') throw indexError();
      const entries = await lookup.toSearch(workspaceId, { kind:lookupKind, value });
      const { rows } = await tx.query(`WITH keys AS (
          SELECT * FROM ROWS FROM (pg_catalog.unnest($2::text[]), pg_catalog.unnest($3::bytea[])) AS k(key_id,digest)
        ), candidates AS (
          SELECT entry.contact_id, true AS effective, false AS origin
            FROM crm.inbox_canonical_contact_emails entry JOIN keys USING (key_id)
            WHERE entry.workspace_id=$1 AND entry.effective_digest=keys.digest
          UNION ALL
          SELECT entry.contact_id, false AS effective, true AS origin
            FROM crm.inbox_canonical_contact_emails entry JOIN keys USING (key_id)
            WHERE entry.workspace_id=$1 AND entry.origin_digest=keys.digest
        )
        SELECT entry.contact_id::text AS id, entry.profile_revision::text AS revision,
          pg_catalog.bool_or(candidates.effective) AS effective, pg_catalog.bool_or(candidates.origin) AS origin
        FROM candidates JOIN crm.inbox_canonical_contact_emails entry ON entry.workspace_id=$1 AND entry.contact_id=candidates.contact_id
        GROUP BY entry.contact_id,entry.profile_revision ORDER BY entry.contact_id LIMIT ${pageSize+1}`,
      [workspaceId, entries.map(entry=>entry.keyId), entries.map(entry=>entry.digest)]);
      if (rows.length>pageSize) return { restricted:true };
      for (const {id} of rows) if (!await canRead(id)) return { restricted:true };
      for (const row of rows) {
        const contact = await readContact(tx, workspaceId, row.id, { includeProfileRevision:true, maximumBytes:65536 });
        if (!contact || contact.profileRevision !== row.revision) throw indexError();
        const { effective, origin } = addresses(contact);
        if (row.effective !== (effective===value) || row.origin !== (origin===value)) throw indexError();
      }
      return { effective:rows.filter(row=>row.effective).map(row=>row.id),
        originOnly:rows.some(row=>row.origin&&!row.effective) };
    }
  };
}
