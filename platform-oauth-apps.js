import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createIntegrationOAuth } from './integration-oauth.js';

/** Installation-wide application credentials. Personal grants stay in each workspace vault. */
export function createPlatformOAuthApps({directory,legacyDirectory}={}){
 const vault=createIntegrationOAuth({directory,workspaceId:'platform',centralApps:true});
 if(legacyDirectory&&existsSync(join(legacyDirectory,'integration-oauth.sqlite'))){
  const legacy=createIntegrationOAuth({directory:legacyDirectory,workspaceId:'default'});
  try{for(const provider of ['google','microsoft','meta'])if(!vault.exportApp(provider)){const config=legacy.exportApp(provider);if(config)vault.configureApp(provider,config);}}finally{legacy.close();}
 }
 return {get:provider=>vault.exportApp(provider),configure:(provider,input)=>vault.configureApp(provider,input),origins:()=>vault.publicOrigins(),close:()=>vault.close()};
}
