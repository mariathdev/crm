import {RequestError} from './server-utils.js';
import { InvalidContactIdentifier, normalizeContactEmail, normalizeContactPhone } from './contact-normalization.js';

export const adClickKeys = Object.freeze(['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp']);
export const trafficKeys = Object.freeze(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id',
  ...adClickKeys, 'wa_ad_id', 'wa_ad_title', 'ctwa_clid', 'referrer', 'landing_url']);

export function normalizeContact(row) {
  if (!row || typeof row !== 'object') throw new RequestError(400,'Registro inválido.');
  const name=String(row.nome??row.name??'').trim();
  let phone, email;
  try {
    phone = normalizeContactPhone(row.telefone ?? row.phone);
    email = normalizeContactEmail(row.email);
  } catch (error) {
    if (error instanceof InvalidContactIdentifier) throw new RequestError(400, error.message);
    throw error;
  }
  if(!phone&&!email)throw new RequestError(400,'Informe telefone ou e-mail.');
  if(name.length>100)throw new RequestError(400,'Nome muito longo.');
  return {name:name||phone||email,channel:phone?'whatsapp':'email',address:phone?phone+'@s.whatsapp.net':email,email:email||undefined};
}

export function adReferral(content) {
  const ad=Object.values(content||{}).find(value=>value?.contextInfo?.externalAdReply)?.contextInfo.externalAdReply;
  if(!ad||!(ad.ctwaClid||ad.sourceType==='ad'||ad.showAdAttribution)||!(ad.sourceId||ad.ctwaClid))return;
  return {utm_source:'meta',utm_medium:'paid_social',utm_content:String(ad.sourceId||'').slice(0,500),wa_ad_id:String(ad.sourceId||'').slice(0,500),wa_ad_title:String(ad.title||'').slice(0,500),ctwa_clid:String(ad.ctwaClid||'').slice(0,500)};
}

export function adRanking(snapshot,visible) {
  const groups=new Map(),touches=new Map(),won=new Set();
  for(const touch of snapshot.touches){
    if(!visible.has(touch.lead_id))continue;
    const rows=touches.get(touch.lead_id)||[];rows.push(touch);touches.set(touch.lead_id,rows);
    if(!touch.wa_ad_id)continue;
    if(!groups.has(touch.wa_ad_id))groups.set(touch.wa_ad_id,{id:touch.wa_ad_id,title:touch.wa_ad_title||touch.wa_ad_id,contacts:new Set(),sales:0,value:0});
    groups.get(touch.wa_ad_id).contacts.add(touch.lead_id);
  }
  for(const e of snapshot.events){
    const key=e.lead_id+':'+e.pipeline_id;
    if(e.type!=='outcome'||e.outcome!=='won'||won.has(key)||!visible.has(e.lead_id))continue;
    won.add(key);
    const touch=(touches.get(e.lead_id)||[]).filter(t=>t.occurred_at<=e.created_at).sort((a,b)=>a.occurred_at.localeCompare(b.occurred_at)||a.id-b.id).at(-1);
    const group=groups.get(touch?.wa_ad_id);
    if(group){group.sales++;group.value+=Number(JSON.parse(e.details||'{}').value)||0;}
  }
  return [...groups.values()].map(({contacts,...row})=>({...row,leads:contacts.size})).sort((a,b)=>b.sales-a.sales||b.value-a.value);
}
