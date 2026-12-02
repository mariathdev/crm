import { createHash } from 'node:crypto';
import { operationText } from '../../operations/validation.js';
import { RequestError } from '../../http/utils.js';
import { companyProfileFields } from '../company/profile-presentation.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fields=[...Object.keys(companyProfileFields),'shareWithAgents','logoId','version'];
const columns=`c.workspace_id AS "workspaceId",pg_catalog.encode(c.archive_source_manifest_sha256,'hex') AS "archiveRoot",
  r.revision::text,r.command_id AS "commandId",r.actor_user_id AS "actorId",
  pg_catalog.encode(r.logo_source_manifest_sha256,'hex') AS "logoRoot",r.logo_material_ordinal AS "logoOrdinal",
  r.logo_native_id AS "logoNativeId",
  r.envelope_version AS version,r.key_id AS "keyId",
  r.nonce,r.tag,r.ciphertext`;
const joined=`FROM crm.operation_company_profiles c JOIN crm.operation_company_profile_revisions r ON r.workspace_id=c.workspace_id`;
const current=`${joined} AND r.revision=c.current_revision`;
const conflict=()=>new RequestError(409,'A chave já pertence a outra edição do perfil.');
const invalid=()=>Object.assign(new Error('O perfil diverge da revisão autenticada.'), {code:'COMPANY_PROFILE_REVISION_INVALID'});

function context({ workspaceId,archiveRoot,revision,commandId,actorId,logoRoot,logoOrdinal,logoNativeId }) {
  const identity=[archiveRoot,revision,commandId,actorId,logoRoot,logoOrdinal];
  if(logoNativeId)identity.push(logoNativeId);
  return {workspaceId,purpose:'operation-company-profile',recordId:JSON.stringify(identity)};
}

function validLogoId(value) {
  return value===null || typeof value==='string'&&value.length>0&&value.length<=1024&&value.isWellFormed()&&!value.includes('\0');
}

function validatedFields(input,baseline) {
  const value={};
  for(const [field,max] of Object.entries(companyProfileFields)){
    const given=input[field];
    if(Array.isArray(given)&&given.some(item=>typeof item!=='string'))throw new RequestError(400,'Use listas de texto nas informações da empresa.');
    const text=operationText(Array.isArray(given)?given.join('\n'):given,max,'Informações da empresa',baseline?.[field]??'');
    if(!text.isWellFormed())throw new RequestError(400,'Informe textos válidos no perfil da empresa.');
    value[field]=text;
  }
  if(value.website){
    let website;
    try{website=new URL(value.website);}
    catch{throw new RequestError(400,'Informe um site HTTPS válido.');}
    if(website.protocol!=='https:'||website.username||website.password||website.href.length>companyProfileFields.website){
      throw new RequestError(400,'Informe um site HTTPS sem credenciais no endereço.');
    }
    value.website=website.href;
  }
  if(Object.values(value).join('').length>64000)throw new RequestError(400,'Use até 64 mil caracteres nas informações da empresa.');
  return value;
}

function publicProfile(row,data) {
  const display={};
  for(const field of Object.keys(companyProfileFields)){
    if(typeof data[field]!=='string')throw invalid();
    display[field]=data[field];
  }
  if(typeof data.shareWithAgents!=='boolean'||!validLogoId(data.logoId)||!Number.isFinite(Date.parse(data.updatedAt)))throw invalid();
  const version=Number(row.revision);
  return { ...display,shareWithAgents:data.shareWithAgents,logoId:data.logoId,updatedAt:data.updatedAt,
    version:Number.isSafeInteger(version)?version:row.revision,publicationPaused:true };
}

function validateCommand(input,commandId) {
  if(typeof commandId!=='string'||!uuid.test(commandId))throw new RequestError(400,'Informe uma chave de edição válida.');
  if(!input||Object.keys(input).some(key=>!fields.includes(key))
    ||(input.shareWithAgents!==undefined&&typeof input.shareWithAgents!=='boolean')
    ||(input.logoId!==undefined&&!validLogoId(input.logoId)))throw new RequestError(400,'Confira os campos do perfil da empresa.');
  if(!(Number.isSafeInteger(input.version)&&input.version>=0
    || typeof input.version==='string'&&/^(?:0|[1-9][0-9]{0,18})$/.test(input.version))){
    throw new RequestError(400,'Informe a versão atual do perfil.');
  }
}

export function createOperationCompanyProfile(keyProvider) {
  const encryption=createRecordEncryption(keyProvider);
  const open=row=>encryption.open(context(row),row);
  const read=async (tx,workspaceId)=>(await tx.query(`SELECT ${columns} ${current}
    WHERE c.workspace_id=$1`,[workspaceId])).rows[0];
  async function view(row,confirmLogo){
    if(!row)return null;
    const profile=publicProfile(row,await open(row));
    const logo=profile.logoId?await confirmLogo(profile.logoId):null;
    if((logo?.sourceManifestSha256??null)!==row.logoRoot||(logo?.ordinal??null)!==row.logoOrdinal
      ||(logo?.nativeId??null)!==row.logoNativeId
      ||Boolean(profile.logoId)!==Boolean(logo))throw invalid();
    return profile;
  }

  return {
    async readInTransaction(tx,workspaceId,confirmLogo) {
      return view(await read(tx,workspaceId),confirmLogo);
    },
    async saveInTransaction(tx,workspaceId,member,input,commandId,{loadBaseline,confirmLogo}) {
      validateCommand(input,commandId);
      const fingerprint=createHash('sha256').update(JSON.stringify([member.id,
        fields.map(field=>[field,Object.hasOwn(input,field),input[field]??null])])).digest('hex');
      await tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
        [JSON.stringify(['operation-company-profile',workspaceId])]);
      const currentRow=await read(tx,workspaceId);
      const {rows:[command]}=await tx.query(`SELECT ${columns} ${joined}
        WHERE c.workspace_id=$1 AND r.command_id=$2`,[workspaceId,commandId]);
      if(command){
        if(command.actorId!==member.id||(await open(command)).fingerprint!==fingerprint)throw conflict();
        if(!currentRow)throw invalid();
        return view(currentRow,confirmLogo);
      }
      if(String(input.version)!==(currentRow?.revision??'0'))throw new RequestError(409,'O perfil foi alterado. Atualize antes de editar.');
      const baseline=currentRow?{profile:await view(currentRow,confirmLogo),archiveRoot:currentRow.archiveRoot}:await loadBaseline();
      const logoId=input.logoId===undefined?baseline.profile?.logoId??null:input.logoId;
      const logo=logoId?await confirmLogo(logoId):null;
      if(logoId&&!logo)throw new RequestError(400,'Escolha um logotipo disponível para esta empresa.');
      const revision=BigInt(currentRow?.revision??0)+1n;
      if(revision>9223372036854775807n)throw new RequestError(409,'O perfil atingiu o limite de revisões.');
      const row={workspaceId,archiveRoot:baseline.archiveRoot??null,revision:String(revision),commandId,actorId:member.id,
        logoRoot:logo?.sourceManifestSha256??null,logoOrdinal:logo?.ordinal??null,logoNativeId:logo?.nativeId??null};
      const data={...validatedFields(input,baseline.profile),logoId,updatedAt:new Date().toISOString(),fingerprint,
        shareWithAgents:input.shareWithAgents??baseline.profile?.originalShareWithAgents??baseline.profile?.shareWithAgents??false};
      const envelope=await encryption.seal(context(row),data);
      if(!currentRow)await tx.query(`INSERT INTO crm.operation_company_profiles
        (workspace_id,current_revision,archive_source_manifest_sha256) VALUES ($1,$2,pg_catalog.decode($3,'hex'))`,
      [workspaceId,row.revision,row.archiveRoot]);
      await tx.query(`INSERT INTO crm.operation_company_profile_revisions
        (workspace_id,revision,command_id,actor_user_id,logo_source_manifest_sha256,logo_material_ordinal,logo_native_id,envelope_version,key_id,nonce,tag,ciphertext)
        VALUES ($1,$2,$3,$4,pg_catalog.decode($5,'hex'),$6,$7,$8,$9,$10,$11,$12)`,
      [workspaceId,row.revision,commandId,member.id,row.logoRoot,row.logoOrdinal,row.logoNativeId,
        envelope.version,envelope.keyId,envelope.nonce,envelope.tag,envelope.ciphertext]);
      if(currentRow&&(await tx.query(`UPDATE crm.operation_company_profiles SET current_revision=$2
        WHERE workspace_id=$1 AND current_revision=$3`,[workspaceId,row.revision,currentRow.revision])).rowCount!==1)throw invalid();
      return view(await read(tx,workspaceId),confirmLogo);
    }
  };
}
