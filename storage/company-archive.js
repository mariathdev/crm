import { RequestError } from '../server-utils.js';
import { createCompanyMaterialDirectory } from './company-material-directory.js';
import { createCompanyMaterialRepository } from './company-materials.js';
import { presentArchivedCompanyProfile } from './company-profile-presentation.js';
import { companyProfilePosition, createCompanyProfileRepository } from './company-profiles.js';

function fileCard({ id,name,mime,kind,size,characters,createdAt }) {
  return { id,name,mime,kind,size,characters,createdAt,archived:true };
}

function safeImageType(mime,bytes) {
  if(mime==='image/png'&&bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))return mime;
  if(mime==='image/jpeg'&&bytes.subarray(0,3).equals(Buffer.from([255,216,255])))return mime;
  if(mime==='image/webp'&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return mime;
  return 'application/octet-stream';
}

export function createCompanyArchive({ pool,keyProvider }) {
  const directory=createCompanyMaterialDirectory(keyProvider);
  const profiles=createCompanyProfileRepository({ pool,keyProvider });
  const materials=createCompanyMaterialRepository({ pool,keyProvider });

  async function openArchive(tx,workspaceId){
    const {rows:[evidence]}=await tx.query(`SELECT EXISTS (
      SELECT 1 FROM crm.import_batches b
      LEFT JOIN crm.company_profiles p ON p.workspace_id=b.workspace_id AND p.batch_id=b.batch_id
      LEFT JOIN crm.company_materials m ON m.workspace_id=b.workspace_id AND m.batch_id=b.batch_id
      WHERE b.workspace_id=$1 AND b.domain IN ('perfis-empresa','materiais-empresa')
        AND (b.record_count<>1 OR (b.domain='perfis-empresa' AND p.batch_id IS NULL)
          OR (b.domain='materiais-empresa' AND m.batch_id IS NULL))
    ) AS incomplete`,[workspaceId]);
    if(evidence.incomplete)throw new RequestError(409,'O arquivo reconhecido da empresa está incompleto.');
    const {rows}=await tx.query(`SELECT pg_catalog.encode(source_manifest_sha256,'hex') AS "sourceManifestSha256",
      pg_catalog.encode(company_profile_plan_sha256,'hex') AS "companyProfilePlanSha256",bool_or(profile) AS "hasProfile"
      FROM (SELECT source_manifest_sha256,company_profile_plan_sha256,true AS profile
            FROM crm.company_profiles WHERE workspace_id=$1
            UNION ALL
            SELECT source_manifest_sha256,company_profile_plan_sha256,false AS profile
            FROM crm.company_materials WHERE workspace_id=$1) AS sources
      GROUP BY source_manifest_sha256,company_profile_plan_sha256 LIMIT 2`,[workspaceId]);
    if(rows.length>1)throw new RequestError(409,'A origem dos materiais da empresa precisa ser conciliada.');
    if(!rows.length)return null;
    const scope=companyProfilePosition({ workspaceId,...rows[0] });
    return { scope,files:await directory.listInTransaction(tx,scope),hasProfile:rows[0].hasProfile };
  }

  return {
    async readCatalogInTransaction(tx,workspaceId,{ includeProfile,includeBaseline = false,includeEntries = false,readPreferredProfile }) {
      const archive=await openArchive(tx,workspaceId);
      if(!archive){
        const emptyLogos=new Map();
        const profile=includeProfile
          ? await readPreferredProfile?.(emptyLogos)??presentArchivedCompanyProfile(null,null) : undefined;
        return {files:[],...(includeProfile?{profile}:{}),archiveOnly:true,...(includeEntries?{entries:[]}:{}),
          ...(includeBaseline?{archiveRoot:null,logoPointers:emptyLogos}:{})};
      }
      const {scope,files,hasProfile}=archive;
      const result=[...files.values()].map(fileCard).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||a.id.localeCompare(b.id));
      const logoPointers=new Map([...files].filter(([,file])=>file.kind==='logo').map(([ordinal,file])=>
        [file.id,{sourceManifestSha256:scope.sourceManifestSha256,ordinal}]));
      const baseline=includeBaseline?{archiveRoot:hasProfile?scope.sourceManifestSha256:null,logoPointers}:{};
      if(includeEntries)baseline.entries=[...files].map(([ordinal,file])=>
        ({...file,archived:true,sourceManifestSha256:scope.sourceManifestSha256,ordinal}));
      if(!includeProfile)return {files:result,archiveOnly:true,...baseline};
      const preferred=await readPreferredProfile?.(logoPointers);
      if(preferred)return {profile:preferred,files:result,archiveOnly:true,...baseline};
      const profile=hasProfile?await profiles.readProfileInTransaction(tx,scope):null;
      let logoId=null;
      if(profile?.logo==='linked'){
        const {rows:[link]}=await tx.query(`SELECT material_ordinal FROM crm.company_logo_links
          WHERE workspace_id=$1 AND source_manifest_sha256=$2`,[workspaceId,Buffer.from(scope.sourceManifestSha256,'hex')]);
        const file=files.get(link?.material_ordinal);
        if(link?.material_ordinal===profile.logoOrdinal&&file?.role==='selected_logo')logoId=file.id;
      }
      return { profile:presentArchivedCompanyProfile(profile,logoId),files:result,archiveOnly:true,...baseline };
    },
    async downloadInTransaction(tx,workspaceId,id){
      if(typeof id!=='string'||!id||id.length>1024||id.includes('\0')||!id.isWellFormed())throw new RequestError(400,'Informe um arquivo válido.');
      const archive=await openArchive(tx,workspaceId);
      const match=archive&&[...archive.files].find(([,entry])=>entry.id===id);
      if(!match)throw new RequestError(404,'Arquivo indisponível para este acesso.');
      const [ordinal,entry]=match;
      const material=await materials.readMaterialInTransaction(tx,{ ...archive.scope,ordinal });
      let accepted=false;
      try{
        directory.assertMaterial(entry,material);
        const result={ name:entry.name,bytes:material.bytes,
          mime:entry.kind==='logo'?safeImageType(entry.mime,material.bytes):'application/octet-stream' };
        accepted=true;
        return result;
      }finally{if(!accepted)material.bytes.fill(0);}
    }
  };
}
