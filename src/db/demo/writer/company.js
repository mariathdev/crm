import { RequestError } from '../../../http/utils.js';
import { withWorkspaceTransaction } from '../../core/postgres.js';
import { deterministicImportBatchId } from '../../import/batches.js';

// Biblioteca de empresa do ensaio de escrita: perfil, materiais e arquivos da empresa.
export function createWriterCompany({ writerPool, workspaceId, companyArchive, companyMaterials, companyProfiles }) {
  let companyMaterialsVersion = 0;
  async function readActiveCompanyMaterials(tx){
    const {entries}=await companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:false,includeEntries:true});
    const archive=await companyMaterials.applyArchiveRemovals(tx,workspaceId,entries);
    const native=await companyMaterials.catalogInTransaction(tx,workspaceId);
    const files=native.concat(archive);
    if(files.length>20||new Set(files.map(file=>file.id)).size!==files.length)throw new RequestError(409,'O catálogo de materiais precisa ser conciliado.');
    return files;
  }
  const logoLookup=files=>id=>files.find(file=>file.id===id&&file.kind==='logo');
  async function readCurrentCompanyProfile(tx,files){
    const current=await companyProfiles.readInTransaction(tx,workspaceId,logoLookup(files));
    if(current)return current;
    const {profile}=await companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:true});
    if(profile.logoId&&!logoLookup(files)(profile.logoId))throw new RequestError(409,'O vínculo do logotipo precisa ser conciliado.');
    return {...profile,version:0,shareWithAgents:profile.originalShareWithAgents??false,publicationPaused:true};
  }
  function saveCompanyData(tx,member,input,commandId,loadFiles){
    return companyProfiles.saveInTransaction(tx,workspaceId,member,input,commandId,{
      loadBaseline:()=>companyArchive.readCatalogInTransaction(tx,workspaceId,{includeProfile:true,includeBaseline:true}),
      confirmLogo:async id=>logoLookup(await loadFiles())(id)
    });
  }

  return {
    readCompanyArchive(options,requireViewer) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        await requireViewer(tx);
        const materials=await readActiveCompanyMaterials(tx);
        const files=materials.map(companyMaterials.publicMetadata).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt)||a.id.localeCompare(b.id));
        const profile=options.includeProfile?await readCurrentCompanyProfile(tx,materials):undefined;
        return {files,...(options.includeProfile?{profile}:{}),storage:'postgres',archiveOnly:false,profileWritable:true,filesWritable:true};
      });
    },
    saveCompanyProfile(input,commandId,requireActor) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        const member=await requireActor(tx);
        let materials;
        return saveCompanyData(tx,member,input,commandId,()=>materials??=readActiveCompanyMaterials(tx));
      });
    },
    uploadCompanyMaterial(upload,commandId,profileVersion,requireActor) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        const member=await requireActor(tx);
        const loadFiles=()=>readActiveCompanyMaterials(tx);
        const {file,logo,replayed}=await companyMaterials.uploadInTransaction(tx,workspaceId,member,upload,commandId,profileVersion,loadFiles);
        const materials=await loadFiles();
        let profile=await readCurrentCompanyProfile(tx,materials);
        if(logo&&!replayed&&profile.logoId!==logo.id){
          const profileCommand=deterministicImportBatchId(['company-material-profile','upload',workspaceId,commandId]);
          profile=await saveCompanyData(tx,member,{version:profileVersion,logoId:logo.id},profileCommand,()=>materials);
        }
        return { file,profile };
      });
    },
    deleteCompanyMaterial(id,commandId,requireActor) {
      return withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
        const member=await requireActor(tx);
        let materials;
        const loadFiles=()=>materials??=readActiveCompanyMaterials(tx);
        const result=await companyMaterials.deleteInTransaction(tx,workspaceId,member,id,commandId,loadFiles,async file=>{
          const profile=await readCurrentCompanyProfile(tx,await loadFiles());
          if(profile.logoId!==file.id)return;
          const profileCommand=deterministicImportBatchId(['company-material-profile','remove',workspaceId,commandId]);
          await saveCompanyData(tx,member,{version:profile.version,logoId:null},profileCommand,loadFiles);
        });
        companyMaterialsVersion+=1;
        return {...result,profile:await readCurrentCompanyProfile(tx,await readActiveCompanyMaterials(tx))};
      });
    },
    companyMaterialsVersion:()=>companyMaterialsVersion,
    assertCompanyMaterialsVersion(version){
      if(version!==companyMaterialsVersion)throw new RequestError(409,'Os materiais foram alterados. Atualize a consulta.');
    },
    async readCompanyArchiveFile(id,requireViewer) {
      let file;
      try{
        return await withWorkspaceTransaction(writerPool,workspaceId,async tx=>{
          await requireViewer(tx);
          const selected=(await readActiveCompanyMaterials(tx)).find(record=>record.id===id);
          if(!selected)throw new RequestError(404,'Arquivo indisponível para este acesso.');
          file=selected.nativeId?await companyMaterials.downloadInTransaction(tx,workspaceId,id)
            :await companyArchive.downloadInTransaction(tx,workspaceId,id);
          if(!file)throw new RequestError(404,'Arquivo indisponível para este acesso.');
          return file;
        });
      }catch(error){file?.bytes.fill(0);throw error;}
    },
  };
}
