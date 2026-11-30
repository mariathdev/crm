import {RequestError} from './server-utils.js';
import { checkedContactProfile, InvalidContactIdentifier, normalizeContactEmail, normalizeContactPhone } from './contact-normalization.js';

export const adClickKeys = Object.freeze(['gclid', 'gbraid', 'wbraid', 'fbclid', 'fbc', 'fbp']);
export const trafficKeys = Object.freeze(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id',
  ...adClickKeys, 'wa_ad_id', 'wa_ad_title', 'ctwa_clid', 'referrer', 'landing_url']);
function cleanTrafficField(value, limit, canonical) {
  const cropped = value?.trim().slice(0,limit);
  return (canonical ? cropped?.trimEnd().toWellFormed() : cropped) || null;
}

export function normalizeLeadTraffic(input, { canonical = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new RequestError(400, 'Informe os campos de origem do contato.');
  }
  const fields = {};
  for (const key of trafficKeys) {
    const value = input[key] ?? (key === 'landing_url' ? input.landingUrl : undefined);
    if (value != null && (typeof value !== 'string' || (canonical && !value.isWellFormed()))) {
      throw new RequestError(400, 'Os campos de origem devem ser texto.');
    }
    const limit = key.endsWith('url') || key === 'referrer' ? 2000 : 500;
    fields[key] = cleanTrafficField(value,limit,canonical);
  }
  if (fields.landing_url) {
    let url;
    try { url = new URL(fields.landing_url); }
    catch { throw new RequestError(400, 'Informe uma URL de origem válida.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new RequestError(400, 'A URL de origem deve usar HTTP ou HTTPS.');
    }
    for (const key of trafficKeys.filter(key => key.startsWith('utm_') || adClickKeys.includes(key))) {
      fields[key] ??= cleanTrafficField(url.searchParams.get(key),500,canonical);
    }
  }
  return trafficKeys.some(key => fields[key]) ? fields : null;
}

export function normalizeContact(row, { strict = false } = {}) {
  if (!row || typeof row !== 'object') throw new RequestError(400,'Registro inválido.');
  if (strict && (Array.isArray(row) || [row.nome ?? row.name, row.telefone ?? row.phone, row.email]
    .some(value => value !== null && typeof value === 'object'))) throw new RequestError(400, 'Registro inválido.');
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
  const contactName = name || phone || email;
  if (strict) {
    if (/[\u0000-\u001f\u007f]/.test(email)) throw new RequestError(400, 'Informe um e-mail válido.');
    if (/[\u0000-\u001f\u007f]/.test(contactName)) throw new RequestError(400, 'Informe um nome de contato válido.');
    try { checkedContactProfile({ name: contactName, email: email || null }, {}); }
    catch (error) {
      if (error instanceof InvalidContactIdentifier) throw new RequestError(400, error.message);
      throw error;
    }
  }
  return {name:contactName,channel:phone?'whatsapp':'email',address:phone?phone+'@s.whatsapp.net':email,email:email||undefined};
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
