import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from '../../http/utils.js';
import { logoMime } from '../company/file-uploads.js';
import { legacyCompanyMaterialMaxBytes } from '../legacy/company-profile.js';
import { createRecordEncryption } from '../core/record-encryption.js';

const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const unavailable=()=>new RequestError(404,'Arquivo indisponível para este acesso.');
const invalid=()=>Object.assign(new Error('O material ou o recibo de alteração diverge do envelope autenticado.'),
  {code:'COMPANY_NATIVE_MATERIAL_INVALID'});
const keyConflict=()=>new RequestError(409,'A chave já pertence a outra operação de material.');
const columns=`m.id,m.command_id AS "commandId",m.actor_user_id AS "actorId",m.kind,m.envelope_version AS version,
  m.key_id AS "keyId",m.nonce,m.tag,m.ciphertext`;
const active=`m.removal_command_id IS NULL AND NOT EXISTS (SELECT 1 FROM crm.operation_company_material_removals r
  WHERE r.workspace_id=m.workspace_id AND r.native_id=m.id)`;
const decisionTables={upload:'operation_company_material_uploads',remove:'operation_company_material_removals'};
const digest=value=>createHash('sha256').update(value).digest('hex');

function materialContext(workspaceId,row,details){
  const identity=[row.id,row.commandId,row.actorId,row.kind];
  return {workspaceId,purpose:details?'operation-company-material-content':'operation-company-material-directory',
    recordId:JSON.stringify(details?[...identity,details.hash,details.size,details.mime]:identity)};
}

function decisionContext(workspaceId,action,{commandId,actorId,nativeId,sourceManifestSha256,ordinal}){
  return {workspaceId,purpose:'operation-company-material-'+action,
    recordId:JSON.stringify([commandId,actorId,nativeId,sourceManifestSha256,ordinal])};
}

function publicMetadata({ id,name,mime,kind,size,characters,createdAt,archived }){
  return {id,name,mime,kind,size,characters,createdAt,...(archived?{archived:true}:{})};
}

function validMetadata(data){
  return typeof data?.name==='string'&&data.name.length>0&&data.name.length<=240&&data.name.isWellFormed()
    && !/[\x00-\x1f\x7f/\\]/.test(data.name)&&typeof data.mime==='string'&&data.mime.length<=150
    && Number.isInteger(data.size)&&data.size>0&&data.size<=legacyCompanyMaterialMaxBytes
    && Number.isInteger(data.characters)&&data.characters>=0&&data.characters<=200000
    && typeof data.createdAt==='string'&&Number.isFinite(Date.parse(data.createdAt))
    && typeof data.hash==='string'&&/^[a-f0-9]{64}$/.test(data.hash);
}

function encodeContent({bytes,extracted}){
  const text=Buffer.from(extracted,'utf8');
  try{
    const header=Buffer.alloc(4);
    header.writeUInt32BE(text.length);
    return Buffer.concat([header,text,bytes]);
  }finally{text.fill(0);}
}

function recoverContent(payload,{kind,mime,characters,size,hash}){
  if(payload.length<5)throw invalid();
  const split=payload.readUInt32BE(0)+4;
  if(split>=payload.length||split-4>1_250_000)throw invalid();
  const bytes=payload.subarray(split);
  const text=payload.toString('utf8',4,split);
  if(text.length!==characters||bytes.length!==size||digest(bytes)!==hash||(kind==='logo'&&logoMime(bytes)!==mime))throw invalid();
  return Buffer.from(bytes);
}

function matchesPointer(candidate,row){
  return (candidate.nativeId??null)===row.nativeId&&(candidate.sourceManifestSha256??null)===row.sourceManifestSha256
    && (candidate.ordinal??null)===row.ordinal;
}

function validateCommand(commandId){
  if(typeof commandId!=='string'||!uuid.test(commandId))throw new RequestError(400,'Informe uma chave de operação válida.');
}

export function createOperationCompanyMaterials(keyProvider){
  const encryption=createRecordEncryption(keyProvider);
  const lock=(tx,workspaceId)=>tx.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1,0))',
    [JSON.stringify(['operation-company-profile',workspaceId])]);
  const meta=async(workspaceId,row)=>{
    const metadata=await encryption.open(materialContext(workspaceId,row),row);
    if(!validMetadata(metadata))throw invalid();
    return {...metadata,id:row.id,nativeId:row.id,kind:row.kind};
  };

  async function decision(tx,workspaceId,action,commandId){
    const {rows:[row]}=await tx.query(`SELECT command_id AS "commandId",actor_user_id AS "actorId",native_id AS "nativeId",
      pg_catalog.encode(archive_source_manifest_sha256,'hex') AS "sourceManifestSha256",archive_file_ordinal AS ordinal,
      envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
      FROM crm.${decisionTables[action]} WHERE workspace_id=$1 AND command_id=$2`,[workspaceId,commandId]);
    return row?{row,value:await encryption.open(decisionContext(workspaceId,action,row),row)}:null;
  }

  async function saveDecision(tx,workspaceId,action,commandId,actorId,file,fingerprint){
    const row={commandId,actorId,nativeId:file.nativeId??null,sourceManifestSha256:file.sourceManifestSha256??null,ordinal:file.ordinal??null};
    const value={id:file.id,fingerprint};
    const envelope=await encryption.seal(decisionContext(workspaceId,action,row),value);
    await tx.query(`INSERT INTO crm.${decisionTables[action]}
      (workspace_id,command_id,actor_user_id,native_id,archive_source_manifest_sha256,archive_file_ordinal,envelope_version,key_id,nonce,tag,ciphertext)
      VALUES ($1,$2,$3,$4,pg_catalog.decode($5,'hex'),$6,$7,$8,$9,$10,$11)`,
    [workspaceId,commandId,actorId,row.nativeId,row.sourceManifestSha256,row.ordinal,
      envelope.version,envelope.keyId,envelope.nonce,envelope.tag,envelope.ciphertext]);
  }

  async function insertNative(tx,workspaceId,member,commandId,upload){
    const row={id:randomUUID(),commandId,actorId:member.id,kind:upload.kind};
    const data={name:upload.name,mime:upload.mime,size:upload.size,characters:upload.extracted.length,hash:upload.hash,createdAt:new Date().toISOString()};
    if(!validMetadata(data))throw invalid();
    const directory=await encryption.seal(materialContext(workspaceId,row),data);
    const payload=encodeContent(upload);
    let contents;
    try{
      contents=await encryption.sealBytes(materialContext(workspaceId,row,data),payload);
      const proof=await encryption.openBytes(materialContext(workspaceId,row,data),contents);
      try{if(!proof.equals(payload))throw invalid();}
      finally{proof.fill(0);}
    }finally{payload.fill(0);}
    await tx.query(`INSERT INTO crm.operation_company_materials
      (workspace_id,id,command_id,actor_user_id,kind,envelope_version,key_id,nonce,tag,ciphertext,
       content_version,content_key_id,content_nonce,content_tag,content_ciphertext)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [workspaceId,row.id,commandId,member.id,row.kind,directory.version,directory.keyId,directory.nonce,directory.tag,directory.ciphertext,
      contents.version,contents.keyId,contents.nonce,contents.tag,contents.ciphertext]);
    return meta(workspaceId,{...row,...directory});
  }

  return {
    async catalogInTransaction(tx,workspaceId){
      const {rows}=await tx.query(`SELECT ${columns} FROM crm.operation_company_materials m
        WHERE m.workspace_id=$1 AND ${active} ORDER BY m.id LIMIT 21`,[workspaceId]);
      if(rows.length>20)throw invalid();
      const files=[];
      for(const row of rows)files.push(await meta(workspaceId,row));
      return files;
    },
    async applyArchiveRemovals(tx,workspaceId,files){
      if(!files.length)return files;
      const sourceManifestSha256=files[0].sourceManifestSha256;
      if(files.some(file=>file.sourceManifestSha256!==sourceManifestSha256))throw invalid();
      const {rows}=await tx.query(`SELECT command_id AS "commandId",actor_user_id AS "actorId",native_id AS "nativeId",
        pg_catalog.encode(archive_source_manifest_sha256,'hex') AS "sourceManifestSha256",archive_file_ordinal AS ordinal,
        envelope_version AS version,key_id AS "keyId",nonce,tag,ciphertext
        FROM crm.operation_company_material_removals WHERE workspace_id=$1 AND archive_source_manifest_sha256=$2 LIMIT 21`,
      [workspaceId,Buffer.from(sourceManifestSha256,'hex')]);
      if(rows.length>20)throw invalid();
      const removed=new Set();
      for(const row of rows){
        const value=await encryption.open(decisionContext(workspaceId,'remove',row),row);
        if(!files.some(file=>file.id===value.id&&matchesPointer(file,row)))throw invalid();
        removed.add(row.ordinal);
      }
      return files.filter(file=>!removed.has(file.ordinal));
    },
    async uploadInTransaction(tx,workspaceId,member,upload,commandId,profileVersion,loadFiles){
      validateCommand(commandId);
      const fingerprint=digest(JSON.stringify([upload.kind,upload.hash,upload.name,upload.mime,upload.kind==='logo'?profileVersion??null:null]));
      await lock(tx,workspaceId);
      const files=await loadFiles();
      const prior=await decision(tx,workspaceId,'upload',commandId);
      if(prior){
        if(prior.row.actorId!==member.id||prior.value.fingerprint!==fingerprint)throw keyConflict();
        const previous=files.find(file=>file.id===prior.value.id&&matchesPointer(file,prior.row));
        if(!previous)throw unavailable();
        return {file:publicMetadata(previous),logo:previous.kind==='logo'?previous:null,replayed:true};
      }
      let file=files.find(file=>file.kind===upload.kind&&file.hash===upload.hash);
      if(!file){
        if(files.length>=20)throw new RequestError(409,'Use até 20 arquivos na inteligência da empresa.');
        file=await insertNative(tx,workspaceId,member,commandId,upload);
      }
      await saveDecision(tx,workspaceId,'upload',commandId,member.id,file,fingerprint);
      return {file:publicMetadata(file),logo:file.kind==='logo'?file:null,replayed:false};
    },
    async deleteInTransaction(tx,workspaceId,member,id,commandId,loadFiles,clearCurrentLogo){
      validateCommand(commandId);
      const fingerprint=digest(JSON.stringify([id]));
      await lock(tx,workspaceId);
      const prior=await decision(tx,workspaceId,'remove',commandId);
      if(prior){
        if(prior.row.actorId!==member.id||prior.value.id!==id||prior.value.fingerprint!==fingerprint)throw keyConflict();
        return {deleted:true,id};
      }
      const file=(await loadFiles()).find(entry=>entry.id===id);
      if(!file)throw unavailable();
      if(file.kind==='logo')await clearCurrentLogo(file);
      await saveDecision(tx,workspaceId,'remove',commandId,member.id,file,fingerprint);
      if(file.nativeId&&(await tx.query(`UPDATE crm.operation_company_materials SET removal_command_id=$3
        WHERE workspace_id=$1 AND id=$2 AND removal_command_id IS NULL`,[workspaceId,file.nativeId,commandId])).rowCount!==1)throw invalid();
      if(file.archived)await tx.query(`INSERT INTO crm.operation_company_archive_material_removal_state
        (workspace_id,source_manifest_sha256,file_ordinal,command_id) VALUES ($1,pg_catalog.decode($2,'hex'),$3,$4)`,
      [workspaceId,file.sourceManifestSha256,file.ordinal,commandId]);
      return {deleted:true,id};
    },
    async downloadInTransaction(tx,workspaceId,id){
      if(typeof id!=='string'||!uuid.test(id))return null;
      const {rows:[row]}=await tx.query(`SELECT ${columns},m.content_version AS "contentVersion",
        m.content_key_id AS "contentKeyId",m.content_nonce AS "contentNonce",m.content_tag AS "contentTag",m.content_ciphertext AS "contentCiphertext"
        FROM crm.operation_company_materials m WHERE m.workspace_id=$1 AND m.id=$2 AND ${active}`,[workspaceId,id]);
      if(!row)return null;
      const data=await meta(workspaceId,row);
      const payload=await encryption.openBytes(materialContext(workspaceId,row,data),{
        version:row.contentVersion,keyId:row.contentKeyId,nonce:row.contentNonce,tag:row.contentTag,ciphertext:row.contentCiphertext
      });
      try{
        return {name:data.name,mime:row.kind==='logo'?data.mime:'application/octet-stream',bytes:recoverContent(payload,data)};
      }finally{payload.fill(0);}
    },
    publicMetadata
  };
}
