import { isDeepStrictEqual } from 'node:util';
import { RequestError } from '../../http/utils.js';
import { legacyCompanyMaterialMaxBytes } from '../legacy/company-profile.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const invalid = () => Object.assign(new Error('O cadastro cifrado do material diverge da origem.'), { code: 'COMPANY_MATERIAL_DIRECTORY_INVALID' });
const fields = ({ workspaceId, sourceManifestSha256 }) => [workspaceId,Buffer.from(sourceManifestSha256,'hex')];
const aad = ({ workspaceId, sourceManifestSha256, companyProfilePlanSha256 }, ordinal) => ({
  workspaceId, purpose: 'company-material-directory',
  recordId: JSON.stringify([sourceManifestSha256,companyProfilePlanSha256,ordinal])
});
const columns = `d.file_ordinal AS ordinal,d.envelope_version AS version,d.key_id AS "keyId",d.nonce,d.tag,d.ciphertext`;
const roles = { document: ['document'], logo: ['selected_logo','retained_logo','unresolved_logo'] };
const validText = (value,max) => typeof value==='string'&&value.length>0&&value.length<=max&&value.isWellFormed()&&!value.includes('\0');

function validate({ id,name,mime,kind,role,hash,size,characters,createdAt } = {}) {
  if (!validText(id,1024)||!validText(name,240)||!validText(mime,150)
    || !Object.hasOwn(roles,kind)||!roles[kind].includes(role)||typeof hash!=='string'||!/^[0-9a-f]{64}$/.test(hash)
    || !Number.isInteger(size)||size<1||size>legacyCompanyMaterialMaxBytes
    || !Number.isInteger(characters)||characters<0||characters>200000
    || typeof createdAt!=='string'||!Number.isFinite(Date.parse(createdAt))||new Date(createdAt).toISOString()!==createdAt) throw invalid();
  return { id,name,mime,kind,role,hash,size,characters,createdAt };
}

function describe(material) {
  const name=material.name.replace(/[\x00-\x1f\x7f/\\]/g,'_');
  return validate({ ...material,name,characters:material.extracted.length });
}

export function createCompanyMaterialDirectory(keyProvider) {
  const encryption = () => createRecordEncryption(keyProvider);
  const open = async (scope,ordinal,envelope) => validate(await encryption().open(aad(scope,ordinal),envelope));
  return {
    async seal(scope,material) {
      const expected=describe(material), envelope=await encryption().seal(aad(scope,scope.ordinal),expected);
      if (!isDeepStrictEqual(await open(scope,scope.ordinal,envelope),expected)) throw invalid();
      return envelope;
    },
    async recordInTransaction(tx,scope,{ version,keyId,nonce,tag,ciphertext }) {
      return (await tx.query(`INSERT INTO crm.company_material_directory
        (workspace_id,source_manifest_sha256,file_ordinal,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [...fields(scope),scope.ordinal,version,keyId,nonce,tag,ciphertext])).rowCount===1;
    },
    async readInTransaction(tx,scope) {
      return (await tx.query(`SELECT ${columns} FROM crm.company_material_directory d
        WHERE d.workspace_id=$1 AND d.source_manifest_sha256=$2 AND d.file_ordinal=$3`,[...fields(scope),scope.ordinal])).rows[0];
    },
    async verify(scope,row,material) {
      if (!row||!isDeepStrictEqual(await open(scope,scope.ordinal,row),describe(material))) throw invalid();
    },
    assertMaterial(projected,material) {
      if(!isDeepStrictEqual(projected,describe(material)))throw invalid();
    },
    async listInTransaction(tx,scope) {
      const plan=Buffer.from(scope.companyProfilePlanSha256,'hex');
      const {rows:[integrity]}=await tx.query(`SELECT EXISTS (
        SELECT 1 FROM crm.import_batches b LEFT JOIN crm.company_materials m
          ON m.workspace_id=b.workspace_id AND m.batch_id=b.batch_id
        WHERE b.workspace_id=$1 AND b.manifest_sha256=$2 AND b.domain='materiais-empresa'
          AND (b.record_count<>1 OR m.file_ordinal IS NULL)
      ) AS incomplete`,[scope.workspaceId,plan]);
      if(integrity.incomplete)throw invalid();
      const {rows}=await tx.query(`SELECT m.file_ordinal AS "materialOrdinal",${columns}
        FROM crm.company_materials m LEFT JOIN crm.company_material_directory d
          ON d.workspace_id=m.workspace_id AND d.source_manifest_sha256=m.source_manifest_sha256 AND d.file_ordinal=m.file_ordinal
        WHERE m.workspace_id=$1 AND m.source_manifest_sha256=$2 AND m.company_profile_plan_sha256=$3
        ORDER BY m.file_ordinal LIMIT 21`,[...fields(scope),plan]);
      if(rows.length>20)throw invalid();
      const result=new Map(),ids=new Set();
      for(const row of rows){
        if(row.version===null)throw new RequestError(409,'O cadastro dos materiais ainda está pendente de migração.');
        if(row.ordinal!==row.materialOrdinal)throw invalid();
        const value=await open(scope,row.ordinal,row);
        if(ids.has(value.id))throw invalid();
        result.set(row.ordinal,value);
        ids.add(value.id);
      }
      return result;
    }
  };
}
