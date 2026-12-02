import { enforceRoutePermissions } from '../auth/route-permissions.js';
import { hasPermission } from '../auth/permissions.js';
import { json, RequestError, requiredText } from '../http/utils.js';
import { visibleLead } from '../auth/scope.js';
import { randomUUID } from 'node:crypto';

// Canais de WhatsApp e entrada de demonstração. Devolve true quando a rota respondeu.
export async function handleChannelRoutes({ path, runtime, method, params, currentMember, request, user, response, readWorkspaceJson, pool, publishUpdate, crm, actor }) {
    const channelMatch=/^\/api\/channels\/([a-zA-Z0-9-]+)(?:\/(connect|disconnect))?$/.exec(path);
    if(runtime.readOfflineWhatsAppCatalog&&method==='GET'&&(path==='/api/channels'||path==='/api/channel'||channelMatch&&!channelMatch[2])){
      const listing=path==='/api/channels';
      let selectedId=channelMatch?.[1]??params.get('channelId');
      const result=await runtime.readOfflineWhatsAppCatalog({includeArchived:listing?params.get('includeArchived')==='1':Boolean(selectedId)},async tx=>{
        const member=await currentMember(request,tx);
        enforceRoutePermissions({user:member,path,method,params});
      });
      await currentMember();
      if(listing) {
        const canConfigure = hasPermission(user, 'channels.manage');
        json(response, 200, canConfigure ? { ...result, canConfigure } : result); return true;
      }
      selectedId ??= result.defaultChannelId;
      const channel=selectedId&&result.channels.find(item=>item.id===selectedId);
      if(selectedId&&!channel)throw new RequestError(404,'Número de WhatsApp não encontrado.');
      if(channelMatch){ json(response,200,{...channel,archiveOnly:true}); return true; }
      json(response,200,{state:'offline',...channel,channelId:selectedId,onlineCount:0,
        totalChannels:result.channels.filter(item=>!item.archived).length,archiveOnly:true}); return true;
    }
    if (runtime.mutateWhatsAppConfiguration && (path === '/api/channels' && method === 'POST'
      || channelMatch && !channelMatch[2] && ['PATCH', 'DELETE'].includes(method))) {
      const action = method === 'POST' ? 'create' : method === 'DELETE' ? 'archive' : 'update';
      const id = action === 'create' ? request.headers['idempotency-key'] : channelMatch[1];
      const input = action === 'archive' ? {} : await readWorkspaceJson(request, 2048);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new RequestError(400, 'Informe os dados do canal.');
      const channel = await runtime.mutateWhatsAppConfiguration({ action, id, input }, async tx => {
        const member = await currentMember(request, tx);
        enforceRoutePermissions({ user: member, path, method, params });
      });
      await currentMember();
      json(response, action === 'create' ? 201 : 200, channel); return true;
    }
    if (path === '/api/channels') {
      if(method==='GET'){ json(response,200,{channels:pool.listChannels({includeArchived:params.get('includeArchived')==='1'}),defaultChannelId:pool.defaultId()}); return true; }
      if(method==='POST'){const input=await readWorkspaceJson(request);json(response,201,pool.create({name:input.name})); return true;}
    }
    if(channelMatch){const [,channelId,action]=channelMatch;
      if(!action&&method==='GET'){ json(response,200,pool.status(channelId,{includeQr:params.get('pairing')==='1'&&hasPermission(user,'channels.manage')})); return true; }
      if(!action&&method==='PATCH'){const input=await readWorkspaceJson(request);if(input.isDefault===true)pool.setDefaultId(channelId);if(input.name!==undefined)pool.update(channelId,{name:input.name});publishUpdate();json(response,200,pool.get(channelId)); return true;}
      if(!action&&method==='DELETE'){ json(response,200,await pool.remove(channelId)); return true; }
      if(action==='connect'&&method==='POST'){const input=await readWorkspaceJson(request);if(input.fresh!==undefined&&typeof input.fresh!=='boolean')throw new RequestError(400,'Parâmetro de pareamento inválido.');json(response,200,await pool.connect(channelId,{fresh:input.fresh===true})); return true;}
      if(action==='disconnect'&&method==='POST'){ json(response,200,await pool.disconnect(channelId)); return true; }
    }
    if(method==='GET'&&path==='/api/channel'){
      const selected=params.get('channelId')||pool.defaultId();
      const status=selected?pool.status(selected,{includeQr:params.get('pairing')==='1'&&hasPermission(user,'channels.manage')}):{state:'offline'};
      const online=pool.listChannels().filter(item=>item.state==='online').length;
      json(response,200,{...status,channelId:selected,onlineCount:online,totalChannels:pool.listChannels().length}); return true;
    }
    if(method==='POST'&&path==='/api/channel/connect'){
      const input=await readWorkspaceJson(request);if(input.fresh!==undefined&&typeof input.fresh!=='boolean')throw new RequestError(400,'Parâmetro de pareamento inválido.');
      json(response,200,await pool.connect(input.channelId||pool.defaultId(),{fresh:input.fresh===true})); return true;
    }
    if (method === 'POST' && path === '/api/demo/inbound') {
      const data = await readWorkspaceJson(request);
      const address = requiredText(data.address, 40).toLowerCase();
      if (runtime.receiveDemoContact) {
        const name = requiredText(data.name, 100);
        const body = requiredText(data.body, 4000);
        if (address.length > 40 || ![address, name, body].every(value => value.isWellFormed())
          || Object.keys(data).some(field => !['address', 'name', 'body', 'channelId'].includes(field))
          || (data.channelId !== undefined && data.channelId !== 'demo')) {
          throw new RequestError(400, 'Informe endereço, nome e mensagem para o canal de demonstração.');
        }
        const keys=request.headersDistinct['idempotency-key'];
        if(keys && (keys.length!==1 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(keys[0]))) {
          throw new RequestError(400,'Informe uma chave válida para a entrada da conversa.');
        }
        const result = await runtime.receiveDemoContact({ address, name, body, commandId:keys?.[0] }, async tx => {
          const member = await currentMember(request, tx);
          enforceRoutePermissions({ user: member, path, method, params });
          return member;
        });
        if(!result.replayed)publishUpdate();
        json(response, result.replayed ? 200 : 201, result.lead ? visibleLead(result.actor, result.lead) : { id: result.contactId }); return true;
      }
      const lead = crm.receive({
        channel: 'demo', address, name: requiredText(data.name, 100),
        body: requiredText(data.body, 4000), externalId: randomUUID(), account: 'demo', channelId:data.channelId||'demo', traffic:runtime.trafficOf(data)
      });
      crm.assignLead(lead.id,{id:user.id,name:user.name||user.email},actor);
      publishUpdate();
      json(response, 201, visibleLead(user,crm.get(lead.id))); return true;
    }

  return false;
}
