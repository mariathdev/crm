// Visões dos canais de WhatsApp usadas pelo quadro e pelas rotas de lead.
export function createChannelViews({ crm, pool }) {
  const nativeCatalog = pool.listChannels().flatMap(channel => channel.account ? crm.nativeLabels(channel.account).map(label => ({...label,channelId:channel.id,account:channel.account})) : []);
  const nativeForLead = id => pool.listChannels({includeArchived:true}).flatMap(channel => channel.account ? crm.nativeForLead(channel.account,id).map(label=>({...label,channelId:channel.id,account:channel.account})) : []);
  const leadChannels = id => (crm.getLeadChannels(id)||[]).map(item => {
    const metadata=pool.listChannels({includeArchived:true}).find(channel=>channel.id===item.channelId);return {...item,name:metadata?.name||'Número anterior',number:metadata?.number||item.account?.split('@')[0]||null,state:metadata?.state||'archived'};
  });
  return { nativeCatalog, nativeForLead, leadChannels };
}
